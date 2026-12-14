/**
 * 工具卡 → assistant-ui 的 ToolCallState（含惰性 diff 拉取）。
 */

import type { } from '@cogito/design/assistant/timeline-state'
import type { ToolCallState } from '@cogito/design/assistant/tool-call-state'
import type { ToolCallMessagePartProps } from '@assistant-ui/react'
import { normalizeToolOutput } from '../tool-output'

import { parseToolOutputText } from './shared'
import { SPECIAL_KINDS, findBaseVariant, findToolFamily } from './family'
import { parseSpecialKind } from './tree'
import type { ParsedToolCard, SpecialParseContext } from './tree'
import { RENDER_TEXT_MAX_CHARS } from './diff'

export function parseToolCard(toolName: string, args: unknown, result: unknown): ParsedToolCard {
  const text = parseToolOutputText(result)
  const base = findBaseVariant(toolName)
  if (!text && result === undefined) {
    return { text: '', special: null, variant: base }
  }

  const family = findToolFamily(toolName)
  const context: SpecialParseContext = { text, toolName, args, result }
  if (SPECIAL_KINDS[family].length > 0) {
    const special = parseSpecialKind(context)
    if (special) return { text, special, variant: special.kind }
  }
  return { text, special: null, variant: base }
}

export async function parseToolCardAsync(
  toolName: string,
  args: unknown,
  result: unknown
): Promise<ParsedToolCard> {
  const rawText = await normalizeToolOutput(result)
  // 特殊类型（diff / 截图 / 终端）要用全文解析，否则会把 diff 截断成半个补丁
  const displayText =
    rawText.length > RENDER_TEXT_MAX_CHARS
      ? `${rawText.slice(0, RENDER_TEXT_MAX_CHARS)}\n…（输出过长，已折叠 ${rawText.length - RENDER_TEXT_MAX_CHARS} 字符；完整内容见工具详情或原文件）`
      : rawText
  const base = findBaseVariant(toolName)
  if (!rawText && result === undefined) {
    return { text: '', special: null, variant: base }
  }

  const family = findToolFamily(toolName)
  const context: SpecialParseContext = { text: rawText, toolName, args, result }
  if (SPECIAL_KINDS[family].length > 0) {
    const special = parseSpecialKind(context)
    if (special) return { text: displayText, special, variant: special.kind }
  }
  return { text: displayText, special: null, variant: base }
}

/** 折叠标题旁 +/-；有可 diff 文本时跟 CodeDiff 计数一致 */

export function mapToolCallState(props: ToolCallMessagePartProps): ToolCallState {
  const approval = props.approval
  if (approval && approval.approved === undefined && !approval.resolution) {
    return 'approval-requested'
  }
  if (approval?.approved === false || approval?.resolution === 'cancelled') {
    return 'output-denied'
  }
  if (approval?.approved === true || approval?.optionId) {
    return 'approval-responded'
  }
  if (props.isError || props.status?.type === 'incomplete') {
    return 'output-error'
  }
  if (props.status?.type === 'running') {
    return 'input-available'
  }
  if (props.status?.type === 'requires-action') {
    return 'approval-requested'
  }
  return 'output-available'
}
