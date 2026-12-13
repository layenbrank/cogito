/**
 * 工具失败来源：同一句「失败了」背后可能是四件完全不同的事。
 *
 * 为什么必须分开：模型/网关错误与工具自身错误的修法**正好相反** —— 前者去查
 * provider、配额、上下文长度，后者去查工具实现、参数、权限。混成一句「工具失败」，
 * 人只能靠猜，最后经常改错了那一层。
 *
 * 归因词表与文案的唯一实现在 `@cogito/agent-protocol/failure`：agentd 日志、
 * 共享层状态事件与这里必须读同一份，否则同一个故障会出现三种说法。
 */
import { classifyUpstreamText, FAILURE_COPY } from '@cogito/agent-protocol/failure'
import type { FailureCopy, RunFailureCode } from '@cogito/agent-protocol/failure'

type ToolFailureSource = RunFailureCode
type ToolFailureCopy = FailureCopy

function classifyToolFailure(output: string): ToolFailureSource {
  return classifyUpstreamText(output)
}

function describeToolFailure(source: ToolFailureSource): ToolFailureCopy {
  return FAILURE_COPY[source]
}

interface ToolFailureReportInput {
  toolName: string
  toolCallId: string
  output: string
  args?: unknown
}

/**
 * 「复制诊断」的载荷：工具名 + 调用 id + 归类 + 原始输出 + 参数 + 时间。
 *
 * 不用 `String(error)` 那种一行摘要：排查时要能原样贴回工具参数重跑，
 * 也要能把 `toolCallId` 拿去日志里 `Select-String` 对上这一条。
 */
function buildToolFailureReport(input: ToolFailureReportInput): string {
  return JSON.stringify(
    {
      at: new Date().toISOString(),
      toolName: input.toolName,
      toolCallId: input.toolCallId,
      source: classifyToolFailure(input.output),
      output: input.output,
      args: input.args ?? null
    },
    null,
    2
  )
}

export { buildToolFailureReport, classifyToolFailure, describeToolFailure }
export type { ToolFailureCopy, ToolFailureReportInput, ToolFailureSource }
