/**
 * 会话事件流的「连上 → 补发 → sync → 转实时尾部」这一段。
 *
 * ## 顺序是这个模块存在的全部理由
 *
 * 1. **先订阅、再补发**：反过来的话，「取快照 → 挂订阅」之间产生的事件既不在补发里，
 *    也没有订阅者接住 —— 前端会永久缺一段正文，而 `sync` 又告诉它「你已经是最新的」。
 * 2. **补发与实时尾部会重叠**，所以写出口按 `seq` 去重（`lastWritten`）。
 * 3. 游标初值必须是 `0` 而**不是** `after`：同进程内 seq 持续递增，但重连时服务端会先把
 *    `seq > after` 的补发写出来，`lastWritten` 自然推进到补发末尾。初始化为 `after` 反而
 *    会让「同 seq 的实时尾部」被误判成已写过。
 * 4. 补发期间到达的实时事件先排队（`queued`），`sync` 帧必须发在它们之前 —— 客户端要靠
 *    `lastSeq` 判断自己有没有缺段，先把后续事件推过去会让这个判断错位。
 *
 * ## 为什么用 sink 而不是直接拿 `Response`
 *
 * SSE 的「写」只有两个动作（写事件 / 写 sync 帧）。用 sink 之后这层完全不依赖 Express，
 * 单测可以用数组收集写入序列，直接断言 4 条顺序规则。
 */

import type { ApprovalRequest } from '@/application/gates/approvals'
import type { ElicitationRequest } from '@/application/gates/elicitations'
import type { EventHub, RunEvent } from '@/application/events/hub'
import type { Metrics } from '@/infrastructure/observability/observability'
import type { RunRegistry } from '@/application/runs/run-registry'

type EventStreamLogEvent = (name: string, fields?: Record<string, unknown>) => void

/** `sync` 帧：告诉客户端「你现在在哪、缺了什么、有哪些待办」 */
interface SyncFrame {
  epoch: string
  /** **已经写到这条连接上**的位置，不是服务端最新 */
  lastSeq: number
  minSeq: number | null
  truncated: boolean
  /** 写库降级：与 `truncated` 的区别是「补历史也没用，要重启」 */
  degraded: boolean
  reset: boolean
  /** 订阅建立时正跑着的那一轮（客户端据此判断「刚收到的终态是不是别人的」） */
  activeRunID: string | null
  approvals: ApprovalRequest[]
  elicitations: ElicitationRequest[]
}

interface EventStreamSink {
  send(event: RunEvent): void
  sendSync(frame: SyncFrame): void
}

interface EventStreamOpenInput {
  threadID: string
  /** 客户端手里的游标（不含）；不传 = 只要缓冲里的全部 */
  after?: number
  /** 客户端手里的 epoch；与服务端不同则要求重置 */
  epoch?: string
}

interface EventStreamHandle {
  /** 退订（HTTP 层在 `res.close` 里调用） */
  close(): void
}

interface EventStreamDeps {
  events: EventHub
  registry: RunRegistry
  pendingApprovals: (threadID: string) => ApprovalRequest[]
  pendingElicitations: (threadID: string) => ElicitationRequest[]
  metrics?: Metrics | null
  logEvent?: EventStreamLogEvent | null
}

/**
 * 每次 `open` 一份连接状态（游标 / 排队 / 退订句柄），互不干扰。
 */
class EventStream {
  private readonly deps: EventStreamDeps

  constructor(deps: EventStreamDeps) {
    this.deps = deps
  }

  open(input: EventStreamOpenInput, sink: EventStreamSink): EventStreamHandle {
    const deps = this.deps
    const events = deps.events
    const threadID = input.threadID
    let lastWritten = 0
    let replaying = true
    /** 补发期间到达的实时事件：等 `sync` 发完再按 `seq` 去重写出 */
    const queued: RunEvent[] = []

    function send(event: RunEvent): void {
      if (event.seq <= lastWritten) return
      lastWritten = event.seq
      sink.send(event)
    }

    const unsubscribe = events.subscribe(threadID, function (event) {
      if (replaying) {
        queued.push(event)
        return
      }
      send(event)
    })

    const replay = events.replay(threadID, input.after, input.epoch)
    if (input.after !== undefined && replay.events.length > 0) {
      // 「补发了几次」是断流频率的直接度量：值高说明前端在反复重连，而不是网络偶发
      deps.metrics?.inc('events.cursor.replays')
      deps.logEvent?.('events.replay', {
        threadID,
        from: input.after,
        count: replay.events.length
      })
    }
    if (replay.truncated) {
      deps.logEvent?.('events.replay.truncated', {
        threadID,
        from: input.after ?? 0,
        minSeq: replay.minSeq,
        degraded: replay.degraded
      })
    }
    for (const event of replay.events) {
      send(event)
    }
    sink.sendSync({
      epoch: replay.epoch,
      lastSeq: lastWritten,
      minSeq: replay.minSeq,
      truncated: replay.truncated,
      degraded: replay.degraded,
      reset: replay.reset,
      activeRunID: deps.registry.find(threadID)?.runID ?? null,
      approvals: deps.pendingApprovals(threadID),
      elicitations: deps.pendingElicitations(threadID)
    })
    replaying = false
    for (const event of queued) {
      send(event)
    }
    queued.length = 0

    return {
      close(): void {
        unsubscribe()
      }
    }
  }
}

export { EventStream }
export type {
  EventStreamDeps,
  EventStreamHandle,
  EventStreamOpenInput,
  EventStreamSink,
  SyncFrame
}
