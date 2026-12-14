/**
 * 会话事件流（SSE）：`GET /threads/:id/events`。
 *
 * 这里只做「HTTP 侧的准备」：校验游标、写 SSE 头、登记连接。
 * 订阅顺序、补发、`sync` 帧与去重的规则全在 `application/events/event-stream`。
 *
 * ## 为什么要校验 `after` / `epoch`
 *
 * 非法游标**不能**退化成「全量补发」：客户端会以为自己是连续的，从而永久丢掉一段正文。
 * 宁可 400 让客户端重建，也不要给一份看起来完整的残缺历史。
 */

import type { Express, Request, Response } from 'express'

import type { EventStream } from '@/application/events/event-stream'
import type { RunEvent } from '@/application/events/hub'
import { parseAfterQuery, validateEpoch } from '@/domain/validation'
import { sendError } from '@/http/errors'
import { writeSse } from '@/http/sse'

interface EventRouteDeps {
  /** 事件流编排；为 null 时端点 503（前端据此显示「正在启动」） */
  stream: EventStream | null
  /** 线程是否已登记 */
  hasThread(threadID: string): boolean
  /** 长驻连接登记（关停时要能主动断开） */
  trackSse(res: Response): void
  /** 连接计数（诊断用） */
  countConnection(): void
}

function toReadThreadID(req: Request): string {
  return String(req.params.threadId ?? '')
}

function mountEventRoutes(app: Express, deps: EventRouteDeps): void {
  app.get('/threads/:threadId/events', function (req: Request, res: Response) {
    const stream = deps.stream
    if (!stream) {
      sendError(res, 'events_unavailable', '事件通道还没就绪')
      return
    }
    const threadID = toReadThreadID(req)
    if (!deps.hasThread(threadID)) {
      sendError(res, 'thread_not_found', '这个会话没在这里登记')
      return
    }

    const parsedAfter = parseAfterQuery(req.query.after)
    if (!parsedAfter.ok) {
      sendError(res, parsedAfter.code, parsedAfter.message)
      return
    }
    const parsedEpoch = validateEpoch(req.query.epoch)
    if (!parsedEpoch.ok) {
      sendError(res, parsedEpoch.code, parsedEpoch.message)
      return
    }

    deps.countConnection()

    res.status(200)
    res.setHeader('content-type', 'text/event-stream; charset=utf-8')
    res.setHeader('cache-control', 'no-cache, no-transform')
    res.setHeader('connection', 'keep-alive')
    res.flushHeaders()
    deps.trackSse(res)

    const handle = stream.open(
      { threadID, after: parsedAfter.value, epoch: parsedEpoch.value },
      {
        send(event: RunEvent): void {
          writeSse(res, 'run', event)
        },
        sendSync(frame): void {
          writeSse(res, 'sync', frame)
        }
      }
    )
    res.on('close', function () {
      handle.close()
    })
  })
}

export { mountEventRoutes }
export type { EventRouteDeps }
