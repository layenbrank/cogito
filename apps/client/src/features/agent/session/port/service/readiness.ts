/**
 * agentd / goose 就绪：等相位事件，轮询只兜「事件早于订阅」的缝隙。
 */
import { listenAgentEvent } from '@/features/agent/transport/tauri'
import { GET_AGENTD_READY } from '@/apis/agent-runtime'
import { abortAllBackgroundTurns } from '@/features/agent/run/background-turn'
import { clearRunState } from '@/features/agent/run/run-state'
import { EVENTS } from '@/shared/ipc/channels'
import type { AgentdStatus } from '@/shared/ipc/specs/agentdStatus'
import { reportCaught } from '@/utils/exception-report'

import { clearAcpHandle } from '@/features/agent/transport/agentd-connection'
import { READY_FALLBACK_POLL_MS, READY_TIMEOUT_MS } from '@/features/agent/session/port/constant'

import { sessionByThread } from './thread-record'

// 一轮的空闲上限已经搬进 `@cogito/agent-runtime/agentd/turn`（两端共用同一份）

// ── 就绪状态 ────────────────────────────────────────────────────────────────

let agentdPhase: 'ready' | 'failed' | null = null

let agentdStatus: AgentdStatus | null = null

let statusSubscribed = false

const phaseWaiters = new Set<() => void>()

function notifyPhase(): void {
  const waiters = [...phaseWaiters]
  phaseWaiters.clear()
  for (const waiter of waiters) waiter()
}

function toAgentdStatus(payload: Record<string, unknown>): AgentdStatus | null {
  const state = payload.state
  if (state !== 'starting' && state !== 'ready' && state !== 'failed') return null
  const status: AgentdStatus = { state }
  if (typeof payload.readyMs === 'number') status.readyMs = payload.readyMs
  if (typeof payload.port === 'number') status.port = payload.port
  if (typeof payload.pid === 'number') status.pid = payload.pid
  if (typeof payload.restarts === 'number') status.restarts = payload.restarts
  if (typeof payload.reason === 'string') status.reason = payload.reason
  const goose = payload.goose
  if (goose === 'disabled' || goose === 'starting' || goose === 'ready' || goose === 'failed') {
    status.goose = goose
  }
  return status
}

async function subscribeStatus(): Promise<void> {
  if (statusSubscribed) return
  statusSubscribed = true
  try {
    await listenAgentEvent(EVENTS.AGENTD_STATUS, function (raw) {
      const payload = (raw ?? {}) as Record<string, unknown>
      const status = toAgentdStatus(payload)
      if (!status) return
      agentdStatus = status
      agentdPhase = status.state === 'ready' ? 'ready' : status.state === 'failed' ? 'failed' : null
      if (status.state !== 'starting') notifyPhase()
    })
    await listenAgentEvent(EVENTS.AGENTD_NOT_READY, function () {
      // 宿主挂了：endpoint 与连接句柄都失效，会话表也失去了会话
      clearAcpHandle()
      agentdPhase = 'failed'
      agentdStatus = { state: 'failed', reason: 'agentd 未就绪' }
      for (const thread of sessionByThread.values()) thread.sessionID = null
      // 这一轮不会再有 `settled` 了。不主动收掉本地泵的话，侧栏会永远挂着「生成中」，
      // 而后台回合的 running 标记（内存 + localStorage + Rust）也一起僵在那里（F-021）。
      for (const thread of sessionByThread.values()) thread.run?.controller.abort()
      void abortAllBackgroundTurns().catch(function (error: unknown) {
        reportCaught('agent.session.abort-background', error, 'warning')
      })
      clearRunState()
      notifyPhase()
    })
  } catch (error) {
    // 监听注册失败不该让「发消息」直接失败；兜底轮询还在
    statusSubscribed = false
    reportCaught('agent.session.listen', error, 'warning')
  }
}

function waitForPhaseChange(ms: number): Promise<void> {
  return new Promise<void>(function (resolve) {
    const timer = setTimeout(function () {
      phaseWaiters.delete(onChange)
      resolve()
    }, ms)
    function onChange() {
      clearTimeout(timer)
      resolve()
    }
    phaseWaiters.add(onChange)
  })
}

/**

 * 等 agentd 就绪。
 *
 * 主路径是 `agentd://status` 事件（Rust 只在相位真的变化时发一次），命令轮询只用来兜住
 * 「事件早于订阅」这种时序缝隙 —— 冷启动时一页打几十次 IPC 的老毛病不要再来一遍。
 */

async function waitGooseReady(): Promise<void> {
  await subscribeStatus()
  const deadline = Date.now() + READY_TIMEOUT_MS
  while (Date.now() < deadline) {
    if (agentdPhase === 'ready') return
    if (agentdPhase === 'failed') {
      throw new Error(agentdStatus?.reason ?? 'agentd 启动失败')
    }
    const status = await GET_AGENTD_READY().catch(function (error: unknown) {
      console.debug('[agent/session] 就绪探测失败，继续等事件:', error)
      return null
    })
    if (status === true) {
      agentdPhase = 'ready'
      return
    }
    if (status === false) {
      agentdPhase = 'failed'
      throw new Error('agentd 启动失败')
    }
    await waitForPhaseChange(READY_FALLBACK_POLL_MS)
  }
  throw new Error(`agentd 在 ${READY_TIMEOUT_MS / 1000}s 内未就绪`)
}

function readGooseStatus(): AgentdStatus | null {
  return agentdStatus
}

export { readGooseStatus, waitGooseReady }
