/**
 * 线程登记路由（`POST /threads`、`GET /threads/:id`、`GET /threads/:id/state`）。
 *
 * ## 为什么 `POST /threads` 允许客户端指定 id
 *
 * `thread_id` 是 checkpoint 的主键。客户端用自己的本地会话 id 才能做到
 * 「agentd 重启后接着跑」——随机 UUID 一重启就对不上历史了。所以这里是**幂等 upsert**：
 * 已存在就刷新 `updated_at`（有 metadata 时一并替换），不重置任何运行态。
 *
 * ## 上限满了为什么是 429 而不是淘汰
 *
 * 淘汰规则在 `application/threads/thread-registry`：只淘汰「最久未用且空闲」的线程。
 * 全都忙时只能让客户端等一下 —— 悄悄丢掉一个正在用的线程会让它的 `/threads/:id/*` 变 404。
 */

import type { Express, Request, Response } from 'express'

import { asyncHandler } from '@/http/middleware/async-handler'
import { sendError } from '@/http/errors'
import { validateThreadID } from '@/domain/validation'
import type { ThreadRegistry } from '@/application/threads/thread-registry'

interface ThreadRouteDeps {
  threads: ThreadRegistry
  /** 线程当前是否在跑（有活跃轮 / 目标在驱动） */
  isRunning(threadID: string): boolean
  /** 读图状态；拿不到时返回空快照（图还没跑过不是错误） */
  readGraphState(threadID: string): Promise<{ values: unknown; next: readonly string[] }>
  /** 生成 `created_at`（注入时钟，测试可以固定） */
  now(): string
  /** 生成新线程 id（默认 UUID，测试可替换） */
  newThreadID(): string
}

function toReadThreadID(req: Request): string {
  return String(req.params.threadId ?? '')
}

function mountThreadRoutes(app: Express, deps: ThreadRouteDeps): void {
  app.post('/threads', function (req: Request, res: Response) {
    const body = (req.body ?? {}) as { thread_id?: unknown; metadata?: Record<string, unknown> }
    const requested = typeof body.thread_id === 'string' ? body.thread_id.trim() : ''
    if (requested) {
      const checked = validateThreadID(requested)
      if (!checked.ok) {
        sendError(res, checked.code, checked.message)
        return
      }
    }
    const threadID = requested || deps.newThreadID()
    const outcome = deps.threads.upsert({
      threadID,
      now: deps.now(),
      ...(body.metadata ? { metadata: body.metadata } : {})
    })
    if (!outcome.ok) {
      sendError(res, 'thread_limit_reached', '会话太多了，稍后重试')
      return
    }
    res.json({ ...outcome.thread, status: 'idle', values: {} })
  })

  app.get('/threads/:threadId', function (req: Request, res: Response) {
    const threadID = toReadThreadID(req)
    const thread = deps.threads.find(threadID)
    if (!thread) {
      sendError(res, 'thread_not_found', '这个会话没在这里登记')
      return
    }
    res.json({
      ...thread,
      status: deps.isRunning(threadID) ? 'running' : 'idle',
      values: {}
    })
  })

  app.get(
    '/threads/:threadId/state',
    asyncHandler(async function (req: Request, res: Response): Promise<void> {
      const threadID = toReadThreadID(req)
      if (!deps.threads.find(threadID)) {
        sendError(res, 'thread_not_found', '这个会话没在这里登记')
        return
      }
      const state = await deps.readGraphState(threadID)
      res.json({
        values: state.values,
        next: state.next,
        status: deps.isRunning(threadID) ? 'running' : 'idle',
        metadata: { source: 'loop' },
        created_at: deps.now()
      })
    })
  )
}

export { mountThreadRoutes }
export type { ThreadRouteDeps }
