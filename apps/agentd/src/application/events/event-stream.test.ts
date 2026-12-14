/**
 * 事件流连接的顺序规则。
 *
 * 这四条顺序错了都会表现为「前端偶尔缺一段正文」——最难查的那类问题，
 * 所以用 sink 收集写入序列直接断言，不再依赖 SSE 集成测试。
 */
import { describe, expect, it } from 'vitest'

import { EventHub } from '@/application/events/hub'
import type { RunEvent } from '@/application/events/hub'
import { RunRegistry } from '@/application/runs/run-registry'
import { EventStream } from '@/application/events/event-stream'
import type { SyncFrame } from '@/application/events/event-stream'

interface Recorded {
  kind: 'run' | 'sync'
  event?: RunEvent
  frame?: SyncFrame
}

function toHarness() {
  const hub = new EventHub({ epoch: 'E' })
  const registry = new RunRegistry()
  const written: Recorded[] = []
  const stream = new EventStream({
    events: hub,
    registry,
    pendingApprovals: function () {
      return [
        {
          requestId: 'a1',
          threadID: 't1',
          sessionId: 's1',
          toolCall: {},
          options: [],
          createdAt: 0
        }
      ]
    },
    pendingElicitations: function () {
      return []
    }
  })
  const sink = {
    send(event: RunEvent): void {
      written.push({ kind: 'run', event })
    },
    sendSync(frame: SyncFrame): void {
      written.push({ kind: 'sync', frame })
    }
  }
  return { hub, registry, stream, sink, written }
}

describe('new EventStream', function () {
  it('sync 在补发之后、实时尾部之前', function () {
    const { hub, stream, sink, written } = toHarness()
    hub.emit('t1', 'update', { n: 1 })
    hub.emit('t1', 'update', { n: 2 })

    stream.open({ threadID: 't1' }, sink)

    expect(written.map(function (item) {
      return item.kind
    })).toEqual(['run', 'run', 'sync'])
  })

  it('sync.lastSeq 是「已写到连接上」的位置（不是服务端最新）', function () {
    const { hub, stream, sink, written } = toHarness()
    hub.emit('t1', 'update', { n: 1 })
    hub.emit('t1', 'update', { n: 2 })
    hub.emit('t1', 'update', { n: 3 })

    // 只要 seq > 1 的
    stream.open({ threadID: 't1', after: 1 }, sink)

    const sync = written.find(function (item) {
      return item.kind === 'sync'
    })
    expect(sync?.frame?.lastSeq).toBe(3)
    expect(written.filter(function (item) {
      return item.kind === 'run'
    })).toHaveLength(2)
  })

  it('实时事件在 sync 之后逐条推送，且不重复', function () {
    const { hub, stream, sink, written } = toHarness()
    hub.emit('t1', 'update', { n: 1 })

    const handle = stream.open({ threadID: 't1' }, sink)
    hub.emit('t1', 'update', { n: 2 })
    handle.close()

    const kinds = written.map(function (item) {
      return item.kind
    })
    expect(kinds).toEqual(['run', 'sync', 'run'])
    expect(written[2].event?.seq).toBe(2)
  })

  it('sync 帧带出待办票据与活跃轮次', function () {
    const { registry, stream, sink, written } = toHarness()
    const claimed = registry.claim({
      threadID: 't1',
      runID: 'run-9',
      revision: 1,
      controller: new AbortController()
    })
    expect(claimed.ok).toBe(true)

    stream.open({ threadID: 't1' }, sink)

    const sync = written[0].frame
    expect(sync?.activeRunID).toBe('run-9')
    // 票据原样透传（这里只锁「带出来了」与关键字段，不锁全量形状）
    expect(sync?.approvals).toMatchObject([{ requestId: 'a1' }])
    expect(sync?.elicitations).toEqual([])
    expect(sync?.degraded).toBe(false)
  })

  it('close 之后不再推送实时事件', function () {
    const { hub, stream, sink, written } = toHarness()
    const handle = stream.open({ threadID: 't1' }, sink)
    const before = written.length

    handle.close()
    hub.emit('t1', 'update', { n: 1 })

    expect(written).toHaveLength(before)
  })
})
