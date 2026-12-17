import { describe, expect, it, vi } from 'vitest'

import { createQueueRegistry } from './queue-registry'

describe('QueueRegistry', function () {
  it('两个实例互不可见', function () {
    const first = createQueueRegistry()
    const second = createQueueRegistry()
    first.pendingBySession.set('s1', [{ id: 'q1', text: 'hi', attachments: '[]' }])
    first.readySessions.add('s1')

    expect(first.pendingBySession.get('s1')).toHaveLength(1)
    expect(second.pendingBySession.get('s1')).toBeUndefined()
    expect(second.readySessions.has('s1')).toBe(false)
  })

  it('subscribe 返回退订函数，notify 只通知当前订阅者', function () {
    const registry = createQueueRegistry()
    const first = vi.fn()
    const second = vi.fn()
    const off = registry.subscribe(first)
    registry.subscribe(second)

    registry.notify()
    expect(first).toHaveBeenCalledTimes(1)
    expect(second).toHaveBeenCalledTimes(1)

    off()
    registry.notify()
    expect(first).toHaveBeenCalledTimes(1)
    expect(second).toHaveBeenCalledTimes(2)
  })

  it('reset 清空全部状态并通知一次', function () {
    const registry = createQueueRegistry()
    const listener = vi.fn()
    registry.subscribe(listener)
    registry.pendingBySession.set('s1', [])
    registry.readySessions.add('s1')
    registry.reconciledSessions.add('s1')
    registry.inflightReconcile.set('s1', Promise.resolve())
    registry.pumpArmed.set('s1', false)
    registry.pumpingSessions.add('s1')

    registry.reset()

    expect(registry.pendingBySession.size).toBe(0)
    expect(registry.readySessions.size).toBe(0)
    expect(registry.reconciledSessions.size).toBe(0)
    expect(registry.inflightReconcile.size).toBe(0)
    expect(registry.pumpArmed.size).toBe(0)
    expect(registry.pumpingSessions.size).toBe(0)
    expect(listener).toHaveBeenCalledTimes(1)
  })
})
