/**
 * 一轮失败的归因：唯一实现在 `@cogito/agent-protocol/failure`。
 *
 * 这里只保留 run 相关类型别名与日志摘录；结构化日志（`AGENTD_EVENT`）、计数器、
 * 回给前端的状态事件都读同一个词，不在本进程再抄一份正则。
 */
import { classifyUpstreamText, RUN_FAILURE_CODES } from '@cogito/agent-protocol/failure'
import type { RunFailureCode } from '@cogito/agent-protocol/failure'

type RunFailureKind = RunFailureCode

const RUN_FAILURE_KINDS = RUN_FAILURE_CODES

function classifyRunFailure(message: string | undefined | null): RunFailureKind {
  return classifyUpstreamText(message)
}

/**
 * 日志里的错误摘录：压成一行、限长。
 *
 * 结构化日志是给 `Select-String` / `jq` 用的，多行 message 会把一条事件拆成好几行，
 * 之后按 `AGENTD_EVENT` grep 时只能捞到前半截。
 */
const ERROR_EXCERPT_MAX_CHARS = 500

function toErrorExcerpt(message: string | undefined | null): string | undefined {
  const text = (message ?? '').replace(/\s+/g, ' ').trim()
  if (!text) return undefined
  return text.length > ERROR_EXCERPT_MAX_CHARS
    ? text.slice(0, ERROR_EXCERPT_MAX_CHARS) + '…'
    : text
}

export { RUN_FAILURE_KINDS, classifyRunFailure, toErrorExcerpt }
export type { RunFailureKind }
