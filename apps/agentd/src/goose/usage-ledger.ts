/**
 * 从 goose 的会话库读**本轮真实用量**。
 *
 * ## 为什么读库而不是走 ACP
 *
 * ACP 的 `usage_update` 只带上下文占用（`used` / `size`），拿不到 input/output/cache 的拆分；
 * 而 goose 自己把每次上游调用的账记在 `<GOOSE_PATH_ROOT>/data/sessions/sessions.db` 的
 * `usage_ledger` 表里 —— 字段与 DeepSeek 的 `usage` 一一对应（`cache_read_tokens` 就是
 * 缓存命中）。这是本机唯一能拿到真值的地方，也是「先度量再优化」的前提。
 *
 * ## 口径
 *
 * - `created_timestamp` 是**秒级**时间戳；按 `(session_id, created_timestamp >= 本轮开始)` 聚合，
 *   同秒内的多次请求会一起算进这一轮 —— 这正是想要的「这一轮花了多少」。
 * - 只读打开，失败一律返回 `null`：库可能不存在（goose 未托管）、表可能不存在（旧版 goose）、
 *   也可能正被 goose 独占。观测失败不该影响这一轮对话。
 * - goose 是外部二进制，表结构不在本仓库的版本控制里；字段名对不上时**静默降级**，
 *   绝不让 agentd 因为「拿不到用量」而失败。
 */
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

interface TurnUsage {
  /** 本轮上游请求数（含 compaction 触发的请求） */
  requests: number
  inputTokens: number
  outputTokens: number
  totalTokens: number
  /** 缓存命中的输入 token（DeepSeek 的 `prompt_cache_hit_tokens` 落库后在这里） */
  cacheReadTokens: number
  cacheWriteTokens: number
  /** 本轮触发的压缩请求数；> 0 说明这一轮发生过上下文重写 */
  compactionRequests: number
  /** 上游/估算成本（币种由 goose 决定，仅作参考） */
  cost: number | null
}

interface ReadUsageOptions {
  /** goose 数据根（`GOOSE_PATH_ROOT`）；空 = 未托管 goose，直接跳过 */
  pathRoot: string | null | undefined
  sessionId: string
  /** 本轮开始时刻（毫秒）；库里存秒，内部向下取整 */
  sinceMs: number
}

function sessionsDbPath(pathRoot: string): string {
  return path.join(pathRoot, 'data', 'sessions', 'sessions.db')
}

function toNumber(value: unknown): number {
  const parsed = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(parsed) ? parsed : 0
}

/**
 * 读并聚合一轮的用量；拿不到就返回 `null`（不是全零对象 —— 两者语义不同）。
 */
function readTurnUsage(options: ReadUsageOptions): TurnUsage | null {
  const { pathRoot, sessionId, sinceMs } = options
  if (!pathRoot || !sessionId) return null

  let db: DatabaseSync
  try {
    db = new DatabaseSync(sessionsDbPath(pathRoot), { readOnly: true })
  } catch {
    return null
  }

  try {
    const row = db
      .prepare(
        `SELECT COUNT(*) AS requests,
                COALESCE(SUM(input_tokens), 0) AS input_tokens,
                COALESCE(SUM(output_tokens), 0) AS output_tokens,
                COALESCE(SUM(total_tokens), 0) AS total_tokens,
                COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
                COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens,
                COALESCE(SUM(CASE WHEN is_compaction = 1 THEN 1 ELSE 0 END), 0) AS compaction_requests,
                SUM(cost) AS cost
           FROM usage_ledger
          WHERE session_id = ? AND created_timestamp >= ?`
      )
      .get(sessionId, Math.floor(sinceMs / 1000)) as Record<string, unknown> | undefined

    const requests = toNumber(row?.requests)
    if (requests === 0) return null
    const cost = row?.cost
    return {
      requests,
      inputTokens: toNumber(row?.input_tokens),
      outputTokens: toNumber(row?.output_tokens),
      totalTokens: toNumber(row?.total_tokens),
      cacheReadTokens: toNumber(row?.cache_read_tokens),
      cacheWriteTokens: toNumber(row?.cache_write_tokens),
      compactionRequests: toNumber(row?.compaction_requests),
      cost: typeof cost === 'number' ? cost : null
    }
  } catch {
    // 旧版 goose 没有 usage_ledger，或库正忙：这一轮就不报用量
    return null
  } finally {
    db.close()
  }
}

export { readTurnUsage, sessionsDbPath }
export type { ReadUsageOptions, TurnUsage }
