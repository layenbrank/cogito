/**
 * 一轮 prompt 的顺序编排：就绪、调参、工具面、然后把事件泵交回调用方。
 * 传输、MCP 组装、goose 调参、审批回执各自在旁边的模块里。
 */
import { AGENTD_ROUTES } from '@cogito/agent-runtime/agentd/runs'
import type { AgentdMetricsPayload } from '@cogito/agent-runtime/agentd/runs'
import { humanizeRunError } from '@cogito/agent-runtime/agentd/run-error'
import {
  pumpTurnWithEvents,
  runTurnEvents,
  TurnFailure
} from '@cogito/agent-runtime/agentd/turn'
import type {
  TurnCursor,
  TurnEventItem,
  TurnSyncInfo
} from '@cogito/agent-runtime/agentd/turn'
import type { ChatStreamEvent } from '@cogito/chat/ports'

import { writeGooseUsage } from '@/features/agent/backends/local/goose-usage'
import { ensureToolEffects, readToolEffectMap } from '@/features/agent/agent-tool-effects'
import { decideApprovalForThread } from '@/features/agent/approval'
import {
  findEffectiveApprovalMode,
  findRunGooseMode,
  isReadOnlySession,
  isReadOnlyTurn
} from '@/features/agent/approval'
import { attachGoalTurns, detachGoalTurns } from '@/features/agent/goal/attach'
import { applyGoalProjection } from '@/features/agent/goal/projection'
import { applyGoalSnapshot, readGoalRun } from '@/features/agent/goal-run'
import { readAgentModeFor } from '@/features/agent/mode'
import { recordRunMetrics } from '@/features/agent/run-metrics'
import { rememberSentSystemText } from '@/features/agent/sent-system-text'
import { agentdTransport, callAgentdJson } from '@/features/agent/transport/agentd-rpc'
import {
  REPLAY_ERROR_LIMIT,
  REPLAY_THROTTLE_MS,
  USAGE_RUN_LIMIT
} from '@/features/agent/session/port/constant'
import { writeRunUsage, writeThreadBinding } from '@/features/agent/session/port/repository'
import type {
  LiveRun,
  ThreadPromptInput,
  ThreadRunItem
} from '@/features/agent/session/port/schema'
import type { AgentMode } from '@/features/persist'
import { reportCaught } from '@/utils/exception-report'
import {
  approvalLedger,
  canRenderElicitation,
  pendingElicitations,
  toApprovalItem,
  toElicitationItem
} from './approval-bridge'
import { applyRunTarget, ensureGooseAutoCompact } from './goose-tuning'
import { findSessionMcpServers } from './mcp-servers'
import { waitGooseReady } from './readiness'
import {
  ensureRecord,
  ensureThreadSession,
  findWorkspaceCwd,
  hasThreadSession,
  refreshSessionID,
  requestThreadCancel,
  seqByThread,
  sessionByThread
} from './thread-record'

/**

 * 已写进 `agent_usage` 的 runID。
 *
 * 用量行以 runID 为唯一键，而同一条 `metrics` 会在断线重连时被补发一次；Rust 侧是纯
 * INSERT（撞唯一索引会报错）。这里先挡一层；跨进程重启后的重复由写入失败兜底。
 */

const persistedUsageRuns = new Set<string>()

function persistRunUsage(
  metrics: { payload: AgentdMetricsPayload; runID: string | null },
  sessionID: string | null,
  providerID: string | null | undefined,
  modelID: string | null | undefined
): void {
  const usage = metrics.payload.usage
  const runID = metrics.runID
  if (!usage || !runID || usage.totalTokens <= 0) return
  if (persistedUsageRuns.has(runID)) return
  persistedUsageRuns.add(runID)
  // 有界：长开窗口不至于无限长；淘汰后重复写入由唯一索引挡下
  while (persistedUsageRuns.size > USAGE_RUN_LIMIT) {
    const oldest = persistedUsageRuns.values().next().value
    if (oldest === undefined) break
    persistedUsageRuns.delete(oldest)
  }
  void writeRunUsage([
    {
      id: runID,
      runID,
      sessionID: sessionID ?? '',
      providerID: providerID ?? null,
      model: modelID ?? '',
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      totalTokens: usage.totalTokens,
      createdAt: Date.now()
    }
  ]).catch(function (error: unknown) {
    console.debug('[agent/session] 用量已记录或写入失败:', error)
  })
}

function resolveSessionMode(threadID: string, agentMode?: AgentMode): string {
  // 档位换算只有一份（`findRunGooseMode`）：问答 / 计划 → `approve`，执行跟审批档。
  // 以前这里手写过另一个版本（readonly → approve，而 policy 里写 smart_approve），
  // 两处一旦接反就会“选了只读，写工具还是弹审批卡让人点允许”。
  return findRunGooseMode(threadID, agentMode)
}

/** threadID → 上次发起补历史的时间 */

const replayRequestedAt = new Map<string, number>()

/**

 * 补历史：事件日志已淘汰（`sync.truncated`）时，让 agentd 把 goose 侧会话历史重放一遍
 * （R5-D3，见 `docs/decisions/agent-r5-hardening.md`）。
 *
 * 三条纪律：
 * 1. **不 await 结果**：它是旁路，调用方正在跑的轮次不能等它；
 * 2. **409 `run_active` 是正常情况**（自己这轮还在跑）：留一条诊断，等下一轮或刷新时再补；
 * 3. 重放事件回到**同一条 SSE**（`kind:'replay'`），映射时按 `replace` 覆盖正文，
 *    所以「补到了」这件事不需要额外通道。
 */

async function requestThreadReplay(threadID: string): Promise<void> {
  const key = threadID.trim()
  if (!key) return
  const now = Date.now()
  const last = replayRequestedAt.get(key) ?? 0
  if (now - last < REPLAY_THROTTLE_MS) return
  replayRequestedAt.set(key, now)
  try {
    const response = await agentdTransport.call(AGENTD_ROUTES.replay(key), { method: 'POST' })
    if (response.ok) return
    const detail = await response.text().catch(function (error: unknown) {
      console.debug('[agent/session] 读取补历史响应失败:', error)
      return ''
    })
    reportCaught(
      'agent.session.replay',
      new Error(
        `补历史未完成：${response.status}${detail ? `：${detail.slice(0, REPLAY_ERROR_LIMIT)}` : ''}`
      ),
      'warning'
    )
  } catch (error) {
    reportCaught('agent.session.replay', error, 'warning')
  }
}

// ── 一轮 ────────────────────────────────────────────────────────────────────

async function* runThreadPrompt(
  threadID: string,
  input: ThreadPromptInput
): AsyncGenerator<ThreadRunItem, void, unknown> {
  const key = threadID.trim()
  if (!key) throw new Error('缺少会话 id，已拒绝发起运行')
  const promptText = input.text.trim()
  if (!promptText) {
    yield { kind: 'stop', stopReason: 'end_turn' }
    return
  }
  await waitGooseReady()
  void ensureGooseAutoCompact()
  // 必须在建会话**之前**：goose 建会话时读自己的 defaults
  await applyRunTarget(input.providerID ?? '', input.modelID)
  const record = await ensureThreadSession(key)
  const cwd = await findWorkspaceCwd(input.workspaceID ?? null, input.cwd ?? null)
  // 计划 / 问答：只挂只读工具面（写工具不出现在 tools/list），从根上避免“拒写 → 模型以为用户拒绝 → 停笔”
  const readOnlyTools = input.readOnlyTools ?? isReadOnlyTurn(key, input.agentMode)
  const mcpServers =
    input.withTools === false ? [] : await findSessionMcpServers(key, { readOnly: readOnlyTools })
  record.MCPServers = mcpServers
  // 本轮的模式记在**会话登记**上：恢复订阅（`resumeThreadRun`）也要用它
  record.agentMode = input.agentMode ?? null
  const runAgentMode = input.agentMode
  const mode = resolveSessionMode(key, runAgentMode)
  // 审批上下文随 run 发给宿主：allow/deny/ask 由可信侧（agentd）求值，只有 ask 回不到 UI
  const goalActive = Boolean(readGoalRun(key))
  const toolEffects = readToolEffectMap()
  const policy = {
    approvalMode: input.approvalMode ?? findEffectiveApprovalMode(key),
    planning: (runAgentMode ?? readAgentModeFor(key)) === 'plan' && !goalActive,
    readOnlySession: isReadOnlySession(key, runAgentMode),
    goalActive,
    ...(toolEffects === null ? {} : { toolEffects }),
    ...(input.constraint ? { automation: input.constraint } : {})
  }
  const controller = new AbortController()
  /** 本轮 runID：`runTurn` 拿到 202 回包后写进来；取消与帧归属都用它 */
  const runIDRef: { current: string | null } = { current: null }
  /**
   * 状态机的**注入出口**：审批回执要能立刻插进这一轮的事件流。
   *
   * 用 ref 而不是直接持有队列：队列由状态机自己持有，宿主只拿到一个「往里塞」的句柄，
   * 收尾时状态机把它置空，晚到的回执自然就丢（那一轮已经结束了，本来也该丢）。
   */
  const injectRef: { current: ((item: TurnEventItem) => void) | null } = { current: null }
  const run: LiveRun = {
    controller,
    runIDRef,
    inject: function (item: TurnEventItem) {
      injectRef.current?.(item)
    }
  }
  record.run = run
  /** 这一轮开始时发现事件日志已淘汰（缺段）：收尾后补历史 */
  let truncatedSeen = false
  /**
   * 外部取消（用户点「停止」/ 切走会话）要**同时**做两件事：
   * ① 让 agentd 停 —— ACP `session/cancel` 是唯一能收住长工具的信号；
   * ② 断本地 SSE。
   *
   * 只做 ② 的话，UI 显示「已停止」而 agentd 还在跑：图继续推进、工具继续执行、
   * checkpoint 继续写，下一轮打开会看到「我明明停了它却做完了」。
   *
   * 注意 `detach`（离开页面）不该走到这里 —— `background-turn` 已经把它过滤掉了。
   */
  const externalSignal = input.signal
  const onAbort = function () {
    requestThreadCancel(key, runIDRef.current)
    controller.abort()
  }
  if (externalSignal) {
    if (externalSignal.aborted) onAbort()
    else externalSignal.addEventListener('abort', onAbort, { once: true })
  }
  /**
   * 终态必落库（成功、取消、失败都算）。
   *
   * 旧实现只在成功路径写绑定：取消或报错后刷新，游标还是旧值，重放出来的旧 `settled`
   * 会把下一轮当场判成结束（F-012）。
   */
  async function persistCursor(cursor: TurnCursor): Promise<void> {
    // 这一轮已经被新一轮取代：不要再把旧游标写回去（会把新一轮的进度倒拨）
    if (record.run !== null && record.run !== run) return
    // 会话 id 每轮都刷新：首轮刚建、agentd 重启后失效都会变
    const sessionId = (await refreshSessionID(key)) ?? record.sessionID
    if (!sessionId) return
    void writeThreadBinding(key, {
      acpSessionId: sessionId,
      cwd,
      lastSeq: cursor.lastSeq,
      lastEpoch: cursor.epoch
    })
  }
  try {
    // 本轮实际发出去的系统提示留给上下文估算（估算器自己推导会与实际不一致）
    rememberSentSystemText(key, input.systemText ?? '')
    // 计划 / 问答是只读能力面：先把工具效果目录拿到，否则 `readToolReadOnly` 返回 undefined，
    // 审批只能按名字分词 —— `cogito_code_impact` 这类真只读工具会被判成写并 reject_once。
    // 其他模式也顺手预热一次，但不必阻塞这一轮。
    if (runAgentMode === 'plan' || runAgentMode === 'ask') {
      await ensureToolEffects()
    } else {
      void ensureToolEffects()
    }
    for await (const item of runTurnEvents(
      {
        threadID: key,
        prompt: promptText,
        mode,
        cwd,
        mcpServers,
        systemText: input.systemText ?? '',
        policy
      },
      {
        threadID: key,
        after: record.lastSeq,
        epoch: record.epoch,
        gates: {
          transport: agentdTransport,
          ledger: approvalLedger,
          elicitations: pendingElicitations,
          policy: function (toolName, options) {
            // 业务规则只有一份（`decideApprovalForThread`）：只读 / 计划 / 目标都在里面
            return decideApprovalForThread(key, toolName, options, runAgentMode)
          },
          onSettleError: function (channel, requestId) {
            const label = channel === 'approval' ? '审批' : '追问'
            reportCaught(
              channel === 'approval' ? 'agent.session.approval' : 'agent.session.elicitation',
              new Error(`${label}回执投递失败：${requestId}`),
              'warning'
            )
          }
        },
        signal: controller.signal,
        runIDRef,
        injectRef,
        canRenderElicitation,
        // 目标快照：agentd 是真源。镜像到内存投影（审批判定/横幅）与本地档案（同步读）
        onGoal: function (payload) {
          applyGoalProjection(key, payload)
          applyGoalSnapshot(key, payload)
          // agentd 自己驱动的轮次没有任何前台轮持有订阅：目标活跃期间必须自己挂上，
          // 否则正文 / 工具卡 / 审批请求 / 历史全都到不了 UI
          if (payload.goal?.status === 'active') attachGoalTurns(key)
          else detachGoalTurns(key)
        },
        onSync: function (info: TurnSyncInfo) {
          // 被新一轮取代的旧泵不得改写入共用的游标 / epoch
          if (record.run !== run) return
          record.epoch = info.epoch
          if (info.truncated) {
            // 缺段只能靠 goose 侧历史补。这一轮紧接着要 POST /runs，agentd 会因「有活跃轮」
            // 拒绝补历史，所以只记下意图，收尾后再发起（那时本轮已结束）。
            truncatedSeen = true
            reportCaught(
              'agent.session.events',
              new Error(`事件补发存在缺段（日志已淘汰），已准备补历史：${key}`),
              'warning'
            )
          }
          if (info.lastSeq !== null) record.lastSeq = info.lastSeq
        },
        onProgress: function (cursor) {
          // 断线/崩溃时下一轮要靠它接上，所以逐帧更新内存游标。
          // 只认自己这一轮：被抢占的旧泵晚到的帧不能把新轮的游标往回拽。
          if (record.run !== run) return
          record.lastSeq = cursor.lastSeq
          seqByThread.set(key, cursor.lastSeq)
        },
        onCursor: function (cursor) {
          // `onCursor` 是同步回调（结束路径上不能 await）：落库用 fire-and-forget，失败进诊断
          void persistCursor(cursor).catch(function (error: unknown) {
            reportCaught('agent.session.binding', error, 'warning')
          })
        }
      }
    )) {
      if (item.kind === 'update') {
        // 兼容帧：正文/工具/用量一律走宿主转好的规范 `event`
        continue
      }
      if (item.kind === 'replay') {
        // 兼容帧：规范 `event` 已按覆盖语义给出（`replace: true`），这里不再映射
        continue
      }
      if (item.kind === 'event') {
        if (item.event.kind === 'context-usage') {
          writeGooseUsage(key, item.event.used, item.event.size)
          continue
        }
        yield { kind: 'event', event: item.event }
        continue
      }
      if (item.kind === 'approval') {
        const mapped = toApprovalItem(item.ticket)
        if (mapped) yield mapped
        continue
      }
      if (item.kind === 'approval_settled') {
        // 任一客户端结案后的广播（也包含本进程内即时注入的那一条）
        yield {
          kind: 'event',
          event: {
            kind: 'tool-approval-settled',
            toolCallId: item.toolCallId,
            approved: item.approved
          }
        }
        continue
      }
      if (item.kind === 'elicitation') {
        const mapped = toElicitationItem(item.request)
        if (mapped) yield mapped
        continue
      }
      if (item.kind === 'metrics') {
        // 真实成本画像：只进侧栏，不进正文（也不是一条消息）
        recordRunMetrics(key, item.payload)
        persistRunUsage(item, record.sessionID, input.providerID, input.modelID)
        continue
      }
      yield { kind: 'stop', stopReason: item.stopReason }
    }
  } catch (error) {
    if (controller.signal.aborted) {
      yield { kind: 'stop', stopReason: 'cancelled' }
      return
    }
    // `reset=false`：agentd 已经替我们把「连接断了」翻译成带原因的错误，这里只做人话化
    throw humanizeRunError(error instanceof Error ? error : new Error(String(error)), false)
  } finally {
    // 只清**自己这一轮**的登记：停止后立刻重发时，旧泵的 finally 可能晚于新一轮
    // 的登记执行，无条件清会把新一轮的 run / agentMode 抹掉。
    if (record.run === run) {
      record.run = null
      // 这一轮已经结束：模式只对「在跑的那一轮」有意义，留着会让下一轮的恢复订阅读错档
      record.agentMode = null
    }
    // 本轮开始时发现缺段 → 现在没有活跃轮了，补历史才可能成功（409 已在里面降级）
    if (truncatedSeen) void requestThreadReplay(key)
    // 摘掉外部监听：`{ once: true }` 只在真的触发时移除；正常结束的回合如果一直不摘，
    // 之后这个 signal 被 abort 会再发一次 cancel 到 agentd（可能误杀别人那一轮）
    externalSignal?.removeEventListener('abort', onAbort)
    controller.abort()
  }
}

/**
 * 由宿主发起子代理轮次：准备与普通轮一致的会话/MCP/policy 上下文后 POST 宿主 run，
 * 之后由 `resumeThreadRun` 订阅事件（渲染进程不再自己发 `/runs`）。
 */
async function startHostSubagentRun(
  threadID: string,
  jobID: string,
  input: ThreadPromptInput
): Promise<void> {
  const key = threadID.trim()
  const job = jobID.trim()
  if (!key || !job) throw new Error('缺少会话或子任务 id')
  const promptText = input.text.trim()
  if (!promptText) throw new Error('子代理 prompt 不能为空')
  await waitGooseReady()
  void ensureGooseAutoCompact()
  await applyRunTarget(input.providerID ?? '', input.modelID)
  const record = await ensureThreadSession(key)
  const cwd = await findWorkspaceCwd(input.workspaceID ?? null, input.cwd ?? null)
  const readOnlyTools = input.readOnlyTools ?? isReadOnlyTurn(key, input.agentMode)
  const mcpServers =
    input.withTools === false ? [] : await findSessionMcpServers(key, { readOnly: readOnlyTools })
  record.MCPServers = mcpServers
  record.agentMode = input.agentMode ?? null
  const runAgentMode = input.agentMode
  const mode = resolveSessionMode(key, runAgentMode)
  const goalActive = Boolean(readGoalRun(key))
  const toolEffects = readToolEffectMap()
  const policy = {
    approvalMode: input.approvalMode ?? findEffectiveApprovalMode(key),
    planning: (runAgentMode ?? readAgentModeFor(key)) === 'plan' && !goalActive,
    readOnlySession: isReadOnlySession(key, runAgentMode),
    goalActive,
    ...(toolEffects === null ? {} : { toolEffects }),
    ...(input.constraint ? { automation: input.constraint } : {})
  }
  rememberSentSystemText(key, input.systemText ?? '')
  await callAgentdJson(`/subagents/${encodeURIComponent(job)}/run`, {
    method: 'POST',
    body: JSON.stringify({
      threadID: key,
      input: {
        prompt: promptText,
        mode,
        cwd,
        mcpServers,
        systemText: input.systemText ?? '',
        policy
      }
    })
  })
}

function cancelThreadRun(threadID: string): void {
  requestThreadCancel(threadID)
}

/** 恢复订阅：刷新后 UI 想接着看正在进行的那一轮（产出已解析的共享事件，供历史回填）。 */

async function* resumeThreadRun(
  threadID: string,
  signal?: AbortSignal
): AsyncGenerator<ChatStreamEvent, void, unknown> {
  const key = threadID.trim()
  if (!key) return
  const record = ensureRecord(key)
  const controller = new AbortController()
  const forwardAbort = function () {
    controller.abort()
  }
  if (signal) {
    if (signal.aborted) forwardAbort()
    else signal.addEventListener('abort', forwardAbort, { once: true })
  }
  try {
    // 恢复订阅复用同一个泵：帧处理、游标、审批策略都不允许有第二份实现（F-019）
    for await (const item of pumpTurnWithEvents({
      threadID: key,
      after: record.lastSeq,
      epoch: record.epoch,
      gates: {
        transport: agentdTransport,
        ledger: approvalLedger,
        elicitations: pendingElicitations,
        policy: function (toolName, options) {
          // 恢复订阅时用**当初那一轮**的模式：用户中途切档不该把在跑的这轮判成拒绝
          return decideApprovalForThread(key, toolName, options, record.agentMode ?? undefined)
        },
        onSettleError: function (channel, requestId) {
          const label = channel === 'approval' ? '审批' : '追问'
          reportCaught(
            channel === 'approval' ? 'agent.session.approval' : 'agent.session.elicitation',
            new Error(`${label}回执投递失败：${requestId}`),
            'warning'
          )
        }
      },
      signal: controller.signal,
      canRenderElicitation,
      onSync: function (info: TurnSyncInfo) {
        record.epoch = info.epoch
        if (info.truncated) {
          // 恢复订阅时没有自己的活跃轮，补历史有机会成功；重放事件回到**这条** SSE，
          // 映射时按 `replace` 覆盖正文（失败无副作用，下次再试）
          void requestThreadReplay(key)
          reportCaught(
            'agent.session.events',
            new Error(`恢复订阅时事件已淘汰，已触发补历史：${key}`),
            'warning'
          )
        }
        if (info.lastSeq !== null) record.lastSeq = info.lastSeq
      },
      onProgress: function (cursor) {
        record.lastSeq = cursor.lastSeq
        seqByThread.set(key, cursor.lastSeq)
      },
      onCursor: function () {
        // 恢复过程同样在推进游标。不落库的话，下次刷新又会从旧位置重放一遍，
        // 而重放的旧 `settled` 会把下一轮当场判成结束。
        if (!record.sessionID || record.lastSeq <= 0) return
        void writeThreadBinding(key, {
          acpSessionId: record.sessionID,
          lastSeq: record.lastSeq,
          lastEpoch: record.epoch
        })
      }
    })) {
      if (item.kind === 'update') {
        // 兼容帧：正文等走规范 `event`
        continue
      }
      if (item.kind === 'replay') {
        // 兼容帧：规范 `event` 已按覆盖语义给出
        continue
      }
      if (item.kind === 'event') {
        if (item.event.kind === 'context-usage') {
          writeGooseUsage(key, item.event.used, item.event.size)
          continue
        }
        yield item.event
        continue
      }
      if (item.kind === 'approval') {
        // 恢复时也可能有**还没回执**的审批：补发的帧里带着它，必须交给 UI，
        // 否则用户刷新页面后这张卡就永远消失了（而 goose 还在等）
        const mapped = toApprovalItem(item.ticket)
        if (mapped) yield mapped.event
        continue
      }
      if (item.kind === 'approval_settled') {
        yield {
          kind: 'tool-approval-settled',
          toolCallId: item.toolCallId,
          approved: item.approved
        }
        continue
      }
      if (item.kind === 'elicitation') {
        const mapped = toElicitationItem(item.request)
        if (mapped) yield mapped.event
        continue
      }
      if (item.kind === 'metrics') {
        recordRunMetrics(key, item.payload)
        // 恢复路径的 provider/model 已不可知；会话与 runID 仍能把行写对
        persistRunUsage(item, record.sessionID, null, null)
        continue
      }
      // 终态：恢复路径只补齐「这一轮已经结束」，不区分取消与正常结束
      yield { kind: 'finish', finishReason: item.stopReason, usage: {} }
      return
    }
    yield { kind: 'aborted', usage: {} }
  } catch (error) {
    if (error instanceof TurnFailure && error.code === 'stream_closed') {
      // 流自己断了：恢复场景下等同于「这一轮已不在进行」，别弹红块（但仍要留痕）
      reportCaught('agent.session.resume', error, 'warning')
      yield { kind: 'aborted', usage: {} }
      return
    }
    // 消息已经在状态机里带过归因（模型/网关、工具、授权、连接）
    const message = error instanceof Error ? error.message : String(error)
    yield { kind: 'error', message, usage: {} }
  } finally {
    controller.abort()
    signal?.removeEventListener('abort', forwardAbort)
  }
}

/** 压缩上下文：就是往同一线程发一条 `/compact`（仍走单飞路径）。 */

async function compactThreadSession(threadID: string): Promise<void> {
  const key = threadID.trim()
  if (!key) throw new Error('缺少会话 id，无法压缩上下文')
  // 这一轮还在跑：`/compact` 也是一轮 run，发出去会抢单飞（agentd 会中止正文那轮）
  if (sessionByThread.get(key)?.run) {
    throw new Error('这一轮还在跑，等它结束再压缩')
  }
  // 刷新 / 重开应用后内存表是空的，但库里存着上一轮的 ACP session id —— 得认（F-020）
  if (!hasThreadSession(key)) {
    throw new Error('当前对话尚无 goose session，请先发送一条消息后再压缩')
  }
  for await (const item of runThreadPrompt(key, {
    text: '/compact',
    workspaceID: null
  })) {
    if (item.kind === 'stop') return
  }
}

export {
  cancelThreadRun,
  compactThreadSession,
  resumeThreadRun,
  runThreadPrompt,
  startHostSubagentRun
}
