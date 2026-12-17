/**
 * 子代理任务板路由：spawn / view / started / approval / result / cancel。
 *
 * 父会话工具（经 Rust 桥）与渲染进程回填都走这里，任务板只在 agentd 进程内保留一份。
 */
import type { Express, Request, Response } from 'express'

import type { RunRegistry } from '@/application/runs/run-registry'
import type { RunService } from '@/application/runs/run-service'
import { SubagentBoard } from '@/application/subagents/board'
import { sendError } from '@/http/errors'
import { asyncHandler } from '@/http/middleware/async-handler'

interface SubagentRouteDeps {
  board?: SubagentBoard
  service?: RunService
  registry?: RunRegistry
  hasThread?: (threadID: string) => boolean
  runInBackground?: (task: string, work: () => Promise<unknown>) => void
}

function readString(body: unknown, key: string): string | null {
  if (typeof body !== 'object' || body === null) return null
  const value = (body as Record<string, unknown>)[key]
  return typeof value === 'string' ? value : null
}

function readOptionalString(body: unknown, key: string): string | null | undefined {
  if (typeof body !== 'object' || body === null) return undefined
  const record = body as Record<string, unknown>
  if (!(key in record)) return undefined
  const value = record[key]
  return typeof value === 'string' ? value : null
}

function readBoolean(body: unknown, key: string): boolean {
  if (typeof body !== 'object' || body === null) return false
  return (body as Record<string, unknown>)[key] === true
}

function jobIDOf(req: Request): string {
  return String(req.params.jobID ?? '').trim()
}

function mountSubagentRoutes(app: Express, deps: SubagentRouteDeps = {}): void {
  const board = deps.board ?? new SubagentBoard()

  app.post('/subagents', function (req: Request, res: Response) {
    const prompt = readString(req.body, 'prompt') ?? ''
    const outcome = board.spawn({
      prompt,
      cwd: readOptionalString(req.body, 'cwd'),
      title: readOptionalString(req.body, 'title'),
      parentSession: readOptionalString(req.body, 'parentSession'),
      provider: readOptionalString(req.body, 'provider'),
      model: readOptionalString(req.body, 'model')
    })
    if (!outcome.ok) {
      sendError(res, 'input_invalid', outcome.message)
      return
    }
    res.status(201).json(outcome.job)
  })

  app.get('/subagents', function (_req: Request, res: Response) {
    res.json({ jobs: board.list() })
  })

  app.get('/subagents/:jobID', function (req: Request, res: Response) {
    const job = board.view(jobIDOf(req))
    if (!job) {
      sendError(res, 'task_not_found', `未知子任务：${jobIDOf(req)}`)
      return
    }
    res.json(job)
  })

  app.post('/subagents/:jobID/started', function (req: Request, res: Response) {
    const sessionID = readString(req.body, 'sessionID') ?? ''
    const job = board.attachSession(jobIDOf(req), sessionID)
    if (!job) {
      sendError(res, 'task_not_found', `未知子任务或缺少 sessionID：${jobIDOf(req)}`)
      return
    }
    res.json(job)
  })

  app.post('/subagents/:jobID/approval', function (req: Request, res: Response) {
    const job = board.setAwaitingApproval(jobIDOf(req), readBoolean(req.body, 'awaiting'))
    if (!job) {
      sendError(res, 'task_not_found', `未知子任务：${jobIDOf(req)}`)
      return
    }
    res.json(job)
  })

  app.post('/subagents/:jobID/result', function (req: Request, res: Response) {
    const job = board.settle(jobIDOf(req), {
      ok: readBoolean(req.body, 'ok'),
      summary: readOptionalString(req.body, 'summary'),
      error: readOptionalString(req.body, 'error'),
      sessionID: readOptionalString(req.body, 'sessionID'),
      cancelled: readBoolean(req.body, 'cancelled')
    })
    if (!job) {
      sendError(res, 'task_not_found', `未知子任务：${jobIDOf(req)}`)
      return
    }
    res.json(job)
  })

  app.post('/subagents/:jobID/cancel', function (req: Request, res: Response) {
    const job = board.cancel(jobIDOf(req), readOptionalString(req.body, 'reason'))
    if (!job) {
      sendError(res, 'task_not_found', `未知子任务：${jobIDOf(req)}`)
      return
    }
    res.json(job)
  })

  /** 宿主持有子会话执行：渲染进程只订阅事件，不再自己发 /runs。 */
  app.post(
    '/subagents/:jobID/run',
    asyncHandler(async function (req: Request, res: Response): Promise<void> {
      const jobID = jobIDOf(req)
      if (!board.view(jobID)) {
        sendError(res, 'task_not_found', `未知子任务：${jobID}`)
        return
      }
      const threadID = (readString(req.body, 'threadID') ?? '').trim()
      if (!threadID) {
        sendError(res, 'input_invalid', 'threadID 必填')
        return
      }
      if (deps.hasThread && !deps.hasThread(threadID)) {
        sendError(res, 'thread_not_found', '这个会话没在这里登记')
        return
      }
      const input =
        typeof req.body === 'object' && req.body !== null
          ? (req.body as Record<string, unknown>).input
          : undefined
      if (typeof input !== 'object' || input === null || Array.isArray(input)) {
        sendError(res, 'input_invalid', 'input 必须是对象')
        return
      }
      if (!deps.service || !deps.registry) {
        sendError(res, 'internal', '子代理运行服务未装配')
        return
      }
      const service = deps.service
      const registry = deps.registry
      const claimed = service.claim({ threadID, clientID: `subagent:${jobID}`, takeover: false })
      if (!claimed.ok) {
        if (claimed.reason === 'busy') {
          sendError(res, 'writer_lease_held', `线程已有运行中的轮次：${threadID}`)
        } else {
          sendError(res, 'input_invalid', claimed.message)
        }
        return
      }
      const lease = claimed.lease
      let validated
      try {
        validated = await service.normalizeInput({ input }, threadID)
      } catch (error) {
        registry.release(threadID, lease.runID)
        throw error
      }
      if (!validated.ok) {
        registry.release(threadID, lease.runID)
        sendError(res, validated.code, validated.message)
        return
      }
      res.status(202).json({ run_id: lease.runID, thread_id: threadID })
      const work = async function (): Promise<void> {
        let reply = ''
        try {
          await service.preempt(threadID, claimed.replaced)
          const outcome = await service.execute(lease, validated.payload, function (mode, value) {
            if (mode !== 'values' || typeof value !== 'object' || value === null) return
            const candidate = (value as { reply?: unknown }).reply
            if (typeof candidate === 'string') reply = candidate
          })
          board.settle(jobID, {
            ok: outcome.status === 'success',
            summary: reply,
            error: outcome.status === 'error' ? outcome.message : undefined,
            sessionID: threadID,
            cancelled:
              outcome.status === 'error' && /cancel/i.test(outcome.message ?? '')
          })
        } catch (error) {
          board.settle(jobID, {
            ok: false,
            error: error instanceof Error ? error.message : String(error),
            sessionID: threadID
          })
          throw error
        }
      }
      if (deps.runInBackground) deps.runInBackground('subagents.run', work)
      else void work().catch(function (error: unknown) {
        console.error('[agentd] 子代理运行失败：', error)
      })
    })
  )
}

export { mountSubagentRoutes }
export type { SubagentRouteDeps }
