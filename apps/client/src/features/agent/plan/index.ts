/**
 * 计划子域的对外表面。
 *
 * 文件职责：`snapshot` 读消息里的 plan 部件、`draft` 解析计划正文、
 * `execute`/`execute-session` 构造执行提示词并跑状态机、`file` 读写工作区
 * `.cogito/plans/`、`schedule` 解析定时、`store` 是本地档案仓储。
 */
export { findLatestPlan } from './snapshot'
export {
  findLastAssistantText,
  findPanelDraft,
  findPlanDraft,
  findTurnMode,
  isPlanDocument,
  parsePlanText
} from './draft'
export {
  BODY_END,
  BODY_START,
  buildPlanExecutePrompt,
  buildStepPrompt,
  EXECUTE_RULES,
  isPlanExecuteIntent,
  STEP_RULES
} from './execute'
export {
  advancePlanExecution,
  beginPlanExecution,
  clearPlanExecutions,
  finishPlanExecution,
  isPlanExecutionActive,
  setPlanStatusWriter
} from './execute-session'
export {
  buildPlanMarkdown,
  listPlanFiles,
  parsePlanFile,
  PLAN_DIR,
  readPlanFile,
  savePlanToWorkspace
} from './file'
export { joinWorkspaceFile } from './path'
export { findOverlaps, parseSchedulePlan, toWrites } from './schedule'
export {
  bindGoalRecovery,
  bumpRevision,
  digestPlan,
  flush,
  hydrate,
  isPlanStale,
  listGoals,
  readGoal,
  readPlan,
  removeGoal,
  removePlan,
  resetPlanStore,
  saveGoal,
  savePlan,
  setPlanStatus,
  subscribePlanStore,
  useGoalRecord,
  usePlanRecord
} from './store'
export { useAsidePlanRun } from './use-aside-plan-run'
export type { GoalRecord, GoalStatus, PlanRecord, PlanSource, PlanStatus } from './store'
export type { SaveGoalInput, SavePlanInput } from './store'
export type { PlanDraft } from './draft'
export type { PlanFileContent, PlanFileEntry, PlanFileInput } from './file'
export type { ScheduleRow } from './schedule'
