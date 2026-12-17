/**
 * 线程事件流：把 goose 的 `session/update` 原样送到前端。
 *
 * ## 为什么不复用 `/runs/stream`
 *
 * `/runs/stream` 吐的是 **图状态**（`values` / `updates`），它的生命周期等于「一次图的执行」。
 * 但前端要的是「一次会话的连续事件」：工具卡增量、审批请求、回合结束，这些都发生在图的
 * 执行**内部**，而且一个 thread 可能连着跑好几轮。所以两者分开：
 *
 * - `/runs/stream`：LangGraph SDK 兼容面（快照、interrupt、resume）；
 * - `/threads/:id/events`：会话事件面（本文件），SSE + 游标续传。
 *
 * ## 游标
 *
 * `seq` 是进程内全局单调递增，`epoch` 标识进程。前端断线重连时带 `?after=<seq>&epoch=<epoch>`：
 * - 同 epoch：从**持久日志**补发 `seq > after` 的事件；
 * - 不同 epoch：服务端回 `reset`，客户端丢弃旧游标；
 * - 补发位置已被淘汰：`truncated=true`。
 *
 * 内存缓冲只服务实时尾部；补发由 [`RunEventStore`] 承担，避免「裁剪后静默缺段」。
 */

import { randomUUID } from 'node:crypto'

import type { RunEventStore } from '@/infrastructure/db/event-store'

interface RunEvent {
  /** 进程启动标识：`seq` 只在同一 epoch 内可比较 */
  epoch: string
  /** 全局单调序号；同一条流内严格递增 */
  seq: number
  threadID: string
  /**
   * `update` = goose 的 session/update；`replay` = 补历史时 `session/load` 重放的那批 update
   * （形状与 `update` 相同，但客户端要**替换**而不是追加）；`approval`/`elicitation` = 等人；
   * `*_settled` = 票据结案（广播给所有客户端）；`status` = 回合级状态；`goal` = 目标状态变更
   */
  kind:
    | 'update'
    | 'replay'
    /** 规范 `AgentEvent`（与 assistant-ui parts 同构）；`update`/`replay` 保留给旧客户端兼容一个版本 */
    | 'event'
    | 'approval'
    | 'elicitation'
    | 'approval_settled'
    | 'elicitation_settled'
    | 'status'
    | 'goal'
    /**
     * 任务状态变更（todo / plan）。与 `goal` 同构：客户端按 `state` 整份替换。
     */
    | 'tasks'
    /**
     * 每轮成本观测（system 哈希 / 工具输出字节 / 耗时）。
     *
     * 不参与渲染：旧客户端按 `ignored` 丢弃（`parseRunFrame` 的 default 分支），
     * 所以新增它不会把任何人的会话打挂。
     */
    | 'metrics'
  payload?: unknown
  /** 归属哪一轮（approval/status 尽量带上，便于按 run 结案） */
  runID?: string
  createdAt: number
}

/** 每线程保留多少条内存热缓冲（持久化之后它只服务实时尾部，不再承担补发） */
const BUFFER_LIMIT = 2000

type RunEventListener = (event: RunEvent) => void

interface ReplayResult {
  events: RunEvent[]
  epoch: string
  minSeq: number | null
  /** 请求的位置已被淘汰：正文有缺段，客户端应重建 */
  truncated: boolean
  /**
   * 持久化已降级（写库失败后落回内存）。
   *
   * 与 `truncated` 的区别决定客户端的动作：淘汰可以靠 `/replay` 从 goose 侧补历史，
   * 而坏库补历史也没用（新事件同样存不下来）—— 前者重连，后者要提示用户重启。
   */
  degraded: boolean
  /** 请求的 epoch 与服务端不同：客户端必须丢弃旧游标 */
  reset: boolean
}

/**
 * 补发需要的最小持久化能力：`RunEventStore` 满足它，单测也能只实现这几个方法
 * （class 带私有字段，直接拿 `RunEventStore` 当 mock 类型会逼测试伪造 `db`）。
 */
type EventStorePort = Pick<
  RunEventStore,
  'insert' | 'replay' | 'minSeq' | 'clearThread' | 'clearAll' | 'prune' | 'count'
>

interface EventHubOptions {
  /** 持久化存储；不传则退化为纯内存（单测 / CI） */
  store?: EventStorePort | null
  /** 进程启动标识 */
  epoch?: string
  /** 写库失败时回调一次；调用方据此打日志/告警 */
  onStoreError?: (error: unknown) => void
}

/**
 * 事件中枢：内存环形缓冲（实时尾部）+ 可选持久日志（补发）。
 *
 * `emit` 是**先落库再广播**：顺序反过来会出现「已广播但没落库」，断线后补发不到。
 */
class EventHub {
  private readonly buffers = new Map<string, RunEvent[]>()
  private readonly listeners = new Map<string, Set<RunEventListener>>()
  private readonly store: EventStorePort | null
  private readonly epochID: string
  private readonly onStoreError?: (error: unknown) => void
  private seq = 0
  private durableStore: boolean
  private storeErrorReported = false

  constructor(options: EventHubOptions = {}) {
    this.store = options.store ?? null
    this.epochID = options.epoch ?? randomUUID()
    this.onStoreError = options.onStoreError
    this.durableStore = Boolean(this.store)
  }

  emit(threadID: string, kind: RunEvent['kind'], payload?: unknown, runID?: string): RunEvent {
    this.seq += 1
    const event: RunEvent = {
      epoch: this.epochID,
      seq: this.seq,
      threadID,
      kind,
      payload,
      ...(runID ? { runID } : {}),
      createdAt: Date.now()
    }

    // 先落库再广播：顺序反过来会出现「已广播但没落库」，断线后补发不到
    if (this.store && this.durableStore) {
      try {
        this.store.insert(event)
      } catch (error) {
        this.durableStore = false
        if (!this.storeErrorReported) {
          this.storeErrorReported = true
          this.onStoreError?.(error)
        }
      }
    }

    const buffer = this.buffers.get(threadID) ?? []
    buffer.push(event)
    if (buffer.length > BUFFER_LIMIT) buffer.splice(0, buffer.length - BUFFER_LIMIT)
    this.buffers.set(threadID, buffer)

    const set = this.listeners.get(threadID)
    if (set) {
      for (const listener of set) {
        try {
          listener(event)
        } catch {
          // 订阅者自己炸了不该影响事件产生
        }
      }
    }
    return event
  }

  /** 取 `afterSeq` 之后的事件（不含）；不传则返回缓冲里的全部。仅内存（单测用） */
  since(threadID: string, afterSeq?: number): RunEvent[] {
    const buffer = this.buffers.get(threadID) ?? []
    if (afterSeq === undefined) return [...buffer]
    return buffer.filter(function (event) {
      return event.seq > afterSeq
    })
  }

  /** 补发：优先持久日志；返回 gap/epoch 语义 */
  replay(threadID: string, afterSeq?: number, requestedEpoch?: string): ReplayResult {
    // 请求的是上一个进程的游标：不比较 seq，直接让客户端重置
    if (requestedEpoch !== undefined && requestedEpoch !== this.epochID) {
      return {
        events: [],
        epoch: this.epochID,
        minSeq: null,
        truncated: false,
        degraded: false,
        reset: true
      }
    }

    const from = afterSeq ?? 0
    if (this.store && this.durableStore) {
      const result = this.store.replay(threadID, this.epochID, from)
      return {
        events: result.events,
        epoch: this.epochID,
        minSeq: result.minSeq,
        truncated: from > 0 && result.minSeq !== null && from < result.minSeq - 1,
        degraded: false,
        reset: false
      }
    }

    // 有 store 但写失败了 → 只能从内存缓冲补：覆盖范围只到本进程，不能声称「连续」。
    // 旧实现这里报 `truncated=false`，客户端会以为「已是最新」而不去补历史。
    const degraded = Boolean(this.store)
    const events = this.since(threadID, from)
    const minSeq = (this.buffers.get(threadID) ?? [])[0]?.seq ?? null
    return {
      events,
      epoch: this.epochID,
      minSeq,
      truncated: degraded || (from > 0 && minSeq !== null && from < minSeq - 1),
      degraded,
      reset: false
    }
  }

  subscribe(threadID: string, listener: RunEventListener): () => void {
    const set = this.listeners.get(threadID) ?? new Set<RunEventListener>()
    set.add(listener)
    this.listeners.set(threadID, set)
    const all = this.listeners
    return function () {
      set.delete(listener)
      if (set.size === 0) all.delete(threadID)
    }
  }

  /** 线程结束时丢掉缓冲（`/threads` 本身由 agent-server 管，这里只清事件） */
  clear(threadID: string): void {
    this.buffers.delete(threadID)
    this.store?.clearThread(threadID)
  }

  clearAll(): void {
    this.buffers.clear()
    this.store?.clearAll()
  }

  epoch(): string {
    return this.epochID
  }

  /** 当前事件是否确实落库（写失败后会变 false） */
  durable(): boolean {
    return this.durableStore
  }

  prune(beforeMs: number): number {
    return this.store ? this.store.prune(beforeMs) : 0
  }
}

export { BUFFER_LIMIT, EventHub }
export type { EventHubOptions, ReplayResult, RunEvent, RunEventListener }

