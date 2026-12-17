/**
 * 外层工作流路由：两轮之间的人工闸门（LangGraph `interrupt()` / `Command(resume)`）。
 */
import { randomUUID } from 'node:crypto'

import type { Express, Request, Response } from 'express'

import type { PlanGateWorkflow } from '@/application/workflows/plan-gate'
import { sendError } from '@/http/errors'

interface WorkflowRouteDeps {
  workflow: PlanGateWorkflow
  hasThread?: (threadID: string) => boolean
}

function readString(body: unknown, key: string): string | null {
  if (typeof body !== 'object' || body === null) return null
  const value = (body as Record<string, unknown>)[key]
  return typeof value === 'string' ? value : null
}

function mountWorkflowRoutes(app: Express, deps: WorkflowRouteDeps): void {
  app.post('/workflows/plan-gate', async function (req: Request, res: Response) {
    const threadID = (readString(req.body, 'threadID') ?? '').trim()
    const plan = (readString(req.body, 'plan') ?? '').trim()
    if (!threadID || !plan) {
      sendError(res, 'input_invalid', 'threadID 与 plan 必填')
      return
    }
    if (deps.hasThread && !deps.hasThread(threadID)) {
      sendError(res, 'thread_not_found', '这个会话没在这里登记')
      return
    }
    const summary = readString(req.body, 'summary') ?? undefined
    const result = await deps.workflow.start({
      workflowID: randomUUID(),
      threadID,
      plan,
      summary
    })
    res.status(201).json(result)
  })

  app.post('/workflows/plan-gate/:workflowID/resume', async function (req: Request, res: Response) {
    const workflowID = String(req.params.workflowID ?? '').trim()
    const decision = readString(req.body, 'decision')
    if (!workflowID || (decision !== 'approved' && decision !== 'rejected')) {
      sendError(res, 'input_invalid', 'decision 必须是 approved 或 rejected')
      return
    }
    const feedback = readString(req.body, 'feedback') ?? undefined
    const result = await deps.workflow.resume(workflowID, { decision, feedback })
    if (!result) {
      sendError(res, 'workflow_not_found', `没有挂起的工作流：${workflowID}`)
      return
    }
    res.json(result)
  })
}

export { mountWorkflowRoutes }
export type { WorkflowRouteDeps }
