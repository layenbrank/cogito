/**
 * 计划实施的人工闸门：用户点「开始执行计划」即批准，经 agentd 的
 * LangGraph `PlanGateWorkflow` 落一次 `interrupt` → `resume(approved)` checkpoint。
 */
import { callAgentdJson } from '@/features/agent/transport/agentd-rpc'

interface PlanGateResult {
  status: 'awaiting-approval' | 'approved' | 'rejected'
  workflowID: string
  threadID: string
  plan: string
  decision: 'approved' | 'rejected' | null
}

async function approvePlanExecution(input: {
  threadID: string
  plan: string
  summary?: string
}): Promise<PlanGateResult> {
  const started = await callAgentdJson<PlanGateResult>('/workflows/plan-gate', {
    method: 'POST',
    body: JSON.stringify({
      threadID: input.threadID,
      plan: input.plan,
      ...(input.summary ? { summary: input.summary } : {})
    })
  })
  if (!started.workflowID) throw new Error('计划闸门未返回 workflowID')
  const approved = await callAgentdJson<PlanGateResult>(
    `/workflows/plan-gate/${encodeURIComponent(started.workflowID)}/resume`,
    {
      method: 'POST',
      body: JSON.stringify({ decision: 'approved' })
    }
  )
  if (approved.status !== 'approved') {
    throw new Error(`计划未获批准：${approved.status}`)
  }
  return approved
}

export { approvePlanExecution }
export type { PlanGateResult }
