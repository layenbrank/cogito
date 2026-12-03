/**
 * 结构化日志（pino）。
 *
 * 为什么要换：旧实现是「一个 `logEvent(name, fields)` 拼一行 `AGENTD_EVENT <json>`
 * + 各处 `console.warn`」——没有级别、没有 `threadID/runID` 统一注入点，
 * 于是同一类「可继续运行」的故障一半是 warn 一半是 error，按级别筛不出东西。
 *
 * 为什么保留 stdout 单行 JSON：agentd 是 Tauri sidecar，日志被父进程按行读走；
 * 多行/彩色输出会把握手行与其他行搅在一起。
 *
 * **本轮不接线**：旧代码仍在用 `observability.event`。切换在 Phase 3 与组合根一起做，
 * 届时 `AGENTD_EVENT` 前缀通过 `hooks.logMethod` 或一次 `stdout.write` 兼容保留。
 */

import { pino } from 'pino'
import type { Logger } from 'pino'

const SERVICE = 'cogito-agentd'

const LOG_LEVELS = ['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'silent'] as const
type LogLevel = (typeof LOG_LEVELS)[number]

/** 认不出等级时回退，绝不因为环境变量写错就静默丢日志 */
const FALLBACK_LEVEL: LogLevel = 'info'

/**
 * 读取 `AGENTD_LOG_LEVEL`。
 *
 * 纯函数（不做 I/O、不打日志）：等级是启动期决策，测试要能直接断言。
 */
function toReadLogLevel(raw: unknown): LogLevel {
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  if ((LOG_LEVELS as readonly string[]).includes(value)) return value as LogLevel
  return FALLBACK_LEVEL
}

const configuredLevel = process.env.AGENTD_LOG_LEVEL
const level = toReadLogLevel(configuredLevel)
if (configuredLevel && configuredLevel.trim().toLowerCase() !== level) {
  // 降级必须留痕（规范：降级到默认值前也要先说一声）
  console.warn(`[agentd] 无法识别的 AGENTD_LOG_LEVEL=${configuredLevel}，回退为 ${level}`)
}

const logger = pino({
  level,
  base: { service: SERVICE },
  timestamp: pino.stdTimeFunctions.isoTime,
  // 单行 JSON、级别用字符串（数字级别在 ops 侧不可读）
  formatters: {
    level(label) {
      return { level: label }
    }
  }
})

/**
 * 带上下文的子日志器。
 *
 * 约定：`threadID` / `runID` / `gooseSessionId` 一律通过 bindings 注入，
 * 不再每条日志手抄（旧代码里 `tool.*` 事件就漏了 `runID`，按 run 过滤会丢）。
 */
function childLogger(bindings: Record<string, unknown> = {}): Logger {
  return Object.keys(bindings).length > 0 ? logger.child(bindings) : logger
}

export { childLogger, logger, toReadLogLevel }
export type { LogLevel }
