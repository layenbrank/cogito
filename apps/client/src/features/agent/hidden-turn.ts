/**
 * 隐藏执行轮：**不发可见 user 消息**地跑一轮。
 *
 * 为什么需要它：「点开始执行」现在的做法是把整份计划 `composer.setText()` 再 `send()`，
 * 于是对话里凭空多出一条几千字的用户气泡（目标模式的每轮续跑同理）。用户要的是
 * 「点按钮 → 看到助手开始干活」，而不是「点按钮 → 我发了一大段话」。
 *
 * 做法：
 * 1. 往历史里写一条 **`metadata.custom.hidden = true` 的 user 行** —— 它是模型的真实输入，
 *    也是「重新生成 / 编辑」能复现这一次的凭据（渲染层把它过滤掉，用户看不到气泡）；
 * 2. 用 `ensureBackgroundTurn` + `runThreadPrompt` 跑后台轮（与目标续跑同一条链路，
 *    detach 不取消、刷新能恢复）；
 * 3. 审批 / 追问**不自动答复**：这一轮用户在电脑旁，事件照常进事件流交给 UI。
 *
 * 调用方（`plan-execute-session` / `goal-auto-advance`）通常紧接着调
 * `aui.threads.reloadMainThread()`：`history.load()` 看到「有后台轮在跑」→ `unstable_resume`
 * → 界面上就能流式看到这一轮。
 */
import type { ChatStreamEvent } from '@cogito/chat/ports'
import { LOCAL_FORMAT } from '@cogito/chat/adapters/thread-history'
import { v4 as UUIDV4 } from 'uuid'

import {
  abortBackgroundTurn,
  ensureBackgroundTurn,
  hasRunningBackgroundTurn,
  onBackgroundTurnFinished
} from '@/features/agent/acp/background-turn'
import { findAgentHistoryPort } from '@/features/agent/acp/agent-history-port'
import { parseAcpStreamEvent, type AcpStreamContext } from '@/features/agent/acp/stream'
import { readRunTerminal, type RunTerminal } from '@/features/agent/acp/run-terminal'
import {
  runThreadPrompt,
  type ThreadRunItem
} from '@/features/agent/port/session'
import { appendModeGuidance } from '@/features/agent/mode'
import { buildPromptContext } from '@/features/agent/context/prompt-context'
import { buildSystemPrompt, findAgentCwd } from '@/features/agent/model/prompt-project'
import type { ScenarioKey } from '@/features/agent/model/scenarios'
import type { AgentMode } from '@/features/persist'

/** 隐藏 user 行的标记：渲染层据此不画气泡；模型输入不受影响 */
const HIDDEN_MESSAGE_FLAG = 'hidden'

interface HiddenTurnInput {
  threadID: string
  /** 真正发给模型的指令（计划全文 / 单步指令 / 续跑指令） */
  text: string
  agentMode: AgentMode
  /** 覆盖系统提示；不传则按场景 + 模式引导自动拼 */
  systemText?: string
  /** 场景：后台轮次不能读全局当前场景 */
  scenario?: ScenarioKey
  workspaceID?: string | null
  providerID?: string
  modelID?: string
  /** 这一轮结束（finish / aborted / error）时回调：步骤队列靠它推进 */
  onTerminal?: (kind: RunTerminal) => void
}

/**
 * 写一条隐藏的 user 行（模型的真实输入）。
 *
 * parent 取当前最后一条消息：保持单链，`persistOrphanTurn` 也能把助手挂回它下面。
 * 历史端口没绑（极少：runtime 还没建）时跳过 —— 这一轮仍会跑，只是刷新后少一条 prompt。
 */
async function appendHiddenUserMessage(threadID: string, text: string): Promise<void> {
  const port = findAgentHistoryPort()
  if (!port) {
    console.warn('[agent/hidden-turn] 历史端口未绑定，跳过隐藏 prompt 落库:', threadID)
    return
  }
  try {
    const rows = await port.findMessages({ threadID })
    const parentID = rows.length > 0 ? rows[rows.length - 1].id : null
    await port.appendMessage({
      threadID,
      id: UUIDV4(),
      parentID,
      format: LOCAL_FORMAT,
      content: JSON.stringify({
        role: 'user',
        content: [{ type: 'text', text }],
        createdAt: new Date().toISOString(),
        metadata: { custom: { [HIDDEN_MESSAGE_FLAG]: true } }
      })
    })
  } catch (error) {
    console.warn('[agent/hidden-turn] 写隐藏 prompt 失败（本轮继续）:', error)
  }
}

async function buildHiddenSystemText(input: HiddenTurnInput): Promise<string> {
  if (input.systemText?.trim()) return input.systemText.trim()
  const scenario = input.scenario ?? 'general'
  const base = await buildSystemPrompt(scenario, buildPromptContext(), {
    cwd: findAgentCwd(input.workspaceID ?? null)
  })
  // 模式引导必须显式拼：后台线程不在前台，`appendModeGuidance` 读全局会拿错模式
  return appendModeGuidance(base, input.agentMode)
}

/** 会话级的终态回调：回合**落库之后**才触发（步骤队列靠它派下一步） */
const terminalHooks = new Map<string, { token: string; callback: (kind: RunTerminal) => void }>()

// 全局只注册一次：`onBackgroundTurnFinished` 在泵完成「落历史 → 清标记」之后才跑，
// 所以这里读到的终态与历史都是最终的（不会抢在终态写入前派发下一步）。
onBackgroundTurnFinished(function (turn) {
  const entry = terminalHooks.get(turn.threadID)
  if (!entry) return
  terminalHooks.delete(turn.threadID)
  entry.callback(readRunTerminal(turn.threadID) ?? 'error')
})
function toStreamEvent(item: ThreadRunItem): ChatStreamEvent | null {
  if (item.kind === 'approval' || item.kind === 'elicitation' || item.kind === 'event') {
    return item.event
  }
  return null
}

/**
 * 起一轮隐藏执行。
 *
 * 返回是否真的开跑（同一会话已有后台轮时先把它收掉，与目标续跑同口径）。
 *
 * 审批**不替用户拍板**：事件已经写进后台缓冲，UI 通过 `followBackgroundTurn` 能收到并弹卡；
 * 后台自动放行是 `goal-continue` 那种「用户不在场」场景的选择，不适用于这里。
 */
async function startHiddenTurn(input: HiddenTurnInput): Promise<boolean> {
  const threadID = input.threadID.trim()
  const text = input.text.trim()
  if (!threadID || !text) return false

  if (hasRunningBackgroundTurn(threadID)) {
    await abortBackgroundTurn(threadID)
  }

  const systemText = await buildHiddenSystemText(input)
  await appendHiddenUserMessage(threadID, text)

  const context: AcpStreamContext = {
    blockID: function (messageId, kind) {
      return messageId ? `${kind}:${messageId}` : `${kind}:step`
    }
  }

  // 登记终态回调：句柄在回合**落库之后**才被调用（见上方全局钩子）
  const token = UUIDV4()
  if (input.onTerminal) {
    terminalHooks.set(threadID, { token, callback: input.onTerminal })
  }

  try {
    await ensureBackgroundTurn(threadID, async function* (signal) {
      try {
        for await (const item of runThreadPrompt(threadID, {
          text,
          systemText,
          workspaceID: input.workspaceID ?? null,
          ...(input.providerID ? { providerID: input.providerID } : {}),
          ...(input.modelID ? { modelID: input.modelID } : {}),
          // 提示词、goose 会话档与审批策略认同一个模式
          agentMode: input.agentMode,
          signal
        })) {
          if (item.kind === 'update') {
            const event = parseAcpStreamEvent(item.update, context)
            if (event) yield event
            continue
          }
          if (item.kind === 'replay') {
            const event = parseAcpStreamEvent(item.update, { ...context, replace: true })
            if (event) yield event
            continue
          }
          const event = toStreamEvent(item)
          if (event) {
            yield event
            continue
          }
          if (item.kind === 'stop') {
            const aborted = item.stopReason === 'cancelled'
            yield aborted
              ? { kind: 'aborted', usage: {} }
              : { kind: 'finish', finishReason: item.stopReason, usage: {} }
            return
          }
        }
        // 流自然结束但没有 stop：按完成处理（与后台泵的兜底一致，由它再合成终态）
      } catch (error) {
        console.warn('[agent/hidden-turn] 回合异常:', threadID, error)
        yield {
          kind: 'error',
          message: error instanceof Error ? error.message : String(error),
          usage: {}
        }
      }
    })
  } catch (error) {
    if (terminalHooks.get(threadID)?.token === token) terminalHooks.delete(threadID)
    throw error
  }

  return true
}

/** 会话上是否有一轮隐藏执行在跑（步骤队列据此避免双发） */
function hasHiddenTurn(threadID: string): boolean {
  return hasRunningBackgroundTurn(threadID)
}

export { HIDDEN_MESSAGE_FLAG, appendHiddenUserMessage, hasHiddenTurn, startHiddenTurn }
export type { HiddenTurnInput }
