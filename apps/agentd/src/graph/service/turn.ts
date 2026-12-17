/**
 * 一轮 goose 在节点里能看见的东西：正文、工具轨迹、用量。
 *
 * 推理与工具仍在 goose 里发生。这里只聚合 `session/update`，并在回合结束时
 * 打一条 `run.metrics`（日志 + 事件流）。
 */

import { createHash } from 'node:crypto'

import { parseAcpStreamEvent } from '@cogito/agent-runtime/acp'
import type { AcpStreamContext } from '@cogito/agent-runtime/acp'

import {
  EVENT_LOOP_GUARD,
  EVENT_RUN_METRICS,
  EVENT_TOOL_COMPLETED,
  EVENT_TOOL_FAILED,
  HASH_HEX_LENGTH,
  MAX_TOOL_CALLS
} from '@/graph/constant'
import { toErrorExcerpt } from '@/domain/failure'
import { readTurnUsage } from '@/goose/usage-ledger'
import type { RunMetricsInput, RunTurnInput, TextChunk, TurnRunResult } from '@/graph/schema'

function collectText(chunks: TextChunk[]): string {
  return chunks
    .map(function (chunk) {
      return chunk.type === 'text' && typeof chunk.text === 'string' ? chunk.text : ''
    })
    .join('')
}

/**
 * 前缀指纹：用来判断「这一轮的系统提示与上一轮是否逐字节一致」。
 *
 * DeepSeek 的磁盘缓存按**从开头逐字节相同的前缀**命中，只要 system 里有一个字符变了，
 * 变化点之后全部按未命中计费。这里只存若干位十六进制摘要，不存全文。
 */
function hashText(text: string): string {
  return createHash('sha1').update(text).digest('hex').slice(0, HASH_HEX_LENGTH)
}

/** 工具名：与客户端同一口径（`name` → `title` → 占位），日志与工具卡才对得上 */
function findToolTraceName(record: Record<string, unknown>): string {
  const name = typeof record.name === 'string' ? record.name.trim() : ''
  if (name) return name
  const title = typeof record.title === 'string' ? record.title.trim() : ''
  return title || 'tool'
}

/**
 * 失败原因摘录：客户端有完整格式化，这里只要「够 grep 的一行」。
 *
 * 形状来自 ACP：结构化结果在 `rawOutput`，展示块在 `content`（可能多块）。
 * 都没有就返回 undefined —— 不拿空串冒充「有原因」。
 */
function findToolErrorExcerpt(record: Record<string, unknown>): string | undefined {
  const raw = record.rawOutput
  if (typeof raw === 'string' && raw.trim()) return toErrorExcerpt(raw)
  if (Array.isArray(record.content)) {
    const parts: string[] = []
    for (const block of record.content) {
      if (!block || typeof block !== 'object') continue
      const item = block as { text?: unknown; content?: unknown }
      if (typeof item.text === 'string' && item.text.trim()) parts.push(item.text)
      else if (typeof item.content === 'string' && item.content.trim()) parts.push(item.content)
    }
    if (parts.length > 0) return toErrorExcerpt(parts.join('\n'))
  }
  if (raw !== undefined && raw !== null) {
    try {
      return toErrorExcerpt(JSON.stringify(raw))
    } catch (error) {
      console.debug(`[agent] 工具错误摘录无法序列化：${String(error)}`)
      return undefined
    }
  }
  return undefined
}

/**
 * 在一个已知 session 上跑一轮：
 * - 每条 `session/update` 原样发到事件流（前端靠它渲染正文与工具卡）；
 * - 同时只聚合 `agent_message_chunk` 的正文（写回 state，供 `/state` 与审计用）。
 */
async function runTurn(input: RunTurnInput): Promise<TurnRunResult> {
  const { client, sessionId, prompt, threadID, runID, events, logEvent, metrics } = input
  const chunks: TextChunk[] = []
  const startedAt = Date.now()
  let toolCalls = 0
  let toolResultBytes = 0
  /** ACP → 规范 `AgentEvent`：唯一转换点在宿主；前端不再解析 ACP（旧 `update` 帧保留兼容） */
  const canonicalContext: AcpStreamContext = {
    blockID: function (messageId, kind) {
      return messageId ? `${kind}:${messageId}` : `${kind}:run`
    },
    onContextUsage: function (usage) {
      events?.emit(
        threadID,
        'event',
        { kind: 'context-usage', used: usage.used, size: usage.size },
        runID
      )
    }
  }
  /**
   * 工具调用的开始时刻，按 `toolCallId` 对账。
   *
   * `tool_call_update` 只带终态与 id，不带开始时间：不在这里记，日志里就没有耗时，
   * 「工具慢」和「模型慢」又会混成一团。
   */
  const pendingToolCalls = new Map<string, { name: string; startedAt: number }>()
  const unsubscribe = client.onSessionUpdate(function (updatedSessionId, update) {
    if (updatedSessionId !== sessionId) return
    if (typeof update !== 'object' || update === null) return
    // 事件流是**原始形状**（旧客户端/extension 兼容）：前端的旧 ACP 解析器按 session/update 字段读
    // runID 必须带：`session/update` 是按 sessionId 广播的，不标记归属时，
    // 上一轮的尾巴会在新一轮的订阅里冒充新内容（刷新后还会被重放一遍）。
    events?.emit(threadID, 'update', update, runID)
    const canonical = parseAcpStreamEvent(
      update as Parameters<typeof parseAcpStreamEvent>[0],
      canonicalContext
    )
    if (canonical) events?.emit(threadID, 'event', canonical, runID)
    const record = update as Record<string, unknown>

    // 工具卡在 goose 内部跑：成败只有这条流看得见，不记下来事后无从对账
    if (record.sessionUpdate === 'tool_call') {
      const toolCallId = typeof record.toolCallId === 'string' ? record.toolCallId : ''
      toolCalls += 1
      if (toolCalls > MAX_TOOL_CALLS) {
        logEvent?.(EVENT_LOOP_GUARD, {
          threadID,
          runID,
          gooseSessionId: sessionId,
          toolCalls
        })
        // 只取消一次：后续工具调用还可能继续到达，重复 cancel 没有意义
        if (toolCalls === MAX_TOOL_CALLS + 1) {
          void client.cancel(sessionId).catch(function (error: unknown) {
            console.debug(`[agent] 取消失控回合失败（goose 已退出）：${String(error)}`)
          })
        }
      }
      if (toolCallId) {
        pendingToolCalls.set(toolCallId, {
          name: findToolTraceName(record),
          startedAt: Date.now()
        })
      }
      return
    }

    if (record.sessionUpdate === 'tool_call_update') {
      // 中间态（in_progress）不记：一轮里几十条，日志会被进度刷满
      if (record.status !== 'completed' && record.status !== 'failed') return
      // 终态负载近似「这一轮有多少字节回了模型」：不包含中间进度，口径稳定可比较
      toolResultBytes += Buffer.byteLength(JSON.stringify(update), 'utf8')
      const toolCallId = typeof record.toolCallId === 'string' ? record.toolCallId : ''
      const started = toolCallId ? pendingToolCalls.get(toolCallId) : undefined
      if (toolCallId) pendingToolCalls.delete(toolCallId)
      const fields = {
        threadID,
        gooseSessionId: sessionId,
        tool: started?.name ?? findToolTraceName(record),
        toolCallId,
        durationMs: started ? Date.now() - started.startedAt : undefined
      }
      if (record.status === 'failed') {
        metrics?.inc('tools.failed')
        logEvent?.(EVENT_TOOL_FAILED, { ...fields, error: findToolErrorExcerpt(record) })
      } else {
        metrics?.inc('tools.completed')
        logEvent?.(EVENT_TOOL_COMPLETED, fields)
      }
      return
    }

    if (record.sessionUpdate !== 'agent_message_chunk') return
    const content = record.content
    if (typeof content === 'object' && content !== null) {
      chunks.push(content as TextChunk)
    }
  })

  try {
    await client.prompt(sessionId, prompt)
  } catch (error) {
    // 本地放弃（超时 / 抛错）不等于 goose 停了：不发 `session/cancel` 就会留下
    // 孤儿回合 —— 它继续产出事件，下一次 prompt 还会因为「同一 session 已有活跃轮」
    // 撞上 `-32602 Invalid params`。
    try {
      await client.cancel(sessionId)
    } catch (cancelError) {
      console.debug(`[agent] 取消失败回合失败（goose 已退出）：${String(cancelError)}`)
    }
    throw error
  } finally {
    unsubscribe()
  }
  return {
    reply: collectText(chunks),
    toolCalls,
    toolResultBytes,
    durationMs: Date.now() - startedAt,
    startedAtMs: startedAt
  }
}

/**
 * 每轮结束时的成本画像：日志一行（`AGENTD_EVENT run.metrics`）+ 一条 `metrics` 事件。
 *
 * 为什么用事件而不是只写日志：客户端要能在「上下文/用量」面板里把「前缀是否稳定」
 * 与「工具输出碎了多少」展示出来；日志只服务开发期排障。
 */
function emitRunMetrics(input: RunMetricsInput): void {
  const { threadID, runID, sessionId, systemText, prompt, turn, goosePathRoot, events, logEvent } =
    input
  // 真实 input/output/cache 只能从 goose 的用量账本里拿（ACP 只给 used/size）；
  // 拿不到时 usage 为 null，而不是编一组 0 混淆「没上报」与「真为 0」。
  const usage = readTurnUsage({ pathRoot: goosePathRoot, sessionId, sinceMs: turn.startedAtMs })
  const metricsPayload = {
    systemTextBytes: Buffer.byteLength(systemText, 'utf8'),
    systemTextHash: hashText(systemText),
    promptBytes: Buffer.byteLength(prompt, 'utf8'),
    replyBytes: Buffer.byteLength(turn.reply, 'utf8'),
    toolCalls: turn.toolCalls,
    toolResultBytes: turn.toolResultBytes,
    turnMs: turn.durationMs,
    usage
  }
  logEvent?.(EVENT_RUN_METRICS, {
    threadID,
    runID,
    gooseSessionId: sessionId,
    ...metricsPayload
  })
  events?.emit(threadID, 'metrics', metricsPayload, runID)
}

export { collectText, emitRunMetrics, hashText, runTurn }
