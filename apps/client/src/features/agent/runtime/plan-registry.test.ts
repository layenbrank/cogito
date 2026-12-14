import { afterEach, describe, expect, it, vi } from 'vitest'

import type { GoalRecord, PlanRecord } from '@/features/agent/plan'

import { createPlanRegistry } from './plan-registry'

function plan(sessionID: string): PlanRecord {
  return {
    id: 'p1',
    sessionID,
    title: 't',
    overview: 'o',
    steps: [],
    body: 'b',
    status: 'draft',
    source: 'thread',
    filePath: null,
    revision: 1,
    executedRevision: null,
    supersededBy: null,
    digest: 'd',
    truncated: false,
    createdAt: 1,
    updatedAt: 1,
    executedAt: null,
    finishedAt: null
  }
}

function goal(sessionID: string): GoalRecord {
  return {
    id: 'g1',
    sessionID,
    summary: 's',
    detail: 'd',
    budget: 6,
    used: 0,
    progressDone: null,
    progressTotal: null,
    status: 'running',
    approvalBefore: null,
    expectedPrompt: null,
    leaseRunID: null,
    leaseUntil: null,
    modeBefore: null,
    createdAt: 1,
    updatedAt: 1
  }
}

afterEach(function () {
  vi.useRealTimers()
})

describe('PlanRegistry', function () {
  it('两个实例互不可见', function () {
    const first = createPlanRegistry()
    const second = createPlanRegistry()
    first.plans.set('s1', plan('s1'))

    expect(first.plans.get('s1')?.id).toBe('p1')
    expect(second.plans.get('s1')).toBeUndefined()
  })

  it('待写项按会话合并，后写覆盖前写', function () {
    const registry = createPlanRegistry()
    registry.bindFlush(async function () {})
    registry.schedulePlan('s1', 'write')
    registry.schedulePlan('s1', 'remove')

    expect(registry.pendingPlans.get('s1')).toBe('remove')

    const taken = registry.takePending()
    expect(taken.plans).toEqual([['s1', 'remove']])
    expect(registry.pendingPlans.size).toBe(0)
  })

  it('定时器到点调用注入的 flush', async function () {
    vi.useFakeTimers()
    const registry = createPlanRegistry()
    const flush = vi.fn(async function () {})
    registry.bindFlush(flush)

    registry.scheduleGoal('s1', 'write')
    expect(flush).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(400)
    expect(flush).toHaveBeenCalledTimes(1)
  })

  it('同一窗口内的连续写只触发一次 flush', async function () {
    vi.useFakeTimers()
    const registry = createPlanRegistry()
    const flush = vi.fn(async function () {})
    registry.bindFlush(flush)

    registry.schedulePlan('s1', 'write')
    await vi.advanceTimersByTimeAsync(200)
    registry.schedulePlan('s2', 'write')
    await vi.advanceTimersByTimeAsync(400)

    expect(flush).toHaveBeenCalledTimes(1)
  })

  it('reset 清空全部状态并取消定时器', async function () {
    vi.useFakeTimers()
    const registry = createPlanRegistry()
    const flush = vi.fn(async function () {})
    registry.bindFlush(flush)
    registry.plans.set('s1', plan('s1'))
    registry.goals.set('s1', goal('s1'))
    registry.persistedPlans.set('s1', plan('s1'))
    registry.persistedGoals.set('s1', goal('s1'))
    registry.schedulePlan('s1', 'write')

    registry.reset()
    await vi.advanceTimersByTimeAsync(1_000)

    expect(registry.plans.size).toBe(0)
    expect(registry.goals.size).toBe(0)
    expect(registry.persistedPlans.size).toBe(0)
    expect(registry.persistedGoals.size).toBe(0)
    expect(registry.pendingPlans.size).toBe(0)
    expect(flush).not.toHaveBeenCalled()
  })

  it('订阅可退订', function () {
    const registry = createPlanRegistry()
    const listener = vi.fn()
    const off = registry.subscribe(listener)

    registry.notify()
    expect(listener).toHaveBeenCalledTimes(1)

    off()
    registry.notify()
    expect(listener).toHaveBeenCalledTimes(1)
  })
})
