/**
 * 线程登记表：幂等 upsert、忙碌线程不被淘汰、满了给 429 语义。
 */
import { describe, expect, it } from 'vitest'

import { ThreadRegistry } from '@/application/threads/thread-registry'

describe('new ThreadRegistry', function () {
  it('upsert 幂等：第二次是刷新，不是新建', function () {
    const registry = new ThreadRegistry()
    const first = registry.upsert({ threadID: 't1', now: '2026-01-01T00:00:00.000Z' })
    expect(first).toMatchObject({ ok: true, created: true })

    const second = registry.upsert({ threadID: 't1', now: '2026-01-02T00:00:00.000Z' })
    expect(second).toMatchObject({ ok: true, created: false })
    expect(registry.size()).toBe(1)

    const record = registry.find('t1')
    expect(record?.created_at).toBe('2026-01-01T00:00:00.000Z')
    expect(record?.updated_at).toBe('2026-01-02T00:00:00.000Z')
  })

  it('带 metadata 时整体替换，不带时保留原值', function () {
    const registry = new ThreadRegistry()
    registry.upsert({ threadID: 't1', metadata: { a: 1 } })
    registry.upsert({ threadID: 't1' })
    expect(registry.find('t1')?.metadata).toEqual({ a: 1 })

    registry.upsert({ threadID: 't1', metadata: { b: 2 } })
    expect(registry.find('t1')?.metadata).toEqual({ b: 2 })
  })

  it('超过上限时淘汰最久未更新的空闲线程', function () {
    const registry = new ThreadRegistry({ maxThreads: 2 })
    registry.upsert({ threadID: 'old', now: '2026-01-01T00:00:00.000Z' })
    registry.upsert({ threadID: 'recent', now: '2026-01-03T00:00:00.000Z' })
    // old 是空的、但更旧 → 先淘汰它
    const outcome = registry.upsert({ threadID: 'new', now: '2026-01-04T00:00:00.000Z' })

    expect(outcome).toMatchObject({ ok: true, created: true })
    expect(registry.find('old')).toBeNull()
    expect(registry.find('recent')).not.toBeNull()
  })

  it('忙碌线程一律不淘汰；全忙时返回 thread_limit_reached', function () {
    const registry = new ThreadRegistry({
      maxThreads: 2,
      isBusy: function () {
        return true
      }
    })
    registry.upsert({ threadID: 'a', now: '2026-01-01T00:00:00.000Z' })
    registry.upsert({ threadID: 'b', now: '2026-01-02T00:00:00.000Z' })

    const outcome = registry.upsert({ threadID: 'c' })
    expect(outcome).toEqual({ ok: false, reason: 'thread_limit_reached' })
    expect(registry.size()).toBe(2)
  })

  it('淘汰时通过 onEvict 通知调用方清理派生状态', function () {
    const evicted: string[] = []
    const registry = new ThreadRegistry({
      maxThreads: 1,
      onEvict: function (threadID) {
        evicted.push(threadID)
      }
    })
    registry.upsert({ threadID: 'a', now: '2026-01-01T00:00:00.000Z' })
    registry.upsert({ threadID: 'b', now: '2026-01-02T00:00:00.000Z' })

    expect(evicted).toEqual(['a'])
  })

  it('全忙但还没到上限时照常新建', function () {
    const registry = new ThreadRegistry({
      maxThreads: 3,
      isBusy: function () {
        return true
      }
    })
    expect(registry.upsert({ threadID: 'a' })).toMatchObject({ ok: true, created: true })
    expect(registry.upsert({ threadID: 'b' })).toMatchObject({ ok: true, created: true })
    expect(registry.size()).toBe(2)
  })
})
