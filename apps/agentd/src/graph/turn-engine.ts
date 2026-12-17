/**
 * 单轮 goose 执行引擎：会话准备、权限/系统提示同步、事件流与用量采集。
 *
 * 不依赖 LangGraph；外层工作流图只负责在节点里调用 `run`，因此单轮执行可以脱离
 * checkpointer 独立演进。
 */

import type { ApprovalPolicyContext } from '@cogito/agent-protocol/policy'
import { parseAcpApprovalRequest, parseAcpElicitationRequest } from '@cogito/agent-runtime/acp'

import type { GooseAcpClient } from '@/goose/client'
import { decideHostPermission } from '@/application/gates/permission-policy'
import { BoundedKeySet, BoundedMap } from '@/domain/bounded'
import {
  ACP_PROMPT_SET,
  ACP_SET_CONFIG,
  MAX_TRACKED_SESSIONS,
  PROMPT_APPEND,
  PROMPT_KEY,
  SESSION_MODE_ID
} from '@/graph/constant'
import type { GooseGraphOptions, TurnResult } from '@/graph/schema'
import { syncHardDeny } from '@/graph/service/permissions'
import {
  canReuseGooseSession,
  fingerprintSession,
  isStaleSession,
  openGooseSession
} from '@/graph/service/session'
import { emitRunMetrics, hashText, runTurn } from '@/graph/service/turn'

interface TurnEngineInput {
  threadID: string
  runID?: string
  cwd: string
  mcpServers: readonly unknown[]
  prompt: string
  systemText: string
  mode: string
  policy: ApprovalPolicyContext | null
  sessionID: string
  mcpFingerprint: string
}

class TurnEngine {
  private readonly options: GooseGraphOptions
  private readonly goosePathRoot: string | null
  private readonly taskStore: GooseGraphOptions['tasks'] | null
  private readonly sessionThreads = new BoundedMap<string, string>(MAX_TRACKED_SESSIONS)
  private readonly sessionPolicies = new BoundedMap<string, ApprovalPolicyContext | null>(
    MAX_TRACKED_SESSIONS
  )
  private readonly appliedSystemPrompts = new BoundedMap<string, string>(MAX_TRACKED_SESSIONS)
  private readonly syncedHardDeny = new BoundedKeySet(MAX_TRACKED_SESSIONS)

  constructor(options: GooseGraphOptions) {
    this.options = options
    this.goosePathRoot = options.goosePathRoot ?? null
    this.taskStore = options.tasks ?? null
  }

  private withTaskState(systemText: string, threadID: string): string {
    if (!this.taskStore) return systemText
    const block = this.taskStore.render(threadID)
    return block ? `${systemText}\n\n${block}` : systemText
  }

  private bindIncoming(client: GooseAcpClient): void {
    const { approvals, elicitations } = this.options
    const sessionThreads = this.sessionThreads
    const sessionPolicies = this.sessionPolicies
    if (approvals) {
      client.onPermissionRequest(function (prompt) {
        const sessionID = prompt.sessionId
        const threadID = sessionThreads.get(sessionID)
        if (!threadID) {
          console.warn(`[agent] 审批请求来自未登记的 session（按取消处理）：${sessionID}`)
          return Promise.resolve(null)
        }
        const policy = sessionPolicies.get(sessionID) ?? null
        const hostDecision = decideHostPermission({
          policy,
          toolCall: prompt.toolCall,
          options: prompt.options
        })
        if (hostDecision) {
          if (hostDecision.kind === 'allow' || hostDecision.kind === 'deny') {
            return Promise.resolve({ optionId: hostDecision.optionId })
          }
          if (hostDecision.kind === 'cancel') return Promise.resolve(null)
        }
        return approvals.ask({
          threadID,
          sessionId: sessionID,
          toolCall: prompt.toolCall,
          options: prompt.options,
          event: parseAcpApprovalRequest({
            sessionId: sessionID,
            toolCall: prompt.toolCall,
            options: prompt.options
          } as unknown as Parameters<typeof parseAcpApprovalRequest>[0])
        })
      })
    }
    if (elicitations) {
      client.onElicitationRequest(function (prompt) {
        const sessionID = prompt.sessionId
        const threadID = sessionThreads.get(sessionID)
        if (!threadID) {
          console.warn(`[agent] 追问请求来自未登记的 session（按 decline）：${sessionID}`)
          return Promise.resolve({ action: 'decline' as const })
        }
        const parsed = parseAcpElicitationRequest({
          mode: prompt.mode,
          sessionId: sessionID,
          message: prompt.message,
          requestedSchema: prompt.requestedSchema
        } as unknown as Parameters<typeof parseAcpElicitationRequest>[0])
        return elicitations.ask({
          threadID,
          sessionId: sessionID,
          mode: prompt.mode,
          message: prompt.message,
          requestedSchema: prompt.requestedSchema,
          ...(prompt.url ? { url: prompt.url } : {}),
          ...(parsed
            ? {
                event: {
                  kind: 'elicitation-request' as const,
                  elicitationId: '',
                  schema: parsed.schema,
                  ...(parsed.prompt ? { prompt: parsed.prompt } : {})
                }
              }
            : {})
        })
      })
    }
  }

  private async syncSessionMode(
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

  private async syncSystemText(
    client: GooseAcpClient,
    sessionId: string,
    text: string
  ): Promise<void> {
    const body = text.trim()
    if (!body) return
    const digest = hashText(body)
    if (this.appliedSystemPrompts.get(sessionId) === digest) return
    try {
      await client.request(ACP_PROMPT_SET, {
        sessionId,
        mode: PROMPT_APPEND,
        key: PROMPT_KEY,
        text: body
      })
      this.appliedSystemPrompts.set(sessionId, digest)
    } catch (error) {
      console.warn(`[agent] 设置 system prompt 失败（本轮继续）：${String(error)}`)
    }
  }

  async run(input: TurnEngineInput): Promise<TurnResult> {
    const { supervisor, events, logEvent, metrics, onSession } = this.options
    const client = supervisor.client()
    if (!client) {
      throw new Error('goose 未就绪（/health 的 goose 字段可查状态）')
    }
    this.bindIncoming(client)
    const threadID = input.threadID
    const runID = input.runID
    const systemText = this.withTaskState(input.systemText, threadID)
    const fingerprint = fingerprintSession(input.cwd, input.mcpServers)

    const prepareSession = async (active: GooseAcpClient, sessionID: string): Promise<void> => {
      this.sessionThreads.set(sessionID, threadID)
      // 目标轮等宿主自驱轮次不重复携带 policy：沿用同一 goose 会话上一次 run 的上下文
      this.sessionPolicies.set(
        sessionID,
        input.policy ?? this.sessionPolicies.get(sessionID) ?? null
      )
      await this.syncSessionMode(active, sessionID, input.mode)
      await syncHardDeny({
        client: active,
        sessionId: sessionID,
        synced: this.syncedHardDeny,
        threadID: this.sessionThreads.get(sessionID),
        logEvent
      })
      await this.syncSystemText(active, sessionID, systemText)
    }

    const finishTurn = async (
      active: GooseAcpClient,
      sessionID: string,
      mcpFingerprint: string
    ): Promise<TurnResult> => {
      const turn = await runTurn({
        client: active,
        sessionId: sessionID,
        prompt: input.prompt,
        threadID,
        runID,
        events,
        logEvent,
        metrics
      })
      emitRunMetrics({
        threadID,
        runID,
        sessionId: sessionID,
        systemText,
        prompt: input.prompt,
        turn,
        goosePathRoot: this.goosePathRoot,
        events,
        logEvent
      })
      return { reply: turn.reply, sessionID, mcpFingerprint }
    }

    if (
      canReuseGooseSession({
        sessionId: input.sessionID,
        storedFingerprint: input.mcpFingerprint,
        nextFingerprint: fingerprint
      })
    ) {
      try {
        await prepareSession(client, input.sessionID)
        onSession?.(threadID, input.sessionID)
        return await finishTurn(client, input.sessionID, input.mcpFingerprint)
      } catch (error) {
        if (!isStaleSession(error)) throw error
      }
    }

    const opened = await openGooseSession({
      client,
      cwd: input.cwd,
      mcpServers: input.mcpServers
    })
    this.sessionThreads.set(opened.sessionId, threadID)
    onSession?.(threadID, opened.sessionId)
    await prepareSession(client, opened.sessionId)
    return finishTurn(client, opened.sessionId, opened.mcpFingerprint)
  }
}

export { TurnEngine }
export type { TurnEngineInput }
