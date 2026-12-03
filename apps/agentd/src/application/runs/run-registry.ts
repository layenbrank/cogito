/**
 * 写者租约（每线程至多一轮）+ 轮次号。
 *
 * ## 为什么要单独一层
 *
 * 旧实现把「能不能开跑」和「登记这一轮」分成两步：
 * `canTakeWriterLease()`（检查）→ `await normalizeRunInput()`（`fs.realpath`）→
 * `executeRun()` 里 `activeRuns.set()`。中间这段异步窗口里两个请求都能通过检查，
 * 最后互相覆盖 —— 同一个 thread 上会出现两条 `graph.stream` 并行写同一份 checkpoint。
 *
 * 这里把「判定 + 登记」做成**一个同步方法**：`claim()` 内部不允许 `await`，
 * 因此不存在窗口。抢占（`takeover` / 同 client 重发）不在这里 abort 旧轮，
 * 而是把 `replaced` 交给调用方 —— 「什么时候中止旧轮」是执行层的事，
 * 租约层只回答「谁持有」。
 *
 * ## 为什么轮次号有上限
 *
 * `revisions` 是 `threadID → 自增计数`，本身没有回收点（旧实现里线程被淘汰时也漏了清理），
 * 长跑进程会单调增长。这里用 `createBoundedMap`（Map 插入序 LRU）：超过 `maxRevisions`
 * 删最早的键。计数丢失的唯一后果是「回包里的 revision 从头开始」，客户端只用它做冲突对账，
 * 不影响正确性。
 */

import { BoundedMap } from '../../infrastructure/bounded'

/** 租约超过这个时长仍未收尾 → 视为持有者已崩（进程被杀 / 客户端消失） */
const LEASE_STALE_MS = 10 * 60 * 1000

/** revision 表上限（每个线程一个整数，10k 已是极端规模） */
const MAX_REVISIONS = 10_000

interface RunLease {
  readonly threadID: string
  readonly runID: string
  /** 空串 = 老客户端没带身份，按「允许抢占」处理（与旧行为一致） */
  readonly clientID: string
  readonly revision: number
  readonly startedAt: number
  readonly controller: AbortController
}

interface ClaimInput {
  threadID: string
  runID: string
  controller: AbortController
  revision: number
  clientID?: string
  /** 用户显式接管（`takeover: true`） */
  takeover?: boolean
  /** 测试注入时钟；生产不传 */
  now?: number
}

type ClaimOutcome =
  | {
      ok: true
      lease: RunLease
      /** 被这一轮替换掉的旧租约：调用方负责 abort（抢占 / 同客户端重发） */
      replaced: RunLease | null
    }
  | { ok: false; reason: 'busy'; holder: RunLease }
  | { ok: false; reason: 'invalid'; message: string }

class RunRegistry {
  private readonly leaseStaleMs: number
  /** threadID → 活跃租约（每线程至多一条） */
  private readonly active = new Map<string, RunLease>()
  /** threadID → 轮次号；超出上限时淘汰最久未写入的线程 */
  private readonly revisions: BoundedMap<string, number>

  constructor(options: { leaseStaleMs?: number; maxRevisions?: number } = {}) {
    this.leaseStaleMs = options.leaseStaleMs ?? LEASE_STALE_MS
    this.revisions = new BoundedMap<string, number>(options.maxRevisions ?? MAX_REVISIONS)
  }

  /**
   * 原子地「判定 + 登记」。**必须保持同步**：一旦里面出现 `await`，TOCTOU 就回来了。
   */
  claim(input: ClaimInput): ClaimOutcome {
    const key = toReadThreadID(input.threadID)
    if (!key) return { ok: false, reason: 'invalid', message: '缺少 threadID' }
    if (!input.runID) return { ok: false, reason: 'invalid', message: '缺少 runID' }
    const now = input.now ?? Date.now()
    const clientID = input.clientID?.trim() ?? ''
    const current = this.active.get(key)

    // 无人持有 → 直接登记
    if (!current) {
      const lease: RunLease = {
        threadID: key,
        runID: input.runID,
        clientID,
        revision: input.revision,
        startedAt: now,
        controller: input.controller
      }
      this.active.set(key, lease)
      return { ok: true, lease, replaced: null }
    }

    /**
     * 允许替换的三种情况（与旧 `canTakeWriterLease` 等价，但不再有异步窗口）：
     * 1. 用户显式 takeover；
     * 2. 同一客户端重发（旧轮被自己顶掉）；
     * 3. 任意一方没带身份（旧客户端兼容）；
     * 4. 持有者已超过 stale 阈值（进程被杀 / 客户端崩了，否则线程会被永久锁死）。
     */
    const sameClient = Boolean(current.clientID) && current.clientID === clientID
    const unknownIdentity = !current.clientID || !clientID
    const allowed =
      input.takeover === true || sameClient || unknownIdentity || this.isStale(current, now)
    if (!allowed) return { ok: false, reason: 'busy', holder: current }

    const lease: RunLease = {
      threadID: key,
      runID: input.runID,
      clientID,
      revision: input.revision,
      startedAt: now,
      controller: input.controller
    }
    this.active.set(key, lease)
    return { ok: true, lease, replaced: current }
  }

  /** 只有持有者能释放；返回是否真的释放了 */
  release(threadID: string, runID: string): boolean {
    const key = toReadThreadID(threadID)
    const current = this.active.get(key)
    // 只释放自己那一轮：旧轮的 finally 不能把新轮的登记抹掉
    if (!current || current.runID !== runID) return false
    this.active.delete(key)
    return true
  }

  find(threadID: string): RunLease | null {
    return this.active.get(toReadThreadID(threadID)) ?? null
  }

  /** 分配下一个 revision（同时做 LRU 淘汰） */
  nextRevision(threadID: string): number {
    const key = toReadThreadID(threadID)
    const next = (this.revisions.get(key) ?? 0) + 1
    // `set` 内部先删后插：这个键变成「最新」，淘汰时才不会误删刚用过的
    this.revisions.set(key, next)
    return next
  }

  revision(threadID: string): number {
    return this.revisions.get(toReadThreadID(threadID)) ?? 0
  }

  /** 线程被淘汰 / 删除时调用：清 revision，避免表无界增长 */
  forget(threadID: string): void {
    const key = toReadThreadID(threadID)
    this.active.delete(key)
    this.revisions.delete(key)
  }

  /** 遍历当前所有租约（`stop()` 里 abort + 清表用） */
  leases(): RunLease[] {
    return [...this.active.values()]
  }

  size(): number {
    return this.active.size
  }

  revisionsSize(): number {
    return this.revisions.size
  }

  clear(): void {
    this.active.clear()
    this.revisions.clear()
  }

  /** 租约是否已过期（持有者可能已被强杀） */
  private isStale(lease: RunLease, now: number): boolean {
    return now - lease.startedAt > this.leaseStaleMs
  }
}

/** 线程 id 归一：两张表都以 trim 后的值做键 */
function toReadThreadID(value: string): string {
  return value.trim()
}

export { LEASE_STALE_MS, MAX_REVISIONS, RunRegistry }
export type { ClaimInput, ClaimOutcome, RunLease }
