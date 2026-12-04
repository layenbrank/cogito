/**
 * 一次工具调用在**任务授权档**下该不该放行。
 *
 * 为什么需要单独一层：`readonly` / `auto` 以前只影响「审批弹窗怎么应答」，
 * 于是 `auto` 档等于「什么都批」，`shell` 可以写到任意路径 —— 无人值守时没人看得见。
 * 这里把「能做什么」提前到调用那一刻判定，按**工具声明的效果**分类而不是猜名字。
 *
 * 边界诚实说明：
 * - 路径类参数能判定是否越出任务目录；
 * - **命令串不能**：`echo x > C:\...` 无法静态解析。所以 `shell` 默认不给，
 *   任务显式开 `allowShell` 才放行，此时只保证 cwd 钉在任务目录。
 */
import { classifyToolEffect, isCommandTool, isOpaqueShellTool } from '@cogito/agent-protocol/policy'

import type { AutomationApproval } from '@/features/automation/run-plan'
import { findOutsidePaths } from '@/features/automation/workspace-guard'

/** 拒绝原因：`outside` 计入「越界」，其余计入「无人审批被拒」 */
type CapabilityBlock = 'readonly' | 'shell' | 'outside'

interface CapabilityInput {
  approval: AutomationApproval
  /** 任务是否显式允许 shell（`auto` 档下才可能为 true） */
  allowShell: boolean
  /** 任务目录边界；null = 没有可用目录，不做路径拦截 */
  root: string | null
  toolName: string
  input: unknown
  locations?: readonly { path?: string | null }[] | null
}

type CapabilityDecision =
  | { allow: true }
  | { allow: false; block: CapabilityBlock; reason: string }

interface ToolLocations {
  path?: string | null
}

function allow(): CapabilityDecision {
  return { allow: true }
}

function deny(block: CapabilityBlock, reason: string): CapabilityDecision {
  return { allow: false, block, reason }
}

function decideToolCall(input: CapabilityInput): CapabilityDecision {
  const effect = classifyToolEffect(input.toolName)
  // 命令类有两套：本地命令工具（`cogito_terminal_run`）与 goose 内置黑盒 shell。
  // 只认前者会漏掉 `shell` / `bash` —— 而那正是最能绕过目录守卫的那些。
  const command = isCommandTool(input.toolName) || isOpaqueShellTool(input.toolName)

  // 只读档：写工具与命令一律不给。写工具本该在 `tools/list` 里就看不见（会话只读档），
  // 这里是第二道 —— 工具面配置出问题时仍然不会落盘。
  if (input.approval !== 'auto' && (effect === 'write' || command)) {
    return deny('readonly', `只读任务不允许调用 ${input.toolName}`)
  }

  // 命令能绕过路径守卫：没显式开 `allowShell` 就不给
  if (command && !input.allowShell) {
    return deny('shell', `任务未允许执行命令（${input.toolName}）`)
  }

  if (effect === 'write' || command || effect === 'read') {
    const outside = findOutsidePaths(input.root, input.input, input.locations)
    if (outside.length > 0) {
      return deny(
        'outside',
        `越出任务目录（${outside[0]}），一次调用里还有 ${outside.length - 1} 个越界路径`
      )
    }
  }

  return allow()
}

export { decideToolCall }
export type { CapabilityBlock, CapabilityDecision, CapabilityInput, ToolLocations }
