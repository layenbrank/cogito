/**
 * 把一轮消息收成发给 goose 的文本和系统提示。
 */
import type { ChatImage, ChatRunInput, ChatRunMessage } from '@cogito/chat/ports'

import { appendModeGuidance, resolveRunMode } from '@/features/agent/mode'
import { findActiveScenario } from '@/features/agent/model/active-scenario'
import { buildPromptContext } from '@/features/agent/model/prompt-context'
import { buildSystemPrompt } from '@/features/agent/model/prompt-project'
import { collectWikiContextSegment } from '@/features/agent/model/prompts'
import type { ScenarioKey } from '@/features/agent/model/scenarios'
import { isPlanExecuteIntent } from '@/features/agent/plan-execute'
import { commitPlanExecute } from '@/features/agent/port/model/service/side-effects'
import type { AgentRunHost, ModelPortOverrides } from '@/features/agent/port/model/schema'
import type { AgentMode } from '@/features/persist'

interface AssembledRun {
  text: string
  systemText: string
  runMode: AgentMode
  scenario: ScenarioKey | null
  isPlanModeRun: boolean
}

interface PromptError {
  error: string
}

/** 本轮要发的文本：最后一条用户消息；system 走 goose 的 system-prompt 扩展位 */
function parseRunMessages(messages: readonly ChatRunMessage[]): {
  text: string
  systemText?: string
  attachments: readonly string[]
} {
  let text = ''
  let systemText: string | undefined
  let attachments: readonly string[] = []
  for (const message of messages) {
    if (message.role === 'system' && !systemText && message.content.trim()) {
      systemText = message.content
      continue
    }
    if (message.role === 'user') {
      if (message.content.trim()) text = message.content
      if (message.attachments && message.attachments.length > 0) attachments = message.attachments
    }
  }
  return systemText ? { text, systemText, attachments } : { text, attachments }
}

/** 把 @ 附件名单内联进 prompt，避免静默丢弃（goose ACP 本轮只收文本块） */
function appendAttachments(text: string, attachments: readonly string[]): string {
  if (attachments.length === 0) return text
  const list = attachments
    .map(function (path) {
      return `- ${path}`
    })
    .join('\n')
  const note = `（用户引用了以下文件，请结合工作区读取内容：\n${list}）`
  return text.trim() ? `${text}\n\n${note}` : note
}

/**
 * 图片：goose ACP 的 prompt 只收文本块，图片暂按「附件名单」提示模型去找文件。
 * 这不是最终形态（PR5 会带上真正的多模态块），但比静默丢掉用户贴的图要好。
 */
function appendImages(text: string, images: readonly ChatImage[] | undefined): string {
  if (!images || images.length === 0) return text
  return `${text}\n\n（用户随消息附带了 ${images.length} 张图片，当前链路尚未支持直接读图）`
}

async function assembleRunPrompt(
  input: ChatRunInput,
  host: AgentRunHost,
  overrides: ModelPortOverrides
): Promise<AssembledRun | PromptError> {
  const parsed = parseRunMessages(input.messages)
  const visibleText = appendImages(
    appendAttachments(parsed.text, parsed.attachments),
    input.messages.at(-1)?.images
  )
  const text = overrides.findUserText ? overrides.findUserText(input, visibleText) : visibleText
  if (!text.trim()) {
    // 不能静默 finish：空文本曾经表现为「助手消息一出现就完成」，看起来像模型秒答。
    return {
      error:
        '这次没有可发送的文本：本轮用户消息为空（可能只带了未能内联的附件）。请补一句具体要求后重试。'
    }
  }

  // 场景系统提示：消息里已有 system 优先；否则按当前工作场景注入
  // Agent「计划」模式与 Scenario「日程 plan」互斥：前者要 Markdown 方案，后者要日历 JSON ——
  // 同时叠加会导致右栏计划常空，故计划模式下把日历场景降级为 general 基座。
  const activeScenario = findActiveScenario()
  // 本轮的模式**认消息快照**：重新生成复现「当初那一次」的选择，而不是现在选中的那个；
  // 老数据（没有快照）才回落会话偏好 —— 顺序由 `resolveRunMode` 固定。
  let runMode = resolveRunMode(input.messages)
  // 人还停在计划档、但这句话是要动手：先离开只读再组提示词。
  // 不切的话系统提示仍是「只写计划」，写工具也会被拒，这一轮会直接停。
  if (runMode === 'plan' && isPlanExecuteIntent(text)) {
    runMode = 'agent'
    await commitPlanExecute(host.threadID)
  }
  const promptScenario: ScenarioKey =
    runMode === 'plan' && activeScenario === 'plan' ? 'general' : activeScenario
  const baseSystemText =
    overrides.findSystemText?.(input) ??
    (parsed.systemText?.trim() || (await buildSystemPrompt(promptScenario, buildPromptContext())))
  // 知识库场景：把本库说明书（purpose/schema/overview）随系统提示一起给出。
  // 只在 knowledge 场景注入，避免其它场景被几千字 schema 拖慢、带偏。
  const wikiSegment = promptScenario === 'knowledge' ? await collectWikiContextSegment() : null
  const systemText = appendModeGuidance(
    wikiSegment ? `${baseSystemText}\n\n${wikiSegment}` : baseSystemText,
    runMode
  )
  // directive 场景要把助手正文攒起来，收尾时抽 JSON 落成草稿（不落 corex.db）
  // Agent 计划模式跳过 Scenario plan 的日历 JSON 收尾
  const scenario: ScenarioKey | null = overrides.onFinish
    ? null
    : runMode === 'plan' && activeScenario === 'plan'
      ? null
      : activeScenario
  return { text, systemText, runMode, scenario, isPlanModeRun: runMode === 'plan' }
}

export { assembleRunPrompt }
export type { AssembledRun, PromptError }
