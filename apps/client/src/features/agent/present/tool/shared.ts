/**
 * 通用取值 / 类型守卫：本目录其余文件共用，不含业务语义。
 */

import { formatTerminalText } from '../tool-output'

export function toRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object') return null
  return value as Record<string, unknown>
}

export function firstString(record: Record<string, unknown>, keys: readonly string[]): string | null {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return null
}

/** 不 trim 的取值：写回文件时要保留首行缩进与结尾换行 */

export function firstRawString(
  record: Record<string, unknown>,
  keys: readonly string[]
): string | null {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string' && value.length > 0) return value
  }
  return null
}

export function parseToolOutputText(result: unknown): string {
  return formatTerminalText(result)
}

export function firstNumber(record: Record<string, unknown>, keys: readonly string[]): number | null {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'number' && Number.isFinite(value)) return value
    if (typeof value === 'string' && value.trim() && Number.isFinite(Number(value))) {
      return Number(value)
    }
  }
  return null
}

/** 列表可能直接挂在外层，也可能包一层（`{data: {items: [...]}}`）：往里钻一层 */
