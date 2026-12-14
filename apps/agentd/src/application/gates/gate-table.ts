/**
 * 闸门票据表：审批（`session/request_permission`）与追问（`elicitation/create`）的公共核。
 *
 * ## 为什么要合成一个
 *
 * 两个闸门的语义完全一致 —— 挂住 ACP 回包、等人回执、超时按取消结案、线程结束兜底结案 ——
 * 只有「票据的 payload 字段」和「回执长什么样」不同。分成两份 200 行的重复实现时，
 * 一处修了 bug（比如定时器 `unref`、越权探测一律 `not_found`）另一处会漏。
 *
 * ## fail-closed 是硬要求
 *
 * - 超时结案：没人回执 → 按取消/拒绝，**绝不能**按允许；
 * - 越权回执：票据不属于该 thread 时一律 `not_found`，不回「存在但越权」（可被探测）；
 * - 结案以内存为准：持久化失败只影响审计行，不影响这一轮能否继续。
 */

import { randomUUID } from 'node:crypto'

import type { GateStore } from '@/infrastructure/db/gate-store'

/** 票据表只用到「写票据 + 结案」，不需要 cancelPending / countPending（那是启动/运维路径） */
type GateStorePort = Pick<GateStore, 'insert' | 'settle'>

/** 票据的最小形状：其余字段（toolCall / message …）由各闸门自己扩展 */
interface GateTicket {
  requestId: string
  threadID: string
  sessionId: string
  createdAt: number
}

/** `open` 交给调用方补全的基底：只含由闸门生成的字段 */
interface GateOpenBase {
  requestId: string
  createdAt: number
}

/** 结案方式：区分「有人回执」与「超时 / 被兜底」 */
type GateSettleState = 'settled' | 'expired' | 'cancelled'

type GateSettleOutcome = 'ok' | 'not_found' | 'invalid_option'

interface GateTableDeps<TTicket extends GateTicket, TChoice> {
  /** 写库时的 `kind` 字段 */
  kind: 'approval' | 'elicitation'
  /** 等多久按取消结案 */
  timeoutMs: number
  /** 超时 / 被兜底时用什么回执结案（fail-closed） */
  toFallbackChoice(): TChoice
  /** 写库时 `gate_requests.decision` 存什么 */
  toStoreDecision(choice: TChoice): string | null
  /** 写库时的 payload（各闸门字段不同） */
  toStorePayload(ticket: TTicket): unknown
  /** 回执是否在允许集合内；不提供 = 无条件允许（追问的 action 集合由协议固定） */
  isAllowedChoice?(ticket: TTicket, choice: TChoice): boolean
  store?: GateStorePort | null
  /** 超时回调：让外部把「没人理」与「用户拒绝」分开记 */
  onTimeout?(): void
}

interface GateWaiter<TTicket, TChoice> {
  ticket: TTicket
  resolve: (choice: TChoice) => void
  /** 超时兵。结案时必须清掉，否则定时器把人吊住、进程退不了 */
  timer: ReturnType<typeof setTimeout>
}

/**
 * 票据表本体。fail-closed 的判定全在 `finish` / `settleFor` 两处。
 */
class GateTable<TTicket extends GateTicket, TChoice> {
  private readonly deps: GateTableDeps<TTicket, TChoice>
  private readonly waiters = new Map<string, GateWaiter<TTicket, TChoice>>()
  private readonly openedListeners = new Set<(ticket: TTicket) => void>()
  private readonly settledListeners = new Set<(ticket: TTicket, choice: TChoice) => void>()
  private readonly store: GateStorePort | null

  constructor(deps: GateTableDeps<TTicket, TChoice>) {
    this.deps = deps
    this.store = deps.store ?? null
  }

  /**
   * 开票并挂住。`build` 负责补 `threadID` / `sessionId` 与 payload 字段
   * （`requestId` / `createdAt` 由这里生成，保证所有票据的时间来源一致）；
   * 基底故意**不含** threadID/sessionId —— 忘了填时类型直接报错，而不是静默成空串。
   */
  open(build: (base: GateOpenBase) => TTicket): Promise<TChoice> {
    const ticket = build({ requestId: randomUUID(), createdAt: Date.now() })
    return new Promise<TChoice>(
      function (this: GateTable<TTicket, TChoice>, resolve: (choice: TChoice) => void) {
        const timer = setTimeout(
          function (this: GateTable<TTicket, TChoice>) {
            // 先告诉外部「这是超时」再结案：只看回执值分不出「用户拒绝」与「没人理」
            this.deps.onTimeout?.()
            this.finish(ticket.requestId, this.deps.toFallbackChoice(), 'expired')
          }.bind(this),
          this.deps.timeoutMs
        )
        // 不让人等死：定时器不该单独把进程撑活
        timer.unref?.()
        this.waiters.set(ticket.requestId, { ticket, resolve, timer })
        this.persist(ticket)
        this.notifyOpened(ticket)
      }.bind(this)
    )
  }

  settle(requestId: string, choice: TChoice): boolean {
    return this.finish(requestId, choice, 'settled')
  }

  /** HTTP 回执专用：先校验归属（与可选项），再幂等结案 */
  settleFor(threadID: string, requestId: string, choice: TChoice): GateSettleOutcome {
    const waiter = this.waiters.get(requestId)
    // 票据不属于该 thread 时按 not_found 处理：不回「存在但越权」，避免探测
    if (!waiter || waiter.ticket.threadID !== threadID) return 'not_found'
    if (this.deps.isAllowedChoice && !this.deps.isAllowedChoice(waiter.ticket, choice)) {
      return 'invalid_option'
    }
    this.finish(requestId, choice, 'settled')
    return 'ok'
  }

  pending(threadID?: string): TTicket[] {
    const all: TTicket[] = []
    for (const waiter of this.waiters.values()) {
      if (threadID === undefined || waiter.ticket.threadID === threadID) {
        all.push(waiter.ticket)
      }
    }
    return all.sort(function (a, b) {
      return a.createdAt - b.createdAt
    })
  }

  /** 按 session 找票据（审批流里同一个 session 同时只会有一张） */
  findOfSession(sessionId: string): TTicket | undefined {
    for (const waiter of this.waiters.values()) {
      if (waiter.ticket.sessionId === sessionId) return waiter.ticket
    }
    return undefined
  }

  onOpened(listener: (ticket: TTicket) => void): () => void {
    this.openedListeners.add(listener)
    const listeners = this.openedListeners
    return function () {
      listeners.delete(listener)
    }
  }

  onSettled(listener: (ticket: TTicket, choice: TChoice) => void): () => void {
    this.settledListeners.add(listener)
    const listeners = this.settledListeners
    return function () {
      listeners.delete(listener)
    }
  }

  /** 线程被取消/结束时兜底：把它的等待者全部按取消结掉 */
  cancelThread(threadID: string): void {
    for (const ticket of this.pending(threadID)) {
      this.finish(ticket.requestId, this.deps.toFallbackChoice(), 'cancelled')
    }
  }

  cancelAll(): void {
    for (const ticket of this.pending()) {
      this.finish(ticket.requestId, this.deps.toFallbackChoice(), 'cancelled')
    }
  }

  private notifyOpened(ticket: TTicket): void {
    for (const listener of this.openedListeners) {
      try {
        listener(ticket)
      } catch {
        // 订阅者自己的问题不该影响闸门流程
      }
    }
  }

  private notifySettled(ticket: TTicket, choice: TChoice): void {
    for (const listener of this.settledListeners) {
      try {
        listener(ticket, choice)
      } catch {
        // 同上
      }
    }
  }

  private persist(ticket: TTicket): void {
    try {
      this.store?.insert({
        requestId: ticket.requestId,
        kind: this.deps.kind,
        threadID: ticket.threadID,
        sessionId: ticket.sessionId,
        payload: this.deps.toStorePayload(ticket),
        createdAt: ticket.createdAt,
        expiresAt: ticket.createdAt + this.deps.timeoutMs
      })
    } catch {
      // 持久化失败不影响当前进程：内存 waiter 仍是真相
    }
  }

  private finish(requestId: string, choice: TChoice, state: GateSettleState): boolean {
    const waiter = this.waiters.get(requestId)
    if (!waiter) return false
    this.waiters.delete(requestId)
    clearTimeout(waiter.timer)
    try {
      this.store?.settle(requestId, state, this.deps.toStoreDecision(choice))
    } catch {
      // 同上：结案以内存为准
    }
    this.notifySettled(waiter.ticket, choice)
    waiter.resolve(choice)
    return true
  }
}

export { GateTable }
export type {
  GateOpenBase,
  GateSettleOutcome,
  GateSettleState,
  GateTableDeps,
  GateTicket
}
