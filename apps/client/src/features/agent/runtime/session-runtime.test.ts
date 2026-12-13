import { describe, expect, it, vi } from 'vitest'

import { createSessionRuntime } from './session-runtime'
import type { ThreadSession } from '@/features/agent/port/session/schema'

function record(threadID: string): ThreadSession {
  return {
    threadID,
    sessionID: null,
    MCPServers: [],
    run: null,
    agentMode: null,
    lastSeq: 0,
    epoch: null
  }
}

function createHarness() {
  const cancelled: string[] = []
  const forgotten: string[] = []
  let cleared = 0
  const runtime = createSessionRuntime({
    cancelThread(id) {
      cancelled.push(id)
    },
    clearSentSystemText() {
      cleared += 1
    },
    forgetSentSystemText(id) {
      forgotten.push(id)
    }
  })
  return { runtime, cancelled, forgotten, get cleared() { return cleared } }
}

describe('SessionRuntime', function () {
  it('两个实例的状态互不可见', function () {
    const first = createHarness()
    const second = createHarness()
    first.runtime.sessions.set('t1', record('t1'))
    first.runtime.seqs.set('t1', 9)

    expect(first.runtime.find('t1')?.threadID).toBe('t1')
    expect(second.runtime.find('t1')).toBeNull()
    expect(second.runtime.seqs.get('t1')).toBeUndefined()
  })

  it('forget 会 abort 本轮、通知 agentd 并清掉该会话缓存', function () {
    const harness = createHarness()
    const abort = vi.fn()
    const session = record('t1')
    session.run = {
      controller: { abort } as unknown as AbortController,
      runIDRef: { current: 'r1' },
      inject: vi.fn()
    }
    harness.runtime.sessions.set('t1', session)
    harness.runtime.seqs.set('t1', 3)

    harness.runtime.forget('t1')

    expect(abort).toHaveBeenCalledTimes(1)
    expect(harness.cancelled).toEqual(['t1'])
    expect(harness.forgotten).toEqual(['t1'])
    expect(harness.runtime.find('t1')).toBeNull()
    expect(harness.runtime.seqs.get('t1')).toBeUndefined()
  })

  it('clear 会停掉全部线程并清掉系统提示缓存', function () {
    const harness = createHarness()
    harness.runtime.sessions.set('t1', record('t1'))
    harness.runtime.sessions.set('t2', record('t2'))
    harness.runtime.seqs.set('t1', 1)
    harness.runtime.seqs.set('t2', 2)

    harness.runtime.clear()

    expect(harness.cancelled.sort()).toEqual(['t1', 't2'])
    expect(harness.cleared).toBe(1)
    expect(harness.runtime.sessions.size).toBe(0)
    expect(harness.runtime.seqs.size).toBe(0)
  })

  it('dispose 幂等', function () {
    const harness = createHarness()
    harness.runtime.sessions.set('t1', record('t1'))

    harness.runtime.dispose()
    harness.runtime.dispose()

    expect(harness.cancelled).toEqual(['t1'])
    expect(harness.cleared).toBe(1)
  })
})
