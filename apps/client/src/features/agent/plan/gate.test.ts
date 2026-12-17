import { beforeEach, describe, expect, it, vi } from 'vitest'

const callAgentdJson = vi.hoisted(function () {
  return vi.fn()
})

vi.mock('@/features/agent/transport/agentd-rpc', function () {
  return { callAgentdJson }
})

const { approvePlanExecution } = await import('./gate')

beforeEach(function () {
  callAgentdJson.mockReset()
})

describe('approvePlanExecution', function () {
  it('starts the plan gate then resumes it as approved', async function () {
    callAgentdJson.mockResolvedValueOnce({ status: 'awaiting-approval', workflowID: 'w1' })
    callAgentdJson.mockResolvedValueOnce({ status: 'approved', workflowID: 'w1' })
    const result = await approvePlanExecution({
      threadID: 't1',
      plan: '1. 改接口',
      summary: '实现'
    })
    expect(result.status).toBe('approved')
    expect(callAgentdJson).toHaveBeenNthCalledWith(1, '/workflows/plan-gate', {
      method: 'POST',
      body: JSON.stringify({ threadID: 't1', plan: '1. 改接口', summary: '实现' })
    })
    expect(callAgentdJson).toHaveBeenNthCalledWith(2, '/workflows/plan-gate/w1/resume', {
      method: 'POST',
      body: JSON.stringify({ decision: 'approved' })
    })
  })

  it('throws when the workflow does not end approved', async function () {
    callAgentdJson.mockResolvedValueOnce({ status: 'awaiting-approval', workflowID: 'w1' })
    callAgentdJson.mockResolvedValueOnce({ status: 'rejected', workflowID: 'w1' })
    await expect(approvePlanExecution({ threadID: 't1', plan: 'plan' })).rejects.toThrow('计划未获批准')
  })
})
