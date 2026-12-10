/**
 * 浏览器工具在 agentd 侧的执行入口。
 *
 * ## 分工（改之前先看）
 *
 * - **宿主侧（Rust）**：建/关标签页、地址栏、设备模拟、截图、网络面板、拦截规则 ——
 *   这些要么必须碰 `AppHandle`，要么直接服务 UI；
 * - **本模块（agentd）**：页面上的读写与等待（read / act / wait）。
 *   只有在这里才拿得到 Playwright，而只有 Playwright 才能穿透 iframe、做
 *   actionability（滚入视口、等稳定、等可点）。
 *
 * 工具名不变，参数向后兼容，所以模型侧与审批策略都不用动。
 */

import { endpointUrl, listPages, pageFor, readPort } from '@/browser/session'
import { actPage, readPage, waitPage } from '@/browser/page-tools'
import type { ActArgs, ReadArgs, WaitArgs } from '@/browser/page-tools'

export const BROWSER_READ = 'cogito_browser_read'
export const BROWSER_ACT = 'cogito_browser_act'
export const BROWSER_WAIT = 'cogito_browser_wait'

/** agentd 负责的工具名（其余由宿主侧执行） */
export const HANDLED_TOOLS: readonly string[] = [BROWSER_READ, BROWSER_ACT, BROWSER_WAIT]

export function handles(name: string): boolean {
  return HANDLED_TOOLS.includes(name)
}

function toRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {}
}

function toTab(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

/** 执行一个浏览器工具；失败一律 throw，由路由转成 `{ok:false,error}` */
export async function callBrowserTool(name: string, rawArgs: unknown): Promise<unknown> {
  if (!handles(name)) {
    throw new Error(`${name} 不由 agentd 执行（宿主侧负责）`)
  }
  const args = toRecord(rawArgs)
  const page = await pageFor(toTab(args.tab))

  if (name === BROWSER_READ) return readPage(page, args as unknown as ReadArgs)
  if (name === BROWSER_ACT) return actPage(page, args as unknown as ActArgs)
  return waitPage(page, args as unknown as WaitArgs)
}

export interface BrowserStatus {
  enabled: boolean
  port: number | null
  httpUrl: string | null
  connected: boolean
  pages: { label: string; url: string; title: string }[]
  error?: string
}

/**
 * 诊断面：端点是否启用、连上没有、能看到哪些 tab。
 *
 * `pages` 里的 label 来自宿主注入的 `window.__cogitoLabel`；空 label 说明这个页面
 * 的注入没生效（通常是注入前就存在的标签页），重新打开一次即可。
 */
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
