import { describe, expect, it, vi } from 'vitest'

import type { GoalRun } from '@/features/agent/goal-run'
import type { GoalRecord } from '@/features/agent/plan-store'

import { createGoalRegistry } from './goal-registry'

function record(sessionID: string): GoalRecord {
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

function run(sessionID: string): GoalRun {
  return {
    threadID: sessionID,
    objective: 'o',
    budget: 6,
    used: 0,
    progress: null,
    status: 'running'
  }
}

describe('GoalRegistry', function () {
  it('两个实例互不可见', function () {
    const first = createGoalRegistry()
    const second = createGoalRegistry()
    const key = record('s1')
    first.setRun(key, run('s1'))
    first.setPrompt('s1', 'go')
    first.writeGeneration('s1', 2)

    expect(first.getRun(key)?.threadID).toBe('s1')
    expect(second.getRun(key)).toBeNull()
    expect(second.getPrompt('s1')).toBeNull()
    expect(second.readGeneration('s1')).toBe(0)
  })

  it('prompt 可读可忘，代数可写', function () {
    const registry = createGoalRegistry()
    registry.setPrompt(' s1 ', ' go ')
    expect(registry.getPrompt(' s1 ')).toBe(' go ')
    registry.forgetPrompt(' s1 ')
    expect(registry.getPrompt(' s1 ')).toBeNull()

    registry.writeGeneration('s1', 3)
    expect(registry.readGeneration('s1')).toBe(3)
  })

  it('预算订阅可退订，reset 清空镜像并通知', function () {
    const registry = createGoalRegistry()
    const listener = vi.fn()
    const off = registry.subscribeBudget(listener)
    registry.writeGeneration('s1', 1)
    registry.setPrompt('s1', 'x')

    registry.reset()
    expect(registry.readGeneration('s1')).toBe(0)
    expect(registry.getPrompt('s1')).toBeNull()
    expect(listener).toHaveBeenCalledTimes(1)

    off()
    registry.notifyBudget()
    expect(listener).toHaveBeenCalledTimes(1)
  })
})
