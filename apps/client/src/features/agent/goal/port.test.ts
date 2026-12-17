/**
 * 目标面的传输契约：路径、方法、body 形状。
 *
 * 只验「发出去的请求长什么样」，不验 agentd 的行为（那一侧由 agentd 自己的测试守）。
 * 这里最容易悄悄坏掉的是 body 字段名与 `action` 取值 —— agentd 对未知 action 回 400，
 * 而 400 在 UI 上只表现为"点了没反应"。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const callAgentdJson = vi.hoisted(function () {
  return vi.fn()
})

vi.mock('@/features/agent/transport/agentd-rpc', function () {
  return { callAgentdJson }
})

const {
  clearAgentdGoal,
  readAgentdGoal,
  setAgentdGoalTask,
  startAgentdGoal,
  transitionAgentdGoal
} = await import('./port')

const SNAPSHOT = { goal: { runID: 'run-1', status: 'active' }, tasks: [] }

function lastCall(): { path: string; body: Record<string, unknown> } {
  const [path, init] = callAgentdJson.mock.calls[callAgentdJson.mock.calls.length - 1] as [
    string,
    { method: string; body: string }
  ]
  return { path, body: JSON.parse(init.body) as Record<string, unknown> }
}

beforeEach(function () {
  callAgentdJson.mockReset()
  callAgentdJson.mockResolvedValue(SNAPSHOT)
})

describe('port/goal：agentd 目标接口', function () {
  it('读快照走 GET，路径带 thread', async function () {
    await readAgentdGoal('th-1')
    expect(callAgentdJson).toHaveBeenCalledWith('/threads/th-1/goal')
  })

  it('start 生成 runID 并带上预算', async function () {
    await startAgentdGoal('th-1', { objective: '目标', turnBudget: 8 })
    // 先幂等登记线程：启动目标发生在「这一轮还没发出去」之前，未登记时 agentd 回 404
    expect(callAgentdJson.mock.calls[0]?.[0]).toBe('/threads')
    const call = lastCall()
    expect(call.path).toBe('/threads/th-1/goal')
    expect(call.body.action).toBe('start')
    expect(typeof call.body.runID).toBe('string')
    expect(call.body.runID).not.toHaveLength(0)
    expect(call.body.spec).toEqual({ objective: '目标', turnBudget: 8 })
  })

  it('start 不把未设置的预算写成 undefined', async function () {
    await startAgentdGoal('th-1', { objective: '目标', tokenBudget: undefined })
    const spec = lastCall().body.spec as Record<string, unknown>
    expect(Object.keys(spec)).toEqual(['objective'])
  })

  it('transition 只带 reason（没有就不写这个键）', async function () {
    await transitionAgentdGoal('th-1', 'paused', '用户插话')
    expect(lastCall().body).toEqual({ action: 'transition', status: 'paused', reason: '用户插话' })

    await transitionAgentdGoal('th-1', 'active')
    expect(lastCall().body).toEqual({ action: 'transition', status: 'active' })
  })

  it('task / clear 的 action 与字段', async function () {
    await setAgentdGoalTask('th-1', 't2', 'completed')
    expect(lastCall().body).toEqual({ action: 'task', taskID: 't2', status: 'completed' })

    await clearAgentdGoal('th-1')
    expect(lastCall().body).toEqual({ action: 'clear' })
  })

  it('agentd 的错误原样抛给调用方（不吞成"没有目标"）', async function () {
    callAgentdJson.mockRejectedValueOnce(new Error('agentd /threads/x/goal 返回 404'))
    await expect(readAgentdGoal('x')).rejects.toThrow('404')
  })
})
