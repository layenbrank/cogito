/**
 * 结构化日志（pino）。
 *
 * 生产事件从 `Observability.event` 进 `childLogger`，再写成 stdout 上的一行
 * `AGENTD_EVENT {json}`。Tauri 父进程按行读；前缀必须留着，否则握手行
 * `AGENTD_READY` 会和别的 JSON 搅在一起。
 *
 * 兼容窗口：`event` / `at` 与业务字段仍平铺在同一个 JSON 里。pino 额外写入
 * `level`、`time`、`service`，以及 `threadID` / `runID` / `gooseSessionId` 这些 bindings。
 * 计数器不走这里，`Metrics` 仍是唯一指标。
 */

import { pino } from 'pino'
import type { Logger } from 'pino'

import { AGENTD_EVENT_PREFIX, SERVICE_NAME } from '@/infrastructure/observability/constant'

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

/**
 * 每条 pino JSON 前加 `AGENTD_EVENT `，并且只占一行。
 *
 * pino 自己的那一行已经以换行结尾；这里不再包一层对象，避免出现 `fields` 嵌套。
 */
const eventStdout = {
  write(msg: string) {
    const text = String(msg)
    const line = text.endsWith('\n') ? text : `${text}\n`
    process.stdout.write(`${AGENTD_EVENT_PREFIX} ${line}`)
  }
}

const logger = pino(
  {
    level,
    base: { service: SERVICE_NAME },
    timestamp: pino.stdTimeFunctions.isoTime,
    // 单行 JSON、级别用字符串（数字级别在 ops 侧不可读）
    formatters: {
      level(label) {
        return { level: label }
      }
    }
  },
  eventStdout
)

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
