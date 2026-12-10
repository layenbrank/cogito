/**
 * 最小编排图：`START → goose → END`。
 *
 * 刻意**不含任何模型调用**：推理与工具都在 goose 里发生（唯一出网点仍是 gateway）。
 * 后续会在此扩成 `plan → worker → review → humanGate`，但每个节点仍然只是
 * 「开一个 goose 会话跑一轮」，不会自己连 LLM。
 *
 * 细节不在这里：
 * - `service/session.ts`：MCP / cwd 指纹、stale、重开
 * - `service/permissions.ts`：硬禁用 `never_allow`
 * - `service/turn.ts`：正文、工具轨迹、用量
 *
 * **会话复用是本节点的关键**：`sessionId` 进 state（因此进 checkpoint），第二轮不再
 * `session/new`。否则每轮都是全新会话，模型看不到上一轮说过什么 —— 这不是「体验降级」，
 * 而是多轮对话根本不成立。goose 重启后旧 sessionId 会失效，所以失败时重开一次。
 */

import { END, START, StateGraph } from '@langchain/langgraph'

import type { GooseAcpClient } from '@/goose/client'
import { BoundedKeySet, BoundedMap } from '@/infrastructure/bounded'
import {
  ACP_PROMPT_SET,
  ACP_SET_CONFIG,
  MAX_TRACKED_SESSIONS,
  PROMPT_APPEND,
  PROMPT_KEY,
  SESSION_MODE_ID
} from '@/graph/constant'
import { OrchestrationState } from '@/graph/schema'
import type { GooseGraphOptions, TurnResult } from '@/graph/schema'
import { syncHardDeny } from '@/graph/service/permissions'
import {
  canReuseGooseSession,
  fingerprintSession,
  isStaleSession,
  openGooseSession
} from '@/graph/service/session'
import { emitRunMetrics, hashText, runTurn } from '@/graph/service/turn'

function compileGooseGraph(options: GooseGraphOptions) {
  const { supervisor, checkpointer, approvals, elicitations, events, logEvent, metrics, onSession } =
    options
  const goosePathRoot = options.goosePathRoot ?? null
  const taskStore = options.tasks ?? null

  /**
   * 把任务状态追加到系统提示。
   *
   * 追加而不是替换：渲染结果带 `<task-state>` 围栏，安全段与项目约定仍在前面；
   * 状态一变哈希就变，`syncSystemText` 会自动重发（这正是我们要的）。
   */
  function withTaskState(systemText: string, threadID: string): string {
    if (!taskStore) return systemText
    const block = taskStore.render(threadID)
    return block ? `${systemText}\n\n${block}` : systemText
  }
  /**
   * sessionId → threadID：审批请求只带 sessionId，得靠这张表回到线程。
   *
   * 有界：goose 重启后旧 session 永远不会再被用到，`thread` 侧也有自己的上限。
   */
  const sessionThreads = new BoundedMap<string, string>(MAX_TRACKED_SESSIONS)

  /**
   * 每次拿到 client 都重新注册（goose 重启后 client 是新的）。
   * 同一个函数重复注册无副作用：它只读 `sessionThreads`。
   */
  function bindIncoming(client: GooseAcpClient): void {
    if (approvals) {
      client.onPermissionRequest(function (prompt) {
        const threadID = sessionThreads.get(prompt.sessionId)
        if (!threadID) {
          // 未经 `/threads/:id/runs` 建立的会话（或 agentd 重启后的旧会话）没有可回执的线程：
          // 不能把票据打上 sessionId 当 threadID —— 前端收不到、取消也结不掉。
          console.warn(`[agent] 审批请求来自未登记的 session（按取消处理）：${prompt.sessionId}`)
          return Promise.resolve(null)
        }
        return approvals.ask({
          threadID,
          sessionId: prompt.sessionId,
          toolCall: prompt.toolCall,
          options: prompt.options
        })
      })
    }
    if (elicitations) {
      client.onElicitationRequest(function (prompt) {
        const threadID = sessionThreads.get(prompt.sessionId)
        if (!threadID) {
          console.warn(`[agent] 追问请求来自未登记的 session（按 decline）：${prompt.sessionId}`)
          return Promise.resolve({ action: 'decline' as const })
        }
        return elicitations.ask({
          threadID,
          sessionId: prompt.sessionId,
          mode: prompt.mode,
          message: prompt.message,
          requestedSchema: prompt.requestedSchema,
          ...(prompt.url ? { url: prompt.url } : {})
        })
      })
    }
  }

  /** 设置本会话的权限档；空值不改（沿用 goose 当前档）。
   *
   * **不是** `session/set_mode`：goose 对那个方法宽容返回 `{}` 但不改状态（实测：
   * 设 approve 后 write 仍直接执行）。真正的开关在 `configOptions` 里的 `mode` 项。
   */
  async function syncSessionMode(
    client: GooseAcpClient,
    sessionId: string,
    mode: string
  ): Promise<void> {
    if (!mode) return
    await client.request(ACP_SET_CONFIG, {
      sessionId,
      configId: SESSION_MODE_ID,
      value: mode
    })
  }

  /**
   * sessionId → 上一次写进 goose 的系统提示摘要。
   *
   * 同一 thread 的不同轮次会带同一份 systemText（除非场景/项目约定变了），重复
   * `system-prompt/set` 只会白白把那一段前缀重新推一遍；更糟的是，若 goose 的 `append`
   * 语义是「追加」而不是「按 key 替换」，每轮重发会让系统提示单调变长。
   * 键是 sessionId：goose 重启后会话换了，缓存自然失效。
   */
  const appliedSystemPrompts = new BoundedMap<string, string>(MAX_TRACKED_SESSIONS)
  /** 已写过硬禁用的会话；淘汰后下一轮再发一次，约束本身是幂等的 */
  const syncedHardDeny = new BoundedKeySet(MAX_TRACKED_SESSIONS)

  /**
   * 把本轮的附加系统提示挂到会话上；失败不拦这一轮（软参数）。
   *
   * **内容没变就不重发**：这一段是请求最前面的前缀，重复推同一份内容除了浪费一次
   * ACP 往返，没有任何好处；内容变了才写，并且写完才记摘要（失败时下一轮会重试）。
   */
  async function syncSystemText(
    client: GooseAcpClient,
    sessionId: string,
    text: string
  ): Promise<void> {
    const body = text.trim()
    if (!body) return
    const digest = hashText(body)
    if (appliedSystemPrompts.get(sessionId) === digest) return
    try {
      await client.request(ACP_PROMPT_SET, {
        sessionId,
        mode: PROMPT_APPEND,
        key: PROMPT_KEY,
        text: body
      })
      appliedSystemPrompts.set(sessionId, digest)
    } catch (error) {
      console.warn(`[agent] 设置 system prompt 失败（本轮继续）：${String(error)}`)
    }
  }

  /** 图 config 里的 `thread_id`：直接 `graph.invoke` 时 state 没有这个字段 */
  function threadIDFromConfig(config: unknown): string {
    if (typeof config !== 'object' || config === null) return ''
    const configurable = (config as { configurable?: unknown }).configurable
    if (typeof configurable !== 'object' || configurable === null) return ''
    const value = (configurable as { thread_id?: unknown }).thread_id
    return typeof value === 'string' ? value : ''
  }

  /** 图 config 里的 `run_id`：事件归属用它打标（`/runs` 先发 202 再跑图） */
  function runIDFromConfig(config: unknown): string | undefined {
    if (typeof config !== 'object' || config === null) return undefined
    const configurable = (config as { configurable?: unknown }).configurable
    if (typeof configurable !== 'object' || configurable === null) return undefined
    const value = (configurable as { run_id?: unknown }).run_id
    return typeof value === 'string' && value ? value : undefined
  }

  async function gooseNode(
    state: typeof OrchestrationState.State,
    config?: unknown
  ): Promise<TurnResult> {
    const client = supervisor.client()
    if (!client) {
      throw new Error('goose 未就绪（/health 的 goose 字段可查状态）')
    }
    bindIncoming(client)
    const threadID = state.threadID || threadIDFromConfig(config)
    const runID = runIDFromConfig(config)
    const systemText = withTaskState(state.systemText, threadID)
    const fingerprint = fingerprintSession(state.cwd, state.mcpServers)

    async function prepareSession(active: GooseAcpClient, sessionId: string): Promise<void> {
      await syncSessionMode(active, sessionId, state.mode)
      await syncHardDeny({
        client: active,
        sessionId,
        synced: syncedHardDeny,
        threadID: sessionThreads.get(sessionId),
        logEvent
      })
      await syncSystemText(active, sessionId, systemText)
    }

    async function finishTurn(
      active: GooseAcpClient,
      sessionId: string,
      mcpFingerprint: string
    ): Promise<TurnResult> {
      const turn = await runTurn({
        client: active,
        sessionId,
        prompt: state.prompt,
        threadID,
        runID,
        events,
        logEvent,
        metrics
      })
      emitRunMetrics({
        threadID,
        runID,
        sessionId,
        systemText,
        prompt: state.prompt,
        turn,
        goosePathRoot,
        events,
        logEvent
      })
      return { reply: turn.reply, sessionId, mcpFingerprint }
    }

    // 会话能复用，前提是**工具面配置没变**。桥地址是内核随机端口，app 重启就换一个；
    // 复用旧会话不会重挂 MCP，于是 `cogito-mcp` 仍去连旧端口 —— 表现是本地工具面整体
    // 消失（只有 `cogito_ping`），并且要等用户重启会话才恢复。指纹不同就重开一个会话。
    if (
      canReuseGooseSession({
        sessionId: state.sessionId,
        storedFingerprint: state.mcpFingerprint,
        nextFingerprint: fingerprint
      })
    ) {
      try {
        await prepareSession(client, state.sessionId)
        onSession?.(threadID, state.sessionId)
        return await finishTurn(client, state.sessionId, state.mcpFingerprint)
      } catch (error) {
        // goose 重启会让旧 session 消失：重开一次比把错误抛给用户更有用
        if (!isStaleSession(error)) throw error
      }
    }

    const opened = await openGooseSession({
      client,
      cwd: state.cwd,
      mcpServers: state.mcpServers
    })
    sessionThreads.set(opened.sessionId, threadID)
    onSession?.(threadID, opened.sessionId)
    await prepareSession(client, opened.sessionId)
    return finishTurn(client, opened.sessionId, opened.mcpFingerprint)
  }

  const builder = new StateGraph(OrchestrationState)
    .addNode('goose', gooseNode)
    .addEdge(START, 'goose')
    .addEdge('goose', END)

  // 没有 saver 时 `/threads/:id/state` 与 resume 都不可用，所以生产路径必须传
  return checkpointer ? builder.compile({ checkpointer }) : builder.compile()
}

export { OrchestrationState, compileGooseGraph }
export type { GooseGraphOptions, GooseSupervisorPort } from '@/graph/schema'
