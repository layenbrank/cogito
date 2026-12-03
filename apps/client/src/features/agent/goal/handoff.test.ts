/**
 * 目标交接的顺序契约。
 *
 * 这里只钉一件事：**开目标不发 POST**、**交接才发**。
 * 曾经把两者合并，结果 agentd 的规划轮与前台首轮抢同一个 goose 会话（撞 -32602，
 * 还会把会话重开成另一条）。这条断言就是那个坑的护栏。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const goalRun = vi.hoisted(function () {
  return {
    startGoalRun: vi.fn(function () {
      return true
    }),
    resumeGoalRun: vi.fn(),
    stopGoalRun: vi.fn()
  }
})
const agentd = vi.hoisted(function () {
  return { startAgentdGoal: vi.fn(), transitionAgentdGoal: vi.fn() }
})

vi.mock('@/features/agent/goal-run', function () {
  return goalRun
})
vi.mock('@/features/agent/port/goal', function () {
  return agentd
})

const { handoffChatGoal, resumeChatGoal, startChatGoal, stopChatGoal } = await import('./handoff')

const RUN = {
  threadID: 'th-1',
  objective: '把目标搬进 agentd',
  budget: 6,
  used: 0,
  progress: null,
  status: 'running' as const
}

beforeEach(function () {
  goalRun.startGoalRun.mockClear()
  goalRun.stopGoalRun.mockClear()
  goalRun.resumeGoalRun.mockReset()
  agentd.startAgentdGoal.mockReset()
  agentd.transitionAgentdGoal.mockReset()
  agentd.startAgentdGoal.mockResolvedValue({ goal: null, tasks: [] })
  agentd.transitionAgentdGoal.mockResolvedValue({ goal: null, tasks: [] })
})

describe('agent/goal/handoff', function () {
  it('开目标只落本地档案，不发 POST（否则与前台首轮双驱）', function () {
    const switched = startChatGoal('th-1', '目标', 6, '目标')
    expect(switched).toBe(true)
    expect(goalRun.startGoalRun).toHaveBeenCalledWith('th-1', '目标', 6, '目标')
    expect(agentd.startAgentdGoal).not.toHaveBeenCalled()
  })

  it('交接才把 objective 与预算交给 agentd', function () {
    handoffChatGoal(' th-1 ', '目标', 8)
    expect(agentd.startAgentdGoal).toHaveBeenCalledWith('th-1', {
      objective: '目标',
      turnBudget: 8
    })
  })

  it('空 objective / 空会话不交接', function () {
    handoffChatGoal('th-1', '   ', 6)
    handoffChatGoal('', '目标', 6)
    expect(agentd.startAgentdGoal).not.toHaveBeenCalled()
  })

  it('恢复：先本地重置，再让 agentd 改回 active', function () {
    goalRun.resumeGoalRun.mockReturnValue(RUN)
    expect(resumeChatGoal('th-1')).toBe(true)
    expect(agentd.transitionAgentdGoal).toHaveBeenCalledWith('th-1', 'active')
  })

  it('agentd 侧没有这个目标时，恢复会退化成重新接管（否则本地 running 却没人驱动）', async function () {
    goalRun.resumeGoalRun.mockReturnValue(RUN)
    agentd.transitionAgentdGoal.mockRejectedValueOnce(new Error('409'))
    resumeChatGoal('th-1')
    // 等 .catch 里的兜底跑完
    await Promise.resolve()
    await Promise.resolve()
    expect(agentd.startAgentdGoal).toHaveBeenCalledWith('th-1', {
      objective: RUN.objective,
      turnBudget: RUN.budget
    })
  })

  it('本地没有可恢复的目标时不碰 agentd', function () {
    goalRun.resumeGoalRun.mockReturnValue(null)
    expect(resumeChatGoal('th-1')).toBe(false)
    expect(agentd.transitionAgentdGoal).not.toHaveBeenCalled()
  })

  it('停止：本地落终态 + agentd 暂停', function () {
    stopChatGoal('th-1')
    expect(goalRun.stopGoalRun).toHaveBeenCalledWith('th-1')
    expect(agentd.transitionAgentdGoal).toHaveBeenCalledWith('th-1', 'paused', 'user_stop')
  })
})
