/**
 * 审批子域的对外表面：档位读写、有效档换算、判定入口、子任务审批队列。
 *
 * 策略判定本身在 `@cogito/agent-protocol/policy`（前端与 agentd 共用），这里只做转发，
 * 保持既有 import 路径可用。
 */
export { APPROVAL_META, APPROVAL_MODE, APPROVAL_POLICIES } from './constant'
export { isApprovalMode } from './schema'
export { decideApproval, decideApprovalForThread } from './service/decision'
export { findEffectiveApprovalMode, findRunGooseMode, isReadOnlySession, isReadOnlyTurn } from './service/effective'
export {
  applyTransientApproval,
  clearApprovalModeFor,
  findApprovalPolicy,
  readApprovalMode,
  readApprovalModeFor,
  releaseTransientApproval,
  subscribeApproval,
  writeApprovalMode,
  writeApprovalModeFor
} from './service/mode'
export {
  clearSubagentApprovals,
  listSubagentApprovals,
  resetSubagentApprovalsForTests,
  settleSubagentApproval,
  subscribeSubagentApprovals,
  waitForSubagentApproval
} from './service/subagent'
// 审批 / 风险规则的**唯一实现**在 @cogito/agent-protocol/policy（前端与 agentd 共用）。
export {
  classifyToolEffect,
  EXACT_FILE_WRITE_NAMES,
  findGooseMode,
  findHardDenyLevel,
  findHardDenyReplacement,
  isLegacyFileWriter,
  isLocalTool,
  isOpaqueShellTool,
  isPolicyDeniedText,
  isWriteTool,
  listHardDenyToolNames,
  POLICY_DENIED_PREFIX,
  stripServerPrefix
} from '@cogito/agent-protocol/policy'
export type { GooseMode, ToolEffect } from '@cogito/agent-protocol/policy'
export type { ApprovalDecisionInput, ApprovalOption, ApprovalOutcome } from '@cogito/agent-runtime/policy'
export type { ApprovalMode } from '@/features/persist'
export type { ApprovalPolicyMeta } from './constant'
export type { SubagentApproval } from './schema'
