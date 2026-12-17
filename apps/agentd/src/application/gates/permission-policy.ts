/**
 * 审批求值的宿主侧入口：把 goose 的反向 `session/request_permission` 变成
 * 「放行 / 拒绝 / 推给 UI」三选一。
 *
 * 判定本身仍在 `@cogito/agent-protocol/policy` 的 `decideApproval`（全仓唯一实现）；
 * 这里只负责从本轮上下文里取工具名与声明 effect（工具目录），并把 ACP 选项映射过去。
 *
 * 没有上下文（旧客户端 / extension 不发 `policy`）时返回 `null` —— 调用方按旧语义开
 * 票据推给客户端，由客户端自己的策略判定，保持向后兼容。
 */

import { decideApproval, decideToolCall, stripServerPrefix } from '@cogito/agent-protocol/policy'
import type {
  ApprovalOutcome,
  ApprovalPolicyContext,
  ToolLocations
} from '@cogito/agent-protocol/policy'

interface PermissionOptionLike {
  optionId: string
  kind: string
}

function readPermissionToolName(toolCall: unknown): string {
  if (typeof toolCall !== 'object' || toolCall === null) return ''
  const record = toolCall as { name?: unknown; title?: unknown }
  const name = typeof record.name === 'string' ? record.name.trim() : ''
  if (name) return name
  return typeof record.title === 'string' ? record.title.trim() : ''
}

/**
 * `undefined` = 工具目录未加载（回退名字启发式）；
 * `null` = 目录已加载但无此工具（未知）；`boolean` = 目录声明的 effect。
 */
function readDeclaredReadOnly(
  policy: ApprovalPolicyContext,
  toolName: string
): boolean | null | undefined {
  if (!policy.toolEffects) return undefined
  const hit = policy.toolEffects[stripServerPrefix(toolName)]
  return hit === undefined ? null : hit
}

interface HostPermissionInput {
  policy: ApprovalPolicyContext | null
  toolCall: unknown
  options: readonly PermissionOptionLike[]
}

function readToolInput(toolCall: unknown): unknown {
  if (typeof toolCall !== 'object' || toolCall === null) return null
  const record = toolCall as { rawInput?: unknown }
  return record.rawInput ?? null
}

function readToolLocations(toolCall: unknown): readonly ToolLocations[] | null {
  if (typeof toolCall !== 'object' || toolCall === null) return null
  const record = toolCall as { locations?: unknown }
  return Array.isArray(record.locations) ? (record.locations as ToolLocations[]) : null
}

function decideHostPermission(input: HostPermissionInput): ApprovalOutcome | null {
  if (!input.policy) return null
  const toolName = readPermissionToolName(input.toolCall)
  if (!toolName) return null
  if (input.policy.automation) {
    const constraint = input.policy.automation
    const decision = decideToolCall({
      approval: input.policy.approvalMode === 'auto' ? 'auto' : 'readonly',
      allowShell: constraint.allowShell === true,
      root: constraint.workdir ?? null,
      toolName,
      input: readToolInput(input.toolCall),
      locations: readToolLocations(input.toolCall)
    })
    if (!decision.allow) {
      const reject = input.options.find(function (option) {
        return option.kind === 'reject_once'
      })
      return reject
        ? { kind: 'deny', optionId: reject.optionId }
        : { kind: 'cancel', reason: decision.reason }
    }
  }
  return decideApproval({
    toolName,
    approvalMode: input.policy.approvalMode,
    planning: input.policy.planning,
    readOnlySession: input.policy.readOnlySession,
    readOnly: readDeclaredReadOnly(input.policy, toolName),
    goalActive: input.policy.goalActive,
    options: input.options.map(function (option) {
      return { optionId: option.optionId, kind: option.kind }
    })
  })
}

export { decideHostPermission, readPermissionToolName }
