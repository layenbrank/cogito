/**
 * ingest 队列的**并发闸**：同一份文件只能被一个 worker 认领。
 *
 * 旧实现没有单飞闸，两个触发点（enqueue / retry / unblock）会在
 * `await isAcpIngestReady()` 的窗口里各自挑中同一条 pending，双双跑一遍 ingest。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const runIngest = vi.hoisted(() => vi.fn())

vi.mock('@/views/knowledge/lib/ingest-runner.ts', function () {
  return { runIngest }
})

vi.mock('@/views/knowledge/lib/ingest-acp-analyzer.ts', function () {
  return {
    isAcpIngestReady: async function () {
      return true
    }
  }
})

vi.mock('@/views/knowledge/lib/ingest-analyze.ts', function () {
  return {
    hasRegisteredIngestAnalyzer: function () {
      // 走「先 await 就绪、再认领」这条路径：这正是旧实现会重复认领的窗口
      return true
    }
  }
})

vi.mock('@/views/knowledge/lib/sweep-reviews.ts', function () {
  return {
    sweepReviewsOnDrain: async function () {
      /* 队列测试不关心审核收尾 */
    }
  }
})

vi.mock('@/stores/spaces', function () {
  return {
    useSpacesStore: {
      getState: function () {
        return {
          spaces: [{ id: 'space-1', rootPath: 'D:/wiki' }],
          activeSpaceID: 'space-1'
        }
      }
    }
  }
})

import {
  QUEUE_STORAGE_KEY,
  useIngestQueueStore
} from '@/views/knowledge/lib/ingest-queue.ts'

beforeEach(function () {
  localStorage.clear()
  runIngest.mockReset()
  useIngestQueueStore.setState({ items: [], isPaused: false })
})

describe('ingest 队列', function () {
  it('并发触发只认领一次，不重复跑同一份文件', async function () {
    let release = function (): void {}
    const gate = new Promise<void>(function (resolve) {
      release = resolve
    })
    runIngest.mockImplementation(async function () {
      await gate
      return { skipped: false, wikiPath: 'wiki/x.md', title: 'x', wikiPaths: ['wiki/x.md'] }
    })

    useIngestQueueStore.getState().enqueue('raw/sources/a.md')
    const first = useIngestQueueStore.getState().runNext()
    const second = useIngestQueueStore.getState().runNext()
    await vi.waitFor(function () {
      expect(runIngest).toHaveBeenCalledTimes(1)
    })
    release()
    await Promise.all([first, second])

    await vi.waitFor(function () {
      const item = useIngestQueueStore
        .getState()
        .items.find(function (row) {
          return row.path === 'raw/sources/a.md'
        })
      expect(item?.status).toBe('succeeded')
    })
    expect(runIngest).toHaveBeenCalledTimes(1)
  })

  it('队列读回时修剪终态记录，localStorage 不无限增长', function () {
    const terminal = Array.from({ length: 60 }, function (_unused, index) {
      return {
        id: `done-${index}`,
        path: `raw/sources/${index}.md`,
        status: 'succeeded' as const,
        attempts: 0
      }
    })
    localStorage.setItem(QUEUE_STORAGE_KEY, JSON.stringify(terminal))

    useIngestQueueStore.getState().bootstrap()

    expect(useIngestQueueStore.getState().items).toHaveLength(50)
    // 保留的是最近的 50 条
    expect(useIngestQueueStore.getState().items[0]?.id).toBe('done-10')
  })
})
