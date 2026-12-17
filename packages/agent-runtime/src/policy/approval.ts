/**
 * 兼容导出：审批判定唯一实现在 `@cogito/agent-protocol/policy`。
 *
 * 保留 `@cogito/agent-runtime/policy` 子路径供既有消费者（extension / studio / client）
 * 不改源码继续使用；新代码请直接从 `@cogito/agent-protocol/policy` 导入。
 */
export { decideApproval, findGooseMode } from '@cogito/agent-protocol/policy'
export type {
  ApprovalDecisionInput,
  ApprovalOption,
  ApprovalOutcome
} from '@cogito/agent-protocol/policy'
