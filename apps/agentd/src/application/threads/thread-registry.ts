/**
 * 线程登记表（内存）。
 *
 * ## 它到底是不是缓存
 *
 * 是。checkpoint、事件、目标都在 SQLite 里，这张表只回答两件事：
 * 「这个 thread 认不认识」（不认识的 `/threads/:id/*` 一律 404）与
 * 「meta 里的 created_at / updated_at / metadata 是什么」。
 * 所以它可以**淘汰** —— 客户端下一次 `POST /threads` 会幂等 upsert 回来。
 *
 * ## 淘汰规则为什么这么绕
 *
 * 只按 LRU 淘汰会踩两类线程：
 * 1. 有活跃轮的（`isBusy`）—— 淘汰后 `/threads/:id/*` 突然 404，正在跑的轮次失去归属；
 * 2. 目标在驱动中的 —— 轮间空隙里没有 active run，但目标仍在推进。
 * 所以 `isBusy` 由调用方给（它知道 run 与 goal 的状态），这里只负责「挑最旧的空闲线程」。
 *
 * ## 满了怎么办
 *
 * 全是忙线程时 `upsert` 返回 `{ ok: false, reason: 'thread_limit_reached' }`，
 * 由 HTTP 层翻成 429：宁可让客户端等一下，也不能悄悄丢掉一个正在用的线程。
 */

const DEFAULT_MAX_THREADS = 2_000

interface ThreadRecord {
  thread_id: string
  created_at: string
  updated_at: string
  metadata: Record<string, unknown>
}

interface ThreadAtomicInput {
  threadID: string
  metadata?: Record<string, unknown>
  /** 注入时钟，测试用 */
  now?: string
}

type UpsertOutcome =
  | { ok: true; thread: ThreadRecord; created: boolean }
  | { ok: false; reason: 'thread_limit_reached' }

interface ThreadRegistryOptions {
  maxThreads?: number
  /** 该线程是否正忙（有活跃轮 / 目标在驱动）：淘汰时必须跳过 */
  isBusy?: (threadID: string) => boolean
  /** 淘汰后的清理由调用方接管（session 登记、revision 表等） */
  onEvict?: (threadID: string) => void
}

class ThreadRegistry {
  private readonly maxThreads: number
  private readonly isBusy?: (threadID: string) => boolean
  private readonly onEvict?: (threadID: string) => void
  /** threadID → 记录；Map 插入序即「创建顺序」，淘汰时再按 `updated_at` 精挑 */
  private readonly threads = new Map<string, ThreadRecord>()

  constructor(options: ThreadRegistryOptions = {}) {
    this.maxThreads = options.maxThreads ?? DEFAULT_MAX_THREADS
    this.isBusy = options.isBusy
    this.onEvict = options.onEvict
  }

  /** 只读查询；不存在返回 null */
  find(threadID: string): ThreadRecord | null {
    return this.threads.get(threadID) ?? null
  }

  /** 幂等 upsert：已存在就刷新 `updated_at`（有 `metadata` 时一并替换） */
  upsert(input: ThreadAtomicInput): UpsertOutcome {
    const key = input.threadID.trim()
    const now = input.now ?? new Date().toISOString()
    const existing = this.threads.get(key)
    if (existing) {
      existing.updated_at = now
      if (input.metadata) existing.metadata = input.metadata
      return { ok: true, thread: existing, created: false }
    }
    if (!this.evictOldestIdle()) return { ok: false, reason: 'thread_limit_reached' }
    const thread: ThreadRecord = {
      thread_id: key,
      created_at: now,
      updated_at: now,
      metadata: input.metadata ?? {}
    }
    this.threads.set(key, thread)
    return { ok: true, thread, created: true }
  }

  /** 删除（`DELETE /threads/:id` 用） */
  delete(threadID: string): boolean {
    return this.threads.delete(threadID.trim())
  }

  /**
   * 只刷新 `updated_at`，**不会新建**。
   *
   * 轮次结束时用它：此时线程可能已被淘汰（长时间不活跃），
   * 不能因为「一轮跑完了」就把它重新登记回表，拖慢真正的 LRU。
   */
  touch(threadID: string, now?: string): boolean {
    const existing = this.threads.get(threadID.trim())
    if (!existing) return false
    existing.updated_at = now ?? new Date().toISOString()
    return true
  }

  /** 全部 thread id（按插入顺序） */
  ids(): string[] {
    return [...this.threads.keys()]
  }

  size(): number {
    return this.threads.size
  }

  clear(): void {
    this.threads.clear()
  }

  /**
   * 腾一个位置出来。返回 false = 全长满了且都在忙。
   *
   * 不用插入序直接删：`updated_at` 才是「最近使用」，一个刚创建但一直被更新的线程
   * 不该被后来者挤掉。
   */
  private evictOldestIdle(): boolean {
    if (this.threads.size < this.maxThreads) return true
    let oldestID: string | null = null
    let oldestAt = Number.POSITIVE_INFINITY
    for (const [id, thread] of this.threads) {
      if (this.isBusy?.(id)) continue
      const at = Date.parse(thread.updated_at)
      if (Number.isFinite(at) && at < oldestAt) {
        oldestAt = at
        oldestID = id
      }
    }
    if (!oldestID) return false
    this.threads.delete(oldestID)
    this.onEvict?.(oldestID)
    return true
  }
}

export { DEFAULT_MAX_THREADS, ThreadRegistry }
export type { ThreadAtomicInput, ThreadRecord, ThreadRegistryOptions, UpsertOutcome }
