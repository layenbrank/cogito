/**
 * 目标镜像的读模型：只验「同引用不重渲染」与「clear ≠ 未同步」这两条，
 * 其余（状态映射、审批联动）属于替换阶段的行为，等接上消费者再验。
 */
import { beforeEach, describe, expect, it } from 'vitest'

import {
  applyGoalProjection,
  forgetGoalProjection,
  readGoalProjection,
  resetGoalProjection,
  subscribeGoalProjection
} from './projection'

const GOAL = {
  threadID: 'th-1',
  runID: 'run-1',
  objective: '目标',
  status: 'active' as const,
  turnBudget: 6,
  tokenBudget: null,
  turnsUsed: 0,
  tokensUsed: 0,
  terminationReason: null,
  createdAt: 1,
  updatedAt: 1
}

const TASKS = [
  { id: 't1', title: '读现状', status: 'pending' as const }
]

beforeEach(function () {
  resetGoalProjection()
})

describe('agent/goal/projection：目标镜像', function () {
  it('没同步过返回 null（与「没有目标」区分）', function () {
    expect(readGoalProjection('th-1')).toBeNull()
    expect(readGoalProjection(null)).toBeNull()
  })

  it('apply 之后能同步读到，tasks 缺省为空数组', function () {
    applyGoalProjection('th-1', { goal: GOAL, tasks: TASKS })
    const projection = readGoalProjection('th-1')
    expect(projection?.goal?.status).toBe('active')
    expect(projection?.tasks).toHaveLength(1)

    applyGoalProjection('th-2', { goal: null, tasks: [] })
    expect(readGoalProjection('th-2')).toEqual({ goal: null, tasks: [] })
  })

  it('相同的快照引用不触发订阅（避免 useSyncExternalStore 死循环）', function () {
    const tasks = TASKS
    applyGoalProjection('th-1', { goal: GOAL, tasks })
    let calls = 0
    const unsubscribe = subscribeGoalProjection(function () {
      calls += 1
    })
    applyGoalProjection('th-1', { goal: GOAL, tasks })
    expect(calls).toBe(0)

    applyGoalProjection('th-1', { goal: { ...GOAL, status: 'complete' }, tasks })
    expect(calls).toBe(1)
    unsubscribe()
  })

  it('clear 是一条快照（goal:null），不是「忘掉」', function () {
    applyGoalProjection('th-1', { goal: GOAL, tasks: TASKS })
    applyGoalProjection('th-1', { goal: null, tasks: [] })
    expect(readGoalProjection('th-1')).toEqual({ goal: null, tasks: [] })

    forgetGoalProjection('th-1')
    expect(readGoalProjection('th-1')).toBeNull()
  })

  it('线程 id 首尾空白归一', function () {
    applyGoalProjection(' th-1 ', { goal: GOAL, tasks: TASKS })
    expect(readGoalProjection('th-1')?.goal?.runID).toBe('run-1')
  })
})
