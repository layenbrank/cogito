/**
 * 工具族与卡片形态：名字 → 族（shell/code/web/files/generic）→ 基础 variant。
 */

import {
  isCalendarTool,
  isCodeTool,
  isReadTool,
  isRetrievalTool,
  isSearchTool,
  isShellTool,
  isSubagentTool,
  isWebTool,
  usesWriteCard,
  type ToolCardVariant
} from '@/features/agent/tool-labels'

import { firstString, toRecord } from './shared'
import type { ParsedToolSpecial } from './tree'

export type ToolFamily = 'shell' | 'code' | 'files' | 'web' | 'generic'

export type SpecialKind = ParsedToolSpecial['kind']

export const SPECIAL_KINDS: Readonly<Record<ToolFamily, readonly SpecialKind[]>> = {
  shell: [],
  code: [],
  files: ['tree'],
  web: [],
  generic: ['tree']
}

const EXT_LANGUAGE = {
  '.ts': 'typescript',
  '.tsx': 'typescript',
  '.js': 'javascript',
  '.jsx': 'javascript',
  '.json': 'json',
  '.md': 'markdown',
  '.rs': 'rust',
  '.py': 'python'
} as const

export type CodeHighlightLanguage = (typeof EXT_LANGUAGE)[keyof typeof EXT_LANGUAGE] | 'markdown'

export function findToolFamily(toolName: string): ToolFamily {
  if (isShellTool(toolName)) return 'shell'
  if (isCodeTool(toolName)) return 'code'
  if (isWebTool(toolName)) return 'web'
  if (isReadTool(toolName) || usesWriteCard(toolName) || isSearchTool(toolName)) return 'files'
  return 'generic'
}

export function findBaseVariant(toolName: string): ToolCardVariant {
  // 子任务分派排最前：`cogito_agent_spawn` 的风险等级是 write，但卡片是「交接」不是 diff
  if (isSubagentTool(toolName)) return 'subagent'
  if (isShellTool(toolName)) return 'command'
  if (isCodeTool(toolName)) return 'code'
  if (isWebTool(toolName)) return 'web'
  if (isRetrievalTool(toolName)) return 'retrieval'
  // 日历要排在读写之前：`cogito_calendar_read` 名字里带 `read`
  if (isCalendarTool(toolName)) return 'timeline'
  if (usesWriteCard(toolName)) return 'write'
  if (isSearchTool(toolName)) return 'search'
  if (isReadTool(toolName)) return 'read'
  return 'generic'
}

export function findCodeLanguage(toolName: string, args: unknown): CodeHighlightLanguage {
  const record = toRecord(args)
  const lang = record && firstString(record, ['language', 'lang'])
  if (lang === 'typescript' || lang === 'ts') return 'typescript'
  if (lang === 'javascript' || lang === 'js') return 'javascript'
  if (lang === 'json') return 'json'
  if (lang === 'markdown' || lang === 'md') return 'markdown'
  if (lang === 'rust' || lang === 'rs') return 'rust'
  if (lang === 'python' || lang === 'py') return 'python'

  const lower = toolName.toLowerCase()
  if (lower.includes('grep') || lower.includes('glob')) return 'markdown'

  if (isReadTool(toolName) || usesWriteCard(toolName)) {
    const path =
      (record && firstString(record, ['filePath', 'path', 'file_path', 'target'])) ?? ''
    const ext = Object.keys(EXT_LANGUAGE).find(function (suffix) {
      return path.endsWith(suffix)
    }) as keyof typeof EXT_LANGUAGE | undefined
    if (ext) return EXT_LANGUAGE[ext]
  }
  return 'markdown'
}
