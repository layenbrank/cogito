/**
 * 轮次路由：`/threads/:id/runs`、`/runs/stream`、`/cancel`、`/replay`。
 *
 * ## 两条入口，一套语义
 *
 * - `POST /runs`（202）：过程与结果全部走 `/threads/:id/events`，HTTP 只管「接单」；
 * - `POST /runs/stream`：同一条执行路径，额外把图快照写进这条 SSE。
 *
 * 两条都必须**先同步 claim** 再 `await` 任何东西：判定与登记分开会出现两个请求
 * 同时通过检查、最后互相覆盖（同一 thread 上跑起两条图）。
 *
 * ## 取消为什么必须能按 runID 点对点
 *
 * 客户端点「停止」是 fire-and-forget，紧接着就可能发出新一轮；不带 runID 时，
 * 这条迟到的取消会落在**新一轮**上把它当场掐死（表现就是「停止后重发，一句没出就结束」）。
 */

import type { Express, Request, Response } from 'express'

import type { RunLease, RunRegistry } from '@/application/runs/run-registry'
import type { RunService } from '@/application/runs/run-service'
import type { ReplayOutcome } from '@/application/events/replay-service'
import { asyncHandler } from '@/http/middleware/async-handler'
import { sendError } from '@/http/errors'
import { writeSse } from '@/http/sse'

interface RunRouteDeps {
  service: RunService
  registry: RunRegistry
  /** 线程是否已登记 */
  hasThread(threadID: string): boolean
  /** 长驻 SSE 连接登记（关停时要能主动断开） */
  trackSse(res: Response): void
  /** 补历史（编排在 `application/events/replay-service`） */
  replay(threadID: string): Promise<ReplayOutcome>
  /** 202 / SSE 已回包之后的收尾：失败只能留痕 */
  runInBackground(task: string, work: () => Promise<unknown>): void
  /** 409 writer_lease_held 的标准回包（指标与日志在装配层） */
  rejectLease(res: Response, holder: RunLease): void
  /** 客户端的写者身份（`x-cogito-client`） */
  readClientID(req: Request): string
  /** 请求体里的 `takeover: true` */
  readTakeover(body: unknown): boolean
  /** 请求体里的 `runID`（兼容线格式 `run_id`） */
  readRunID(body: unknown): string
}

/** 仅用于 `rejectLease` 的签名占位：实际形状由 `RunRegistry` 的租约定义 */

function toReadThreadID(req: Request): string {
  return String(req.params.threadId ?? '')
}

function mountRunRoutes(app: Express, deps: RunRouteDeps): void {
  /**
   * 当前活跃运行列表：客户端刷新后据此恢复「生成中」标记，
   * 不再依赖渲染进程持久化的 running 集合。
   */
  app.get('/runs/active', function (_req: Request, res: Response) {
    const active = deps.registry.leases().map(function (lease) {
      return {
        thread_id: lease.threadID,
        run_id: lease.runID,
        started_at: lease.startedAt
      }
    })
    res.json({ runs: active })
  })

  /**
   * 流式：与 `/runs` 同一套租约，额外把图快照写到这条连接上。
   */
  app.post(
    '/threads/:threadId/runs/stream',
    asyncHandler(async function (req: Request, res: Response): Promise<void> {
      const threadID = toReadThreadID(req)
      if (!deps.hasThread(threadID)) {
        sendError(res, 'thread_not_found', '这个会话没在这里登记')
        return
      }

      // 同步 claim：判定 + 登记一次完成，此后即使有 await，线程也属于这一轮
      const claimed = deps.service.claim({
        threadID,
        clientID: deps.readClientID(req),
        takeover: deps.readTakeover(req.body)
      })
      if (!claimed.ok) {
        if (claimed.reason === 'busy') deps.rejectLease(res, claimed.holder)
        else sendError(res, 'input_invalid', claimed.message)
        return
      }
      const lease = claimed.lease

      const validated = await deps.service.normalizeInput(req.body, threadID)
      if (!validated.ok) {
        // 校验失败必须归还租约：否则一条非法请求就能把整个线程锁住（后续全 409）
        deps.registry.release(threadID, lease.runID)
        sendError(res, validated.code, validated.message)
        return
      }

      res.status(200)
      res.setHeader('content-type', 'text/event-stream; charset=utf-8')
      res.setHeader('cache-control', 'no-cache, no-transform')
      res.setHeader('connection', 'keep-alive')
      res.flushHeaders()
      deps.trackSse(res)

      // 新租约已登记；这里只需要把被替换的旧轮收干净
      await deps.service.preempt(threadID, claimed.replaced)

      writeSse(res, 'metadata', { run_id: lease.runID, revision: claimed.revision })

      let closed = false
      let finished = false
      res.on('close', function () {
        closed = true
        // 客户端断了但这一轮还在跑：继续跑等于烧 token、写文件，而没人看结果
        if (finished) return
        deps.runInBackground('runs.abort-disconnected', function () {
          return deps.service.cancelRun(lease)
        })
      })

      const result = await deps.service.execute(lease, validated.payload, function (mode, value) {
        if (closed) return
        writeSse(res, mode, value)
      })

      finished = true
      if (result.status === 'error' && result.message) {
        writeSse(res, 'error', { message: result.message })
      }
      const end: { status: string; message?: string } = { status: result.status }
      if (result.message) end.message = result.message
      writeSse(res, 'end', end)
      res.end()
    })
  )

  /**
   * 后台跑一轮：202 立刻返回，过程与结果全部进 `/threads/:id/events`。
   */
  app.post(
    '/threads/:threadId/runs',
    asyncHandler(async function (req: Request, res: Response): Promise<void> {
      const threadID = toReadThreadID(req)
      if (!deps.hasThread(threadID)) {
        sendError(res, 'thread_not_found', '这个会话没在这里登记')
        return
      }
      const claimed = deps.service.claim({
        threadID,
        clientID: deps.readClientID(req),
        takeover: deps.readTakeover(req.body)
      })
      if (!claimed.ok) {
        if (claimed.reason === 'busy') deps.rejectLease(res, claimed.holder)
        else sendError(res, 'input_invalid', claimed.message)
        return
      }
      const lease = claimed.lease

      /**
       * `started` 之前的任何失败都必须归还租约：`normalizeInput` 会碰文件系统，
       * 抛异常时（不是返回 `ok:false`）线程会被这条请求锁成永久 409。
       * `execute` 之后的收尾由它自己的 `finally` 负责。
       */
      let started = false
      try {
        const validated = await deps.service.normalizeInput(req.body, threadID)
        if (!validated.ok) {
          deps.registry.release(threadID, lease.runID)
          sendError(res, validated.code, validated.message)
          return
        }
        res.status(202).json({
          run_id: lease.runID,
          thread_id: threadID,
          revision: claimed.revision
        })
        started = true
        await deps.service.preempt(threadID, claimed.replaced)
        await deps.service.execute(lease, validated.payload)
      } catch (error) {
        if (!started) deps.registry.release(threadID, lease.runID)
        throw error
      }
    })
  )

  /**
   * 取消指定一轮（不传 `runID` 就是「当前这轮」）。
   *
   * 两件事都要做：让 goose 停（长工具只有 ACP cancel 能收住）、中止图
   * （否则 `graph.stream` 会继续把后续 update 写进事件流）。
   */
  app.post('/threads/:threadId/cancel', function (req: Request, res: Response) {
    const threadID = toReadThreadID(req)
    if (!deps.hasThread(threadID)) {
      sendError(res, 'thread_not_found', '这个会话没在这里登记')
      return
    }
    const active = deps.registry.find(threadID)
    if (!active) {
      res.status(200).json({ cancelled: false, reason: 'no_active_run' })
      return
    }
    const requested = deps.readRunID(req.body)
    if (requested && requested !== active.runID) {
      // 上一轮的取消迟到了：不能拿它杀掉新一轮
      res.status(200).json({ cancelled: false, reason: 'run_mismatch', run_id: active.runID })
      return
    }
    res.status(202).json({ cancelled: true, run_id: active.runID })
    // 202 已回包：这里失败只能留痕，不能再改响应
    deps.runInBackground('runs.cancel', function () {
      return deps.service.cancelRun(active)
    })
  })

  /**
   * 补历史：`session/load` 重放成一批 `replay` 事件（客户端按 `messageId` 替换正文）。
   */
  app.post(
    '/threads/:threadId/replay',
    asyncHandler(async function (req: Request, res: Response): Promise<void> {
      const threadID = toReadThreadID(req)
      if (!deps.hasThread(threadID)) {
        sendError(res, 'thread_not_found', '这个会话没在这里登记')
        return
      }
      const outcome = await deps.replay(threadID)
      if (outcome.status === 'goose_unavailable') {
        sendError(res, 'goose_unavailable', 'goose 还没就绪')
        return
      }
      if (outcome.status === 'run_active') {
        sendError(res, 'run_active', '这一轮还在跑，等它结束再补历史')
        return
      }
      if (outcome.status === 'in_flight') {
        sendError(res, 'replay_in_flight', '同一会话正在补历史')
        return
      }
      if (outcome.status === 'no_session') {
        res.status(200).json({ replayed: 0, reason: 'no_session' })
        return
      }
      if (outcome.status === 'failed') {
        sendError(res, 'replay_failed', outcome.message)
        return
      }
      res.json({ replayed: outcome.replayed })
    })
  )
}

export { mountRunRoutes }
export type { RunRouteDeps }
