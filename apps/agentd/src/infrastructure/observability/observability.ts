/**
 * 轻量可观测性：计数器 + 结构化日志。
 *
 * 为什么自己写而不是引 OpenTelemetry：agentd 是**单进程侧车**，一次只需要回答
 * 「这台机器上到底发生了什么」。引一整套 OTel（导出器、采样、context 传播）会让 SEA
 * 体积与启动时间都涨一截，而收益是「把数据送到一个目前还不存在的后端」。
 * 等真的要做多点聚合时，`snapshot()` 的形状改成 OTLP 的 metric 数据点即可，调用点不用动。
 *
 * 两个约定：
 *
 * 1. **一行一条 JSON**（`AGENTD_EVENT`）。`event()` 交给 pino 的 `childLogger`，
 *    stdout 仍是 `AGENTD_EVENT {json}`。`event` / `at` 与业务字段平铺
 *    （`threadID` / `runID` / `node` / `gooseSessionId` / `status` / `durationMs`），
 *    不做 `fields` 嵌套，这样 `jq` 与 `Select-String` 都直接可用。
 *    会话三元组走 logger bindings，级别由 pino 写入 `level`。
 * 2. **计数器只增不减**。需要「当前值」的（待审批数）走 `/health` 与接口查询，不在这里
 *    维护 Gauge —— 两处都存一份必然对不上。
 */

import { childLogger } from '@/infrastructure/observability/logger'

/** 目前关心的全部指标；新增时**同时**在这里显式列出，避免拼错名字后静默多出一个键 */
const METRIC_NAMES = [
  'runs.started',
  'runs.settled',
  'runs.failed',
  'runs.cancelled',
  'runs.preempted',
  // 写者租约冲突：同 thread 的另一个窗口正在跑，这一轮被 409 拦下
  'runs.lease_conflicts',
  // 流式端点断连（客户端关了页面/网络断了）：与「用户主动取消」分开数，
  // 因为它更常指向网络或前端崩溃，而不是用户意图
  'runs.disconnected',
  'approvals.requested',
  'approvals.settled',
  'approvals.timeout',
  'elicitations.requested',
  'elicitations.settled',
  'elicitations.timeout',
  'events.sse.connections',
  'events.cursor.replays',
  'goose.restarts',
  // 工具成败分开数：失败率是「模型/工具/授权」里最容易定位的一根线
  'tools.completed',
  'tools.failed'
] as const

type MetricName = (typeof METRIC_NAMES)[number]

interface MetricsSnapshot {
  counters: Record<string, number>
  /** 每个指标最后一次观测的时间（毫秒时间戳），便于判断「最后一次是多久前」 */
  lastAt: Record<string, number>
  uptimeMs: number
}

interface LogFields {
  threadID?: string
  runID?: string
  node?: string
  gooseSessionId?: string
  status?: string
  durationMs?: number
  [key: string]: unknown
}

/** 计数器：只增不减，用于 `/admin/metrics` 与日志里的告警判断 */
class Metrics {
  private readonly counters: Record<string, number> = {}
  private readonly lastAt: Record<string, number> = {}
  private readonly startedAt: number

  constructor(startedAt = Date.now()) {
    this.startedAt = startedAt
    for (const name of METRIC_NAMES) this.counters[name] = 0
  }

  inc(name: MetricName, by = 1): void {
    this.counters[name] = (this.counters[name] ?? 0) + by
    this.lastAt[name] = Date.now()
  }

  snapshot(): MetricsSnapshot {
    return {
      counters: { ...this.counters },
      lastAt: { ...this.lastAt },
      uptimeMs: Date.now() - this.startedAt
    }
  }
}

function isSessionBinding(key: string): boolean {
  return key === 'threadID' || key === 'runID' || key === 'gooseSessionId'
}

/**
 * 把一条事件交给 pino。
 *
 * 不读 `this`：`main.ts` 把 `observability.event` 直接交给图和路由，脱离实例调用也要能打日志。
 * `undefined` 不进 JSON（与以前 `JSON.stringify` 丢键的口径一致）。
 */
function writeEvent(name: string, fields?: LogFields): void {
  const bindings: Record<string, unknown> = {}
  const rest: Record<string, unknown> = {}
  if (fields) {
    for (const key of Object.keys(fields)) {
      const value = fields[key]
      if (value === undefined) continue
      if (isSessionBinding(key)) bindings[key] = value
      else rest[key] = value
    }
  }
  childLogger(bindings).info({
    event: name,
    at: new Date().toISOString(),
    ...rest
  })
}

/** 观测面：计数器 + 结构化事件行（`AGENTD_EVENT {...}`，由客户端日志采集解析） */
class Observability {
  readonly metrics: Metrics

  constructor() {
    this.metrics = new Metrics()
  }

  event(name: string, fields?: LogFields): void {
    writeEvent(name, fields)
  }
}

export { METRIC_NAMES, Metrics, Observability }
export type { LogFields, MetricName, MetricsSnapshot }
