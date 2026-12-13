import { describe, expect, it } from 'vitest'

import type { BackgroundTurn } from '@/features/agent/acp/background-turn'

import { createTurnRegistry } from './turn-registry'

function turn(threadID: string): BackgroundTurn {
  return {
    threadID,
    events: [],
    dropped: 0,
    status: 'running',
    cancel: new AbortController(),
    listeners: new Set(),
    deliveredTerminal: false,
    start: async function* () {},
    persister: null,
    pendingAppend: [],
    appendScheduled: false,
    appendFlight: Promise.resolve()
  }
}

describe('TurnRegistry', function () {
  it('两个实例互不可见', function () {
    const first = createTurnRegistry()
    const second = createTurnRegistry()
    first.set(turn('t1'))

    expect(first.find('t1')?.threadID).toBe('t1')
    expect(second.find('t1')).toBeNull()
    expect(second.size).toBe(0)
  })

  it('deleteIf 只删「登记的还是这一轮」', function () {
    const registry = createTurnRegistry()
    const stale = turn('t1')
    const current = turn('t1')
    registry.set(stale)
    registry.set(current)

    registry.deleteIf(stale)
    expect(registry.find('t1')).toBe(current)

    registry.deleteIf(current)
    expect(registry.find('t1')).toBeNull()
  })

  it('钩子可退订，且单个钩子抛错不影响其余', async function () {
    const registry = createTurnRegistry()
    const seen: string[] = []
    const off = registry.subscribeFinished(function () {
      throw new Error('boom')
    })
    registry.subscribeFinished(function (finished) {
      seen.push(finished.threadID)
    })

    await registry.notifyFinished(turn('t1'))
    expect(seen).toEqual(['t1'])

    off()
    seen.length = 0
    await registry.notifyFinished(turn('t2'))
    expect(seen).toEqual(['t2'])
  })

  it('persister 由 registry 持有', function () {
    const registry = createTurnRegistry()
    const persister = function () {}
    expect(registry.getPersister()).toBeNull()
    registry.bindPersister(persister)
    expect(registry.getPersister()).toBe(persister)
    registry.bindPersister(null)
    expect(registry.getPersister()).toBeNull()
  })

  it('clear 只清登记，不调用 cancel', function () {
    const registry = createTurnRegistry()
    const running = turn('t1')
    registry.set(running)

    registry.clear()

    expect(registry.size).toBe(0)
    expect(running.cancel.signal.aborted).toBe(false)
  })
})
