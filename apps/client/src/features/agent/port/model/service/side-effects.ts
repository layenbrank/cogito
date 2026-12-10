/**
 * 一轮正常收尾后的副作用：指令草稿、日程预览、计划切到执行、目标交接。
 * `ModelPortOverrides.onFinish` 仍然可以整段换掉场景收尾。
 */
import { captureDirectiveDraft } from '@/features/agent/directive-draft'
import { handoffChatGoal, startChatGoal } from '@/features/agent/goal/handoff'
import { commitThreadMode } from '@/features/agent/mode'
import { parseSchedulePlan } from '@/features/agent/schedule-plan'
import type { ScenarioKey } from '@/features/agent/model/scenarios'
import { useScheduleDraftStore } from '@/stores/schedule-draft'
import { reportCaught } from '@/utils/exception-report'

interface ScenarioHost {
  threadID: string
  workspaceID: string | null
}

const SCENARIO_FINISH: Partial<
  Record<ScenarioKey, (capturedText: string, host: ScenarioHost) => void>
> = {
  /** 指令：把正文里的 JSON 抽成草稿（不落 corex.db） */
  directive(capturedText, host) {
    void captureDirectiveDraft(capturedText, {
      threadID: host.threadID,
      workspaceID: host.workspaceID
    }).catch(function (error) {
      reportCaught('agent.port.captureDirectiveDraft', error, 'warning')
    })
  },
  /** 日程：把 {"events":[...]} 变成预览行（写入要用户点确认） */
  plan(capturedText) {
    const rows = parseSchedulePlan(capturedText)
    if (rows.length > 0) useScheduleDraftStore.getState().writeRows(rows)
  }
}

function finishScenarioRun(scenario: ScenarioKey, capturedText: string, host: ScenarioHost): void {
  SCENARIO_FINISH[scenario]?.(capturedText, host)
}

/** 人还停在计划档、但这句话是要动手：先离开只读再组提示词。 */
async function commitPlanExecute(threadID: string): Promise<void> {
  try {
    await commitThreadMode(threadID, 'agent')
  } catch (error) {
    console.warn('[agent/port] 计划模式切到执行失败:', error)
  }
}

function openRunGoal(threadID: string, text: string, budget: number): void {
  startChatGoal(threadID, { summary: text.slice(0, 120), detail: text }, budget, text)
}

function handoffRunGoal(threadID: string, objective: string, budget: number): void {
  handoffChatGoal(threadID, objective, budget)
}

export { commitPlanExecute, finishScenarioRun, handoffRunGoal, openRunGoal }
export type { ScenarioHost }
