/**
 * SSE 连接登记：关停时全部断开，客户端自己断开时不泄漏。
 */
import { EventEmitter } from 'node:events'

import { describe, expect, it } from 'vitest'

import { SSEConnections } from '@/application/events/sse-connections'

/** 最小可用的 `Response` 替身：只需要 `on('close')` 与 `end()` */
function toRes(): {
  ended: number
  on: (event: string, listener: () => void) => void
  end: () => void
  close: () => void
} {
  const emitter = new EventEmitter()
  return {
    ended: 0,
    on: function (event: string, listener: () => void): void {
      emitter.on(event, listener)
    },
    end: function (): void {
      this.ended += 1
    },
    close: function (): void {
      emitter.emit('close')
    }
  }
}

describe('new SSEConnections', function () {
  it('登记后 size 增加；客户端断开自动移除', function () {
    const connections = new SSEConnections()
    const res = toRes()

    connections.track(res as never)
    expect(connections.size()).toBe(1)

    res.close()
    expect(connections.size()).toBe(0)
  })

  it('closeAll 断开全部并清表', function () {
    const connections = new SSEConnections()
    const first = toRes()
    const second = toRes()
    connections.track(first as never)
    connections.track(second as never)

    connections.closeAll()

    expect(first.ended).toBe(1)
    expect(second.ended).toBe(1)
    expect(connections.size()).toBe(0)
  })

  it('end() 抛错时不影响其它连接（连接可能已经半关）', function () {
    const connections = new SSEConnections()
    const broken = toRes()
    broken.end = function (): void {
      throw new Error('socket already closed')
    }
    const healthy = toRes()
    connections.track(broken as never)
    connections.track(healthy as never)

    expect(function () {
      connections.closeAll()
    }).not.toThrow()
    expect(healthy.ended).toBe(1)
    expect(connections.size()).toBe(0)
  })
})
