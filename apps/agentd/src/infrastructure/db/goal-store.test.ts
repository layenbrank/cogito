import { beforeEach, describe, expect, it } from 'vitest'

import type { GoalSpec } from '@cogito/agent-protocol/goal'

import { openDb } from '@/infrastructure/db'
import { GoalStore } from '@/infrastructure/db/goal-store'

function openTestStore(): { store: GoalStore; close: () => void } {
  const db = openDb(':memory:')
  return {
    store: new GoalStore(db),
    close: function () {
      db.close()
    }
  }
}

const spec: GoalSpec = {
  objective: '把执行链路搬进 agentd',
  turnBudget: 3,
  tokenBudget: 1000,
  tasks: [
    { id: 't1', title: '读现状', status: 'pending' },
    { id: 't2', title: '写实现', status: 'pending', dependsOn: ['t1'], parallelizable: true }
  ]
}

describe('agentd/goal-store：目标状态', function () {
  let store: GoalStore
  let close: () => void

  beforeEach(function () {
    const created = openTestStore()
    store = created.store
    close = created.close
  })

  it('start 落 objective / 预算 / 任务 DAG，初始 active 且计数归零', function () {
    const goal = store.start({ threadID: 'th1', runID: 'run1', spec })
    expect(goal).toMatchObject({
      threadID: 'th1',
      runID: 'run1',
      objective: spec.objective,
      status: 'active',
      turnBudget: 3,
      tokenBudget: 1000,
      turnsUsed: 0,
      tokensUsed: 0
    })

    const snapshot = store.read('th1')
    expect(snapshot.tasks).toEqual(spec.tasks)
    close()
  })

  it('instructions 落 goal_run_meta，重复 start 更新，clear 同步删除', function () {
    store.start({
      threadID: 'th1',
      runID: 'run1',
      spec: { objective: '目标', instructions: '只在 C:\\work 内操作' }
    })
    expect(store.read('th1').goal?.instructions).toBe('只在 C:\\work 内操作')

    store.start({
      threadID: 'th1',
      runID: 'run2',
      spec: { objective: '目标', instructions: '新的说明' }
    })
    expect(store.read('th1').goal?.instructions).toBe('新的说明')

    store.clear('th1')
    expect(store.read('th1').goal).toBeNull()
    close()
  })

  it('重复 start 是替换：计数与任务整份重置', function () {
    store.start({ threadID: 'th1', runID: 'run1', spec })
    store.recordTurn('th1', 'run1', 200)
    const next = store.start({
      threadID: 'th1',
      runID: 'run2',
      spec: { objective: '新目标' }
    })

    expect(next.runID).toBe('run2')
    expect(next.turnsUsed).toBe(0)
    expect(next.tokensUsed).toBe(0)
    expect(store.read('th1').tasks).toEqual([])
    close()
  })

  it('状态迁移：active ↔ paused；终态不能被"暂停"覆盖', function () {
    store.start({ threadID: 'th1', runID: 'run1', spec })
    expect(store.transition('th1', 'run1', 'paused')?.status).toBe('paused')
    expect(store.transition('th1', 'run1', 'active')?.status).toBe('active')
    expect(store.transition('th1', 'run1', 'complete')?.status).toBe('complete')
    // 已完成的目标不能被 pause / blocked 悄悄改写
    expect(store.transition('th1', 'run1', 'paused')).toBeNull()
    expect(store.transition('th1', 'run1', 'blocked')).toBeNull()
    // 用户显式恢复是允许的
    expect(store.transition('th1', 'run1', 'active')?.status).toBe('active')
    close()
  })

  it('runID 不匹配（旧 run 的迟到回调）不改状态', function () {
    store.start({ threadID: 'th1', runID: 'run1', spec })
    expect(store.transition('th1', 'old-run', 'complete')).toBeNull()
    expect(store.recordTurn('th1', 'old-run', 10)).toBeNull()
    expect(store.readGoal('th1')?.status).toBe('active')
    close()
  })

  it('轮次预算用尽 → budget_limited / turn_exhausted', function () {
    store.start({ threadID: 'th1', runID: 'run1', spec: { objective: '短目标', turnBudget: 3 } })

    expect(store.recordTurn('th1', 'run1', 0)?.status).toBe('active')
    expect(store.recordTurn('th1', 'run1', 0)?.status).toBe('active')
    const third = store.recordTurn('th1', 'run1', 0)
    expect(third?.status).toBe('budget_limited')
    expect(third?.terminationReason).toBe('turn_exhausted')
    expect(third?.turnsUsed).toBe(3)
    close()
  })

  it('token 预算用尽 → budget_limited / token_budget，并保留累计值', function () {
    store.start({
      threadID: 'th1',
      runID: 'run1',
      spec: { objective: '贵目标', tokenBudget: 100 }
    })

    expect(store.recordTurn('th1', 'run1', 60)?.status).toBe('active')
    const second = store.recordTurn('th1', 'run1', 50)
    expect(second?.status).toBe('budget_limited')
    expect(second?.terminationReason).toBe('token_budget')
    expect(second?.tokensUsed).toBe(110)
    close()
  })

  it('终态不会因为后续 recordTurn 被改回 active', function () {
    store.start({ threadID: 'th1', runID: 'run1', spec: { objective: '完成', tokenBudget: 10 } })
    expect(store.recordTurn('th1', 'run1', 10)?.status).toBe('budget_limited')
    expect(store.recordTurn('th1', 'run1', 1)?.status).toBe('budget_limited')
    close()
  })

  it('任务状态可单独更新', function () {
    store.start({ threadID: 'th1', runID: 'run1', spec })
    expect(store.setTaskStatus('th1', 'run1', 't1', 'completed')).toBe(true)
    expect(store.setTaskStatus('th1', 'run1', 'missing', 'completed')).toBe(false)
    expect(store.read('th1').tasks[0]?.status).toBe('completed')
    close()
  })

  it('决策幂等键：同一条只认第一次', function () {
    store.start({ threadID: 'th1', runID: 'run1', spec: { objective: '目标' } })
    expect(store.recordDecisionKey('d1', 'th1', 'run1')).toBe(true)
    expect(store.recordDecisionKey('d1', 'th1', 'run1')).toBe(false)
    close()
  })

  it('clear 清掉目标 / 任务 / 决策键', function () {
    store.start({ threadID: 'th1', runID: 'run1', spec })
    store.recordDecisionKey('d1', 'th1', 'run1')
    store.clear('th1')
    expect(store.read('th1')).toEqual({ goal: null, tasks: [] })
    // 幂等键也清掉：同一 decision_id 可以重新上报（新目标）
    expect(store.recordDecisionKey('d1', 'th1', 'run2')).toBe(true)
    close()
  })

  /**
   * 事务边界：`start` 是「upsert 目标 + 整份替换任务」两步写。
   * 没有事务时，第二步炸了会留下「目标在、任务没了」的半份状态 ——
   * 驱动循环据此判定「没有可执行任务」，表现为目标永远停在第一轮。
   */
  it('start 中途失败时整份回滚，不留半份目标', function () {
    const broken: GoalSpec = {
      objective: '半份状态不该留下',
      tasks: [
        { id: 't1', title: '正常', status: 'pending' },
        // title 违反 NOT NULL：第二条 INSERT 必然抛
        { id: 't2', title: null as unknown as string, status: 'pending' }
      ]
    }

    expect(function () {
      store.start({ threadID: 'th1', runID: 'run1', spec: broken })
    }).toThrow()

    // upsert 也必须一起回滚
    expect(store.read('th1')).toEqual({ goal: null, tasks: [] })
    close()
  })
})
