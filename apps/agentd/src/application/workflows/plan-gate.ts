/**
 * 计划人工闸门工作流（LangGraph 外层 workflow）。
 *
 * 两轮之间的人工确认用 `interrupt()` + `Command(resume)`，不占 ACP await：
 * `start` 跑到审批节点即中断并落 checkpoint；`resume` 用决定恢复并落终态。
 */
import { Annotation, Command, END, MemorySaver, START, StateGraph, interrupt } from '@langchain/langgraph'
import type { BaseCheckpointSaver } from '@langchain/langgraph-checkpoint'

export type PlanGateDecision = 'approved' | 'rejected'

export interface PlanGateResumeInput {
  decision: PlanGateDecision
  feedback?: string
}

export interface PlanGateState {
  workflowID: string
  threadID: string
  plan: string
  summary: string
  decision: PlanGateDecision | null
  feedback: string | null
}

export interface PlanGateResult {
  status: 'awaiting-approval' | 'approved' | 'rejected'
  workflowID: string
  threadID: string
  plan: string
  summary?: string
  decision: PlanGateDecision | null
  feedback: string | null
}

const PlanGateAnnotation = Annotation.Root({
  workflowID: Annotation<string>(),
  threadID: Annotation<string>(),
  plan: Annotation<string>(),
  summary: Annotation<string>(),
  decision: Annotation<PlanGateDecision | null>({
    reducer: function (_left, right) {
      return right
    },
    default: function () {
      return null
    }
  }),
  feedback: Annotation<string | null>({
    reducer: function (_left, right) {
      return right
    },
    default: function () {
      return null
    }
  })
})

function workflowThreadID(workflowID: string): string {
  return `plan-gate:${workflowID}`
}

interface PlanGateWorkflowOptions {
  checkpointer?: BaseCheckpointSaver | null
}

class PlanGateWorkflow {
  private readonly graph

  constructor(options: PlanGateWorkflowOptions = {}) {
    const builder = new StateGraph(PlanGateAnnotation)
      .addNode('prepare', function (state) {
        return { summary: state.summary.trim() }
      })
      .addNode('awaitApproval', function (state) {
        const answer = interrupt({
          type: 'plan-approval',
          workflowID: state.workflowID,
          threadID: state.threadID,
          plan: state.plan,
          summary: state.summary
        }) as PlanGateResumeInput
        return {
          decision: answer.decision,
          feedback: answer.feedback?.trim() || null
        }
      })
      .addEdge(START, 'prepare')
      .addEdge('prepare', 'awaitApproval')
      .addEdge('awaitApproval', END)

    this.graph = builder.compile({
      checkpointer: options.checkpointer ?? new MemorySaver()
    })
  }

  async start(input: {
    workflowID: string
    threadID: string
    plan: string
    summary?: string
  }): Promise<PlanGateResult> {
    const initial: PlanGateState = {
      workflowID: input.workflowID,
      threadID: input.threadID,
      plan: input.plan,
      summary: input.summary ?? '',
      decision: null,
      feedback: null
    }
    const result = (await this.graph.invoke(initial, {
      configurable: { thread_id: workflowThreadID(input.workflowID) }
    })) as PlanGateState
    const interrupted = Array.isArray((result as unknown as { __interrupt__?: unknown[] }).__interrupt__)
    return {
      status: interrupted ? 'awaiting-approval' : result.decision ? result.decision : 'awaiting-approval',
      workflowID: result.workflowID,
      threadID: result.threadID,
      plan: result.plan,
      ...(result.summary ? { summary: result.summary } : {}),
      decision: result.decision,
      feedback: result.feedback
    }
  }

  async resume(workflowID: string, input: PlanGateResumeInput): Promise<PlanGateResult | null> {
    const config = { configurable: { thread_id: workflowThreadID(workflowID) } }
    const snapshot = (await this.graph.getState(config)) as
      | { values?: Partial<PlanGateState> }
      | undefined
    if (!snapshot?.values?.workflowID) return null
    const result = (await this.graph.invoke(new Command({ resume: input }), config)) as PlanGateState
    return {
      status: result.decision === 'approved' ? 'approved' : 'rejected',
      workflowID: result.workflowID,
      threadID: result.threadID,
      plan: result.plan,
      ...(result.summary ? { summary: result.summary } : {}),
      decision: result.decision,
      feedback: result.feedback
    }
  }
}

export { PlanGateWorkflow, workflowThreadID }
export type { PlanGateWorkflowOptions }
