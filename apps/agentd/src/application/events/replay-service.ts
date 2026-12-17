/**
 * 补历史：把 goose 的会话历史重放成一批 `replay` 事件（R5-D3，
 * 见 `docs/decisions/agent-r5-hardening.md`）。
 *
 * ## 什么时候需要
 *
 * 只有事件日志已淘汰（`sync.truncated`）时才需要：那时正文与工具卡真的缺段，
 * 而 goose 侧历史是唯一权威来源（checkpoint 的 `reply` 只有最后一轮）。
 *
 * ## 三条硬约束
 *
 * 1. **本轮不能有活跃 run**：`session/load` 会把会话挂回连接，与 live 流交叉会乱序；
 * 2. **MCP 名单用会话创建时那一份**（`readConfig` 负责）：自己重新推导会把
 *    「本轮 `withTools=false`」的会话悄悄挂回全部工具；
 * 3. **失败不抛**：补历史是旁路，拿不到就留诊断让用户重发，不能把这一轮带崩。
 *
 * ## 为什么返回判别联合而不是直接写响应
 *
 * 「这一轮能不能补」是业务判断（有 run 在跑 / 正在补 / 没有会话），
 * 「回 409 还是 200」是 HTTP 的事。分开之后这里可以脱离 Express 单测。
 */

import { parseAcpStreamEvent } from '@cogito/agent-runtime/acp'

import { toErrorExcerpt } from '@/domain/failure'
import type { EventHub } from '@/application/events/hub'
import type { RunRegistry } from '@/application/runs/run-registry'

/**
 * 重放里哪些 update 值得回放：正文 / 推理 / 工具。
 *
 * `usage_update`、`available_commands_update`、`session_info_update` 也会跟着重放，
 * 但它们不是「缺的那段正文」，推给客户端只会白刷一遍侧栏状态。
 */
const REPLAY_UPDATE_KINDS = new Set([
  'user_message_chunk',
  'agent_message_chunk',
  'agent_thought_chunk',
  'tool_call',
  'tool_call_update'
])

interface ReplayConfig {
  sessionID: string
  cwd: string
  /** 会话创建时的 MCP 名单（空数组在 goose 侧表示「不改」） */
  MCPServers: readonly unknown[]
}

/** 补历史只需要 goose 的这两件能力 */
interface ReplayGoosePort {
  request(method: string, params?: unknown): Promise<unknown>
  onSessionUpdate?: (listener: (sessionId: string, update: unknown) => void) => () => void
}

type ReplayOutcome =
  | { status: 'ok'; replayed: number }
  | { status: 'no_session' }
  | { status: 'goose_unavailable' }
  | { status: 'run_active' }
  | { status: 'in_flight' }
  | { status: 'failed'; message: string }

type ReplayLogEvent = (name: string, fields?: Record<string, unknown>) => void

interface ReplayServiceDeps {
  events?: EventHub | null
  registry: RunRegistry
  goose?: ReplayGoosePort | null
  /** 读补历史所需的运行配置（依赖图状态 + session 登记），拿不到返回 null */
  readConfig: (threadID: string) => Promise<ReplayConfig | null>
  logEvent?: ReplayLogEvent | null
}

/** 只留「缺的那段正文」：工具调用与正文增量；其余 update 丢掉 */
function toReadReplayUpdate(update: unknown): unknown | null {
  if (typeof update !== 'object' || update === null) return null
  const record = update as Record<string, unknown>
  const kind = record.sessionUpdate
  if (typeof kind !== 'string' || !REPLAY_UPDATE_KINDS.has(kind)) return null
  return update
}

/**
 * 补历史：把 goose 会话的既有正文重放成 `replay` 事件。
 *
 * `inFlight` 是**每线程**的互斥：两次并发补发会让重放通知交叉成两份，客户端正文翻倍。
 */
class ReplayService {
  private readonly deps: ReplayServiceDeps
  /** 正在补历史的 thread：同一时刻只允许一次 */
  private readonly inFlight = new Set<string>()

  constructor(deps: ReplayServiceDeps) {
    this.deps = deps
  }

  async replay(threadID: string): Promise<ReplayOutcome> {
    const deps = this.deps
    const goose = deps.goose ?? null
    const subscribe = goose?.onSessionUpdate
    if (!goose || !subscribe) return { status: 'goose_unavailable' }
    if (deps.registry.find(threadID)) return { status: 'run_active' }
    if (this.inFlight.has(threadID)) return { status: 'in_flight' }

    const config = await deps.readConfig(threadID)
    if (!config) return { status: 'no_session' }

    this.inFlight.add(threadID)
    let replayed = 0
    const context = {
      replace: true,
      blockID: function (messageId: string | null | undefined, kind: 'text' | 'reasoning') {
        return messageId ? `${kind}:${messageId}` : `${kind}:run`
      }
    }
    const unsubscribe = subscribe(function (sessionID, update) {
      if (sessionID !== config.sessionID) return
      const payload = toReadReplayUpdate(update)
      if (!payload) return
      replayed += 1
      deps.events?.emit(threadID, 'replay', payload)
      const canonical = parseAcpStreamEvent(
        payload as Parameters<typeof parseAcpStreamEvent>[0],
        context
      )
      if (canonical) deps.events?.emit(threadID, 'event', canonical)
    })
    try {
      await goose.request('session/load', {
        // `sessionId` / `mcpServers` 是 ACP 的线格式字段名，不跟着本地命名改
        sessionId: config.sessionID,
        cwd: config.cwd,
        mcpServers: config.MCPServers
      })
      deps.logEvent?.('run.replay', { threadID, replayed })
      return { status: 'ok', replayed }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      deps.logEvent?.('run.replay_failed', { threadID, error: toErrorExcerpt(message) })
      return { status: 'failed', message }
    } finally {
      unsubscribe()
      this.inFlight.delete(threadID)
    }
  }
}

export { REPLAY_UPDATE_KINDS, ReplayService, toReadReplayUpdate }
export type { ReplayConfig, ReplayGoosePort, ReplayOutcome, ReplayServiceDeps }
