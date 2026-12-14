/**
 * 从 HTTP 请求里取「协议侧的身份 / 开关」：只做归一与默认值，不含业务判定。
 *
 * 以前这三个函数长在 `assembleAgentServer` 的闭包里，和 wiring 混在一起；
 * 抽出来之后装配层只剩「谁 new 谁」，也方便单独测边界取值。
 */
import type { Request } from 'express'

/** 客户端身份（`x-cogito-client`）：只做长度/字符集归一，不合法就当未知身份 */
function toReadClientID(req: Request): string {
  const raw = (req.get('x-cogito-client') ?? '').trim()
  if (!raw) return ''
  return raw.replace(/[^A-Za-z0-9._-]/g, '').slice(0, 64)
}

/** 请求体里的 `takeover: true`：用户明确要求接管别的客户端的轮次 */
function toReadTakeover(body: unknown): boolean {
  if (!body || typeof body !== 'object') return false
  return (body as { takeover?: unknown }).takeover === true
}

/**
 * 请求体里的 `runID`：取消只允许点对点命中自己那一轮。
 *
 * 兼容 `run_id`（线格式）。空串 = 老客户端 / 没带：按「当前这一轮」处理。
 */
function toReadRunID(body: unknown): string {
  if (!body || typeof body !== 'object') return ''
  const record = body as { runID?: unknown; run_id?: unknown }
  const value = record.runID ?? record.run_id
  return typeof value === 'string' ? value.trim() : ''
}

export { toReadClientID, toReadRunID, toReadTakeover }
