import { describe, expect, it } from 'vitest'

import type { GoalSpec } from '@cogito/agent-protocol/goal'

import { openDb } from '@/infrastructure/db'
import { GoalStore } from '@/infrastructure/db/goal-store'
import { GoalLoop } from '@/goal/runner'

const THREAD = 'th-goal'
const RUN = 'run-goal'
const PLAN = [
  '```json',
  '{"tasks":[{"id":"t1","title":"读现状"},{"id":"t2","title":"写实现","dependsOn":["t1"]}]}',
  '```'
].join('\n')

interface TurnOutcome {
  reply?: string
  error?: string
}

interface Harness {
  goals: GoalStore
  actions: string[]
  prompts: string[]
  turns: number
  run: () => Promise<void>
  close: () => void
}

/**
 * 用**真的** GoalStore（`:memory:` SQLite）而不是假对象：
 * 状态机、预算、任务表都在 SQL 里，用 stub 替身就把要验的行为验没了。
 */
function startHarness(
  spec: GoalSpec,
  handler: (prompt: string, goals: GoalStore) => TurnOutcome
): Harness {
  const db = openDb(':memory:')
  const goals = new GoalStore(db)
  goals.start({ threadID: THREAD, runID: RUN, spec })
  let pendingReply = ''
  let turns = 0
  const prompts: string[] = []
  const actions: string[] = []
  const loop = new GoalLoop({
    goals,
    turn: function (input) {
      turns += 1
      prompts.push(input.prompt)
      const outcome = handler(input.prompt, goals)
      if (outcome.error) return Promise.resolve({ status: 'error', message: outcome.error })
      pendingReply = outcome.reply ?? ''
      return Promise.resolve({ status: 'success' })
    },
    readReply: function () {
      return Promise.resolve(pendingReply)
    },
    emit: function (_threadID, action) {
      actions.push(action)
    }
  })
  return {
    goals,
    actions,
    prompts,
    get turns() {
      return turns
    },
    run: async function (): Promise<void> {
      loop.start(THREAD, RUN)
      await loop.idle()
    },
    close: function () {
      db.close()
    }
  }
}

describe('agentd/goal/runner：驱动循环', function () {
  it('规划 → 逐条执行 → 收尾审计 → 模型给出完成', async function () {
    const harness = startHarness({ objective: '把目标搬进 agentd', turnBudget: 20 }, function (
      prompt,
      goals
    ) {
      if (prompt.includes('先规划')) return { reply: PLAN }
      if (prompt.includes('收尾审计')) {
        // 模拟模型调用 `cogito_goal_update({status:'complete'})`
        goals.transition(THREAD, RUN, 'complete', '模型上报完成')
        return { reply: '已完成，证据：单测 15 passed' }
      }
      return { reply: '改好了' }
    })

    await harness.run()

    const snapshot = harness.goals.read(THREAD)
    expect(snapshot.goal?.status).toBe('complete')
    expect(snapshot.tasks.map(function (task) {
      return task.status
    })).toEqual(['completed', 'completed'])
    // 规划 1 轮 + 任务 2 轮 + 审计 1 轮
    expect(harness.turns).toBe(4)
    harness.close()
  })

  it('模型在任务轮里直接上报完成：不再跑后面的任务，也不再审计', async function () {
    const harness = startHarness({ objective: '一步到位', turnBudget: 20 }, function (prompt, goals) {
      if (prompt.includes('先规划')) return { reply: PLAN }
      goals.transition(THREAD, RUN, 'complete', '做完了')
      return { reply: '搞定' }
    })

    await harness.run()

    const snapshot = harness.goals.read(THREAD)
    expect(snapshot.goal?.status).toBe('complete')
    expect(snapshot.tasks[0]?.status).toBe('completed')
    expect(snapshot.tasks[1]?.status).toBe('pending')
    expect(harness.turns).toBe(2)
    harness.close()
  })

  it('用户插话打断一轮 → paused / preempted，不判阻塞', async function () {
    const harness = startHarness({ objective: '被打断的目标', turnBudget: 20 }, function (prompt) {
      if (prompt.includes('先规划')) return { reply: PLAN }
      return { error: 'run aborted' }
    })

    await harness.run()

    const goal = harness.goals.read(THREAD).goal
    expect(goal?.status).toBe('paused')
    expect(goal?.terminationReason).toBe('preempted')
    harness.close()
  })

  it('轮次失败（非取消）→ blocked，原因进 termination_reason', async function () {
    const harness = startHarness({ objective: '会失败的目标', turnBudget: 20 }, function (prompt) {
      if (prompt.includes('先规划')) return { reply: PLAN }
      return { error: 'ACP session/prompt 超时（120s）' }
    })

    await harness.run()

    const goal = harness.goals.read(THREAD).goal
    expect(goal?.status).toBe('blocked')
    expect(goal?.terminationReason).toContain('超时')
    harness.close()
  })

  it('依赖死锁 → 相关任务 blocked + 目标 blocked', async function () {
    const plan = '```json\n{"tasks":[{"id":"t1","title":"A","dependsOn":["ghost"]}]}\n```'
    const harness = startHarness({ objective: '死锁目标', turnBudget: 20 }, function (prompt) {
      return { reply: prompt.includes('先规划') ? plan : '不该跑到这里' }
    })

    await harness.run()

    const snapshot = harness.goals.read(THREAD)
    expect(snapshot.goal?.status).toBe('blocked')
    expect(snapshot.goal?.terminationReason).toBe('dependency_deadlock')
    expect(snapshot.tasks[0]?.status).toBe('blocked')
    // 规划后立刻发现死锁：没有执行轮
    expect(harness.turns).toBe(1)
    harness.close()
  })

  it('审计轮没有完成信号 → paused / audit_no_signal', async function () {
    const harness = startHarness({ objective: '模型不吭声', turnBudget: 20 }, function (prompt) {
      if (prompt.includes('先规划')) return { reply: PLAN }
      return { reply: '看起来还行' }
    })

    await harness.run()

    const goal = harness.goals.read(THREAD).goal
    expect(goal?.status).toBe('paused')
    expect(goal?.terminationReason).toBe('audit_no_signal')
    harness.close()
  })

  it('轮次预算用尽 → budget_limited / turn_exhausted', async function () {
    const harness = startHarness({ objective: '预算紧', turnBudget: 2 }, function (prompt) {
      if (prompt.includes('先规划')) return { reply: PLAN }
      return { reply: '做了一点' }
    })

    await harness.run()

    const goal = harness.goals.read(THREAD).goal
    expect(goal?.status).toBe('budget_limited')
    expect(goal?.terminationReason).toBe('turn_exhausted')
    expect(goal?.turnsUsed).toBe(2)
    harness.close()
  })

  it('规划解析失败不判死：整件事当一条任务继续推', async function () {
    const harness = startHarness({ objective: '模型没按格式给清单', turnBudget: 20 }, function (
      prompt,
      goals
    ) {
      if (prompt.includes('先规划')) return { reply: '我觉得应该先读代码。' }
      goals.transition(THREAD, RUN, 'complete', '做完了')
      return { reply: '好了' }
    })

    await harness.run()

    const snapshot = harness.goals.read(THREAD)
    expect(snapshot.goal?.status).toBe('complete')
    expect(snapshot.tasks).toHaveLength(1)
    expect(snapshot.tasks[0]?.status).toBe('completed')
    harness.close()
  })

  it('目标被 clear / 新目标取代后立刻收手', async function () {
    const harness = startHarness({ objective: '会被清掉', turnBudget: 20 }, function (prompt, goals) {
      if (prompt.includes('先规划')) {
        goals.clear(THREAD)
        return { reply: PLAN }
      }
      return { reply: '不该跑到这里' }
    })

    await harness.run()

    expect(harness.goals.read(THREAD).goal).toBeNull()
    expect(harness.turns).toBe(1)
    harness.close()
  })
})
