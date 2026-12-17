/**
 * worker 的单行 JSON 请求分发。
 *
 * 协议（逐行 JSON，stdout 只写响应）：
 * 请求：`{ id, method, args? }`，`method` 为工具名或 `status`。
 * 响应：`{ id, ok: true, result }` / `{ id, ok: false, error }`。
 */

import { actPage, readPage, waitPage } from '@/page-tools'
import type { ActArgs, ReadArgs, WaitArgs } from '@/page-tools'
import { endpointUrl, listPages, pageFor, readPort } from '@/session'

export const BROWSER_READ = 'cogito_browser_read'
export const BROWSER_ACT = 'cogito_browser_act'
export const BROWSER_WAIT = 'cogito_browser_wait'

const HANDLED_TOOLS: readonly string[] = [BROWSER_READ, BROWSER_ACT, BROWSER_WAIT]

export function handles(name: string): boolean {
  return HANDLED_TOOLS.includes(name)
}

function toRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {}
}

function toTab(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

export interface BrowserStatus {
  enabled: boolean
  port: number | null
  httpUrl: string | null
  connected: boolean
  pages: { label: string; url: string; title: string }[]
  error?: string
}

export async function browserStatus(): Promise<BrowserStatus> {
  const port = readPort()
  const httpUrl = endpointUrl()
  if (port === null || httpUrl === null) {
    return { enabled: false, port: null, httpUrl: null, connected: false, pages: [] }
  }
  try {
    const pages = await listPages()
    return { enabled: true, port, httpUrl, connected: true, pages }
  } catch (error) {
    return {
      enabled: true,
      port,
      httpUrl,
      connected: false,
      pages: [],
      error: error instanceof Error ? error.message : String(error)
    }
  }
}

export async function dispatch(method: string, rawArgs: unknown): Promise<unknown> {
  if (method === 'status') return browserStatus()
  if (!handles(method)) {
    throw new Error(`${method} 不由 browser-worker 执行`)
  }
  const args = toRecord(rawArgs)
  const page = await pageFor(toTab(args.tab))
  if (method === BROWSER_READ) return readPage(page, args as unknown as ReadArgs)
  if (method === BROWSER_ACT) return actPage(page, args as unknown as ActArgs)
  return waitPage(page, args as unknown as WaitArgs)
}

export async function handleLine(line: string): Promise<string> {
  let parsed: unknown
  try {
    parsed = JSON.parse(line)
  } catch {
    return JSON.stringify({ id: null, ok: false, error: '请求不是合法 JSON' })
  }
  const request = toRecord(parsed)
  const id = request.id ?? null
  const method = typeof request.method === 'string' ? request.method.trim() : ''
  if (!method) {
    return JSON.stringify({ id, ok: false, error: '缺少 method' })
  }
  try {
    const result = await dispatch(method, request.args)
    return JSON.stringify({ id, ok: true, result })
  } catch (error) {
    return JSON.stringify({
      id,
      ok: false,
      error: error instanceof Error ? error.message : String(error)
    })
  }
}
