/**
 * 目录列举 → 文件树（唯一保留的「结构确定」专项渲染）。
 */

import type { ToolCardVariant } from '@/features/agent/tool-labels'

import { firstString, toRecord } from './shared'

export interface ParsedFileTreeNode {
  path: string
  isDirectory: boolean
}

/** 只剩目录列举一种专项：其余七种「猜出来的卡」已下线（见文件头注） */

export type ParsedToolSpecial = { kind: 'tree'; data: readonly ParsedFileTreeNode[] }

export interface SpecialParseContext {
  text: string
  toolName: string
  args: unknown
  result: unknown
}

export interface ParsedToolCard {
  text: string
  special: ParsedToolSpecial | null
  variant: ToolCardVariant
}

function parseTreeOutput(
  text: string,
  toolName: string,
  result: unknown
): readonly ParsedFileTreeNode[] | null {
  const lower = toolName.toLowerCase()
  if (!lower.includes('list') && !lower.includes('dir') && !lower.includes('glob')) {
    return null
  }

  const record = toRecord(result)
  const pathsField = record?.paths ?? record?.files ?? record?.entries
  if (Array.isArray(pathsField)) {
    const nodes: ParsedFileTreeNode[] = []
    for (let i = 0; i < pathsField.length; i += 1) {
      const item: unknown = pathsField[i]
      if (typeof item === 'string') {
        nodes.push({ path: item, isDirectory: item.endsWith('/') })
        continue
      }
      const row = toRecord(item)
      const path = row && firstString(row, ['path', 'name', 'relative'])
      if (!path) continue
      nodes.push({
        path,
        isDirectory: row?.isDirectory === true || path.endsWith('/')
      })
    }
    return nodes.length > 0 ? nodes : null
  }

  const lines = text.split('\n')
  const paths: string[] = []
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim()
    if (line) paths.push(line)
  }
  if (paths.length < 2) return null
  for (let i = 0; i < paths.length; i += 1) {
    const line = paths[i]
    if (line.includes(' ') && !line.startsWith('./') && !line.startsWith('/')) return null
  }
  return paths.map(function (path) {
    return { path, isDirectory: path.endsWith('/') }
  })
}

/**
 * 唯一的专项解析：目录列举 → 文件树。
 * 结构确定（工具名 + 路径清单），不靠正文正则猜；七种猜出来的卡已下线（见文件头注）。
 */

export function parseSpecialKind(context: SpecialParseContext): ParsedToolSpecial | null {
  const data = parseTreeOutput(context.text, context.toolName, context.result)
  return data ? { kind: 'tree', data } : null
}

/** 一次抽正文 + 按族跑 P1；避免 tool-card 重复 formatTerminalText / 跑无关解析器 */
