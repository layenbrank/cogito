/**
 * 子任务交接（`cogito_agent_spawn`）的纯映射。
 *
 * 从已删除的工具卡里搬出来的：卡片不再自绘「from → to」，活动流只用这份模型决定
 * 行摘要与详情，回合小结（`agent-run-summary`）也读它。
 *
 * 字段来源（Rust `tools/agents.rs`）：
 * - 入参 `{ prompt, title?, cwd? }`；
 * - 结果 `{ jobID, title, status, promptPreview? }`（`wait` / `result` 也回同一形状）。
 */
interface SubagentHandoffModel {
  from: string
  to: string
  reason: string
  carried: string[]
  settled: boolean
  prompt: string
  /** 子会话标题（完整 prompt 单独给） */
  title: string
}

const REASON_LIMIT = 140
const TITLE_LIMIT = 32

function firstRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

function readText(source: Record<string, unknown> | null, keys: readonly string[]): string {
  if (!source) return ''
  for (const key of keys) {
    const raw = source[key]
    if (typeof raw === 'string' && raw.trim()) return raw.trim()
  }
  return ''
}

function shorten(text: string, limit: number): string {
  const single = text.replace(/\s+/g, ' ').trim()
  if (single.length <= limit) return single
  return `${single.slice(0, limit - 1)}…`
}

function firstLine(text: string): string {
  const line = text.split('\n').find(function (item) {
    return item.trim().length > 0
  })
  return line?.trim() ?? text.trim()
}

/**
 * 工具调用 → 交接模型。
 *
 * `settled` 由调用方判断（活动流看 `status.type`）；没有 prompt 也没有标题时返回 `null`，
 * 调用方据此退回通用详情，而不是渲染一张空交接卡。
 */
function toAgentHandoff(
  args: unknown,
  result: unknown,
  options: { settled: boolean; from?: string }
): SubagentHandoffModel | null {
  const argsRecord = firstRecord(args)
  const resultRecord = firstRecord(result)
  const prompt = readText(argsRecord, ['prompt', 'instructions', 'task'])
  const title =
    readText(argsRecord, ['title']) ||
    readText(resultRecord, ['title']) ||
    shorten(firstLine(prompt), TITLE_LIMIT) ||
    '子任务'
  if (!prompt && !readText(resultRecord, ['title'])) return null

  const cwd = readText(argsRecord, ['cwd', 'workdir', 'cwdPath'])
  const jobID = readText(resultRecord, ['jobID', 'jobId', 'job_id'])
  const carried: string[] = []
  if (cwd) carried.push(`工作目录 ${cwd}`)
  if (jobID) carried.push(`任务 ${jobID}`)

  return {
    from: options.from?.trim() || '主 agent',
    to: shorten(title, TITLE_LIMIT),
    reason: shorten(firstLine(prompt) || title, REASON_LIMIT),
    carried,
    settled: options.settled,
    prompt,
    title: shorten(title, TITLE_LIMIT)
  }
}

export { toAgentHandoff }
export type { SubagentHandoffModel }
