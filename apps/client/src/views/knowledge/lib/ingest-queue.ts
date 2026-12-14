/**
 * 知识入库队列（localStorage 持久化）+ 串行 runNext。
 * ACP 不可用时任务标 blocked（对标 llm_wiki blockedOnLlmConfig）。
 */
import { create } from 'zustand'

import { useSpacesStore } from '@/stores/spaces'
import { isAcpIngestReady } from '@/views/knowledge/lib/ingest-acp-analyzer.ts'
import { hasRegisteredIngestAnalyzer } from '@/views/knowledge/lib/ingest-analyze.ts'
import { runIngest } from '@/views/knowledge/lib/ingest-runner.ts'
import { readSourceWatchConfig } from '@/views/knowledge/lib/source-watch-config.ts'
import { sweepReviewsOnDrain } from '@/views/knowledge/lib/sweep-reviews.ts'

const QUEUE_STORAGE_KEY = 'knowledge.ingest.queue'

type IngestStatus =
  | 'pending'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'cancelled'
  | 'skipped'
  | 'blocked'

interface IngestQueueItem {
  id: string
  path: string
  status: IngestStatus
  error?: string
  attempts: number
  wikiPath?: string
}

interface IngestQueueState {
  items: IngestQueueItem[]
  isPaused: boolean
  enqueue: (path: string) => string
  cancel: (id: string) => void
  retry: (id: string) => void
  pause: () => void
  resume: () => void
  retryAllFailed: () => void
  bootstrap: () => void
  runNext: () => Promise<void>
  unblockReady: () => Promise<void>
}

function readQueueFromStorage(): IngestQueueItem[] {
  if (typeof window === 'undefined') return []
  try {
    const raw = window.localStorage.getItem(QUEUE_STORAGE_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    return pruneQueue(
      parsed.filter(function (item): item is IngestQueueItem {
        if (!item || typeof item !== 'object') return false
        const row = item as Record<string, unknown>
        return typeof row.id === 'string' && typeof row.path === 'string'
      })
    )
  } catch (error) {
    console.warn('[knowledge/ingest] 读取队列失败', error)
    return []
  }
}

/**
 * 只保留最近 50 条终态记录。
 *
 * 定时导入每个 tick 都会把文件再走一遍入队；去重只拦 pending/running/blocked，
 * succeeded 不修剪的话 localStorage 与活动列表会无限增长。
 */
const TERMINAL_KEEP = 50

function pruneQueue(items: IngestQueueItem[]): IngestQueueItem[] {
  const terminal = items.filter(function (item) {
    return item.status !== 'pending' && item.status !== 'running' && item.status !== 'blocked'
  })
  if (terminal.length <= TERMINAL_KEEP) return items
  const keep = new Set(
    terminal.slice(-TERMINAL_KEEP).map(function (item) {
      return item.id
    })
  )
  return items.filter(function (item) {
    return (
      item.status === 'pending' ||
      item.status === 'running' ||
      item.status === 'blocked' ||
      keep.has(item.id)
    )
  })
}

function writeQueueToStorage(items: IngestQueueItem[]): void {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.setItem(QUEUE_STORAGE_KEY, JSON.stringify(pruneQueue(items)))
  } catch (error) {
    console.warn('[knowledge/ingest] 写入队列失败', error)
  }
}

function patchItem(
  items: IngestQueueItem[],
  id: string,
  patch: Partial<IngestQueueItem>
): IngestQueueItem[] {
  return items.map(function (item) {
    if (item.id !== id) return item
    return { ...item, ...patch }
  })
}

function findActiveRootPath(): string | null {
  const state = useSpacesStore.getState()
  const space = state.spaces.find(function (item) {
    return item.id === state.activeSpaceID
  })
  return space?.rootPath ?? null
}

/**
 * 单飞闸：同一时刻只允许一轮 drain。
 *
 * 没有它时，两个触发点（enqueue / retry / unblock）会在 `await isAcpIngestReady()` 的窗口里
 * 各自挑中同一条 pending，双双置 running 并跑同一份文件；`ingestConcurrency` 也因此失效。
 */
let draining = false

const useIngestQueueStore = create<IngestQueueState>(function (set, get) {
  return {
    items: [],
    isPaused: false,

    bootstrap: function () {
      set({ items: readQueueFromStorage() })
    },

    pause: function () {
      set({ isPaused: true })
    },

    resume: function () {
      set({ isPaused: false })
      void get().runNext()
    },

    retryAllFailed: function () {
      set(function (state) {
        const items = state.items.map(function (item) {
          if (item.status !== 'failed' && item.status !== 'blocked' && item.status !== 'cancelled') {
            return item
          }
          return { ...item, status: 'pending' as const, error: undefined, attempts: item.attempts + 1 }
        })
        writeQueueToStorage(items)
        return { items }
      })
      void get().runNext()
    },

    enqueue: function (path) {
      const trimmed = path.trim()
      if (!trimmed) return ''
      const dup = get().items.find(function (item) {
        return (
          item.path === trimmed &&
          (item.status === 'pending' ||
            item.status === 'running' ||
            item.status === 'blocked')
        )
      })
      if (dup) return dup.id

      const id =
        typeof crypto !== 'undefined' && crypto.randomUUID
          ? crypto.randomUUID()
          : `ingest-${Date.now()}`
      const item: IngestQueueItem = {
        id,
        path: trimmed,
        status: 'pending',
        attempts: 0
      }
      set(function (state) {
        const items = pruneQueue([...state.items, item])
        writeQueueToStorage(items)
        return { items }
      })
      void get().runNext()
      return id
    },

    cancel: function (id) {
      set(function (state) {
        const items = patchItem(state.items, id, { status: 'cancelled' })
        writeQueueToStorage(items)
        return { items }
      })
    },

    retry: function (id) {
      set(function (state) {
        const current = state.items.find(function (item) {
          return item.id === id
        })
        const items = patchItem(state.items, id, {
          status: 'pending',
          error: undefined,
          attempts: (current?.attempts ?? 0) + 1
        })
        writeQueueToStorage(items)
        return { items }
      })
      void get().runNext()
    },

    unblockReady: async function () {
      const ready = !hasRegisteredIngestAnalyzer() || (await isAcpIngestReady())
      if (!ready) return
      set(function (state) {
        const items = state.items.map(function (item) {
          if (item.status !== 'blocked') return item
          return { ...item, status: 'pending' as const, error: undefined }
        })
        writeQueueToStorage(items)
        return { items }
      })
      void get().runNext()
    },

    runNext: async function () {
      if (draining) return
      draining = true
      const blockedReason = 'ACP/模型未就绪，请配置供应商后重试'
      try {
        const concurrency = Math.max(1, readSourceWatchConfig().ingestConcurrency)
        if (hasRegisteredIngestAnalyzer() && !(await isAcpIngestReady())) {
          // 同一原因卡住整队：只标第一条会让后面每条都重复探测一次
          set(function (state) {
            const items = state.items.map(function (item) {
              if (item.status !== 'pending') return item
              return { ...item, status: 'blocked' as const, error: blockedReason }
            })
            writeQueueToStorage(items)
            return { items }
          })
          return
        }

        // 认领必须同步完成：`find` 与 `set(running)` 之间不能有 await，否则两个 worker 会抢同一条
        const claimNext = function (): IngestQueueItem | null {
          const next = get().items.find(function (item) {
            return item.status === 'pending'
          })
          if (!next) return null
          set(function (state) {
            const items = patchItem(state.items, next.id, { status: 'running' })
            writeQueueToStorage(items)
            return { items }
          })
          return next
        }

        const worker = async function (): Promise<void> {
          for (;;) {
            if (get().isPaused) return
            const next = claimNext()
            if (!next) return

            const rootPath = findActiveRootPath()
            if (!rootPath) {
              set(function (state) {
                const items = patchItem(state.items, next.id, {
                  status: 'failed',
                  error: '无活动空间'
                })
                writeQueueToStorage(items)
                return { items }
              })
              continue
            }

            try {
              const result = await runIngest({ rootPath, path: next.path })
              set(function (state) {
                const items = patchItem(state.items, next.id, {
                  status: result.skipped ? 'skipped' : 'succeeded',
                  wikiPath: result.wikiPath,
                  error: result.reason
                })
                writeQueueToStorage(items)
                return { items }
              })
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error)
              console.error('[knowledge/ingest] runNext failed', error)
              set(function (state) {
                const items = patchItem(state.items, next.id, {
                  status: 'failed',
                  error: message
                })
                writeQueueToStorage(items)
                return { items }
              })
            }
          }
        }

        await Promise.all(
          Array.from({ length: concurrency }, function () {
            return worker()
          })
        )

        const stillActive = get().items.some(function (item) {
          return item.status === 'pending' || item.status === 'running'
        })
        if (!stillActive) {
          void sweepReviewsOnDrain()
        }
      } finally {
        draining = false
      }

      // drain 期间新入队的任务：这一轮已经退出，补一轮（由单飞闸保证不会叠加）
      if (!get().isPaused) {
        const stillPending = get().items.some(function (item) {
          return item.status === 'pending'
        })
        if (stillPending) void get().runNext()
      }
    }
  }
})

export { QUEUE_STORAGE_KEY, useIngestQueueStore }
export type { IngestQueueItem, IngestStatus, IngestQueueState }
