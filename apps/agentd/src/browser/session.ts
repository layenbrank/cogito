/**
 * browse 子 webview 的 Playwright 连接：一个进程一份连接，label ↔ page 的解析在这里。
 *
 * ## 为什么 label 要从页面里读，而不是靠 URL 匹配
 *
 * `/json/list` 只给 `{id, url, title}`。两个 tab 完全可能停在同一 URL（同一个站点开两页），
 * 按 URL 匹配会选错页 —— 而选错页的后果是「操作到了用户没在看的那一页」。
 * 所以宿主侧在**建 tab 时**往页面里注入 `window.__cogitoLabel`（见
 * `apps/client/src-tauri/src/browser/targets.rs`），这里按注入值精确匹配。
 *
 * ## 连接的寿命
 *
 * 一个进程只连一次，断了自己重连。**绝不调 `browser.close()`**：`connectOverCDP` 的
 * `close()` 语义是「关闭浏览器并确保进程终止」，会把 WebView2 一起带走。断开只能丢引用。
 */

import type { Browser, BrowserType, Frame, Page } from 'playwright-core'

import { installPlaywrightShim } from '@/browser/playwright-shim'

/** 宿主侧注入的全局名，必须与 `browser/targets.rs` 里的常量一致 */
export const LABEL_KEY = '__cogitoLabel'

/** 端口选择与 Rust 侧 `browser::endpoint::PORT_ENV` 一致 */
const PORT_ENV = 'COGITO_BROWSE_CDP_PORT'

/** 连接超时：本地回环，慢到这个程度基本是端口被别的东西占着 */
const CONNECT_TIMEOUT_MS = 5000

/** 每个 page 上读 label 的超时：某一帧卡住不该拖垮整次解析 */
const LABEL_PROBE_TIMEOUT_MS = 1000

interface Session {
  browser: Browser
  httpUrl: string
  /** label → page，命中即用；page 关闭或断开时清掉 */
  pages: Map<string, Page>
}

let session: Session | null = null
let connecting: Promise<Session> | null = null

type ChromiumType = BrowserType

let chromiumPromise: Promise<ChromiumType> | null = null

/** 惰性加载 playwright：垫片必须先于它求值，所以只能动态 import */
function loadChromium(): Promise<ChromiumType> {
  installPlaywrightShim()
  chromiumPromise ??= import('playwright-core').then(function (module) {
    return module.chromium
  })
  return chromiumPromise
}

/** 端口：未设置返回 null（端点未启用，不是错误） */
export function readPort(): number | null {
  const raw = (process.env[PORT_ENV] ?? '').trim()
  if (!raw) return null
  const port = Number(raw)
  if (!Number.isInteger(port) || port < 1024) return null
  return port
}

export function endpointUrl(): string | null {
  const port = readPort()
  return port === null ? null : `http://127.0.0.1:${port}`
}

function describeConnectError(error: unknown, url: string): Error {
  const message = error instanceof Error ? error.message : String(error)
  return new Error(
    `连不上内嵌浏览器的调试端点 ${url}：${message}\n` +
      '常见原因：应用不是带 COGITO_BROWSE_CDP_PORT 启动的（改环境变量后要重启应用），或者端口被别的进程占了。'
  )
}

async function connect(): Promise<Session> {
  const url = endpointUrl()
  if (!url) {
    throw new Error(
      `内嵌浏览器调试端点未启用：设置环境变量 ${PORT_ENV}（>=1024）后重启应用。`
    )
  }
  const chromium = await loadChromium()
  let browser: Browser
  try {
    browser = await chromium.connectOverCDP(url, { timeout: CONNECT_TIMEOUT_MS })
  } catch (error) {
    throw describeConnectError(error, url)
  }

  const created: Session = { browser, httpUrl: url, pages: new Map() }
  // 断开时只丢引用：不能 close（见模块注释）
  browser.on('disconnected', function () {
    if (session === created) session = null
  })
  return created
}

/** 拿连接（必要时建一个）。并发调用共享同一次握手。 */
export async function ensureSession(): Promise<Session> {
  if (session && session.browser.isConnected()) return session
  connecting ??= connect().then(
    function (created) {
      session = created
      connecting = null
      return created
    },
    function (error: unknown) {
      connecting = null
      throw error
    }
  )
  return connecting
}

/** 丢弃当前连接引用（不改 WebView2 状态）。端口变了/需要重连时用。 */
export function forgetSession(): void {
  session = null
}

function allPages(browser: Browser): Page[] {
  const out: Page[] = []
  for (const context of browser.contexts()) {
    for (const page of context.pages()) out.push(page)
  }
  return out
}

/** 已经挂过 close 监听的 page（Page 上不能加自定义字段） */
const watched = new WeakSet<Page>()

async function readLabel(page: Page): Promise<string | null> {
  const probe = page
    .evaluate(function (key: string): string | null {
      const bag = globalThis as unknown as Record<string, unknown>
      const raw = bag[key]
      return typeof raw === 'string' && raw.length > 0 ? raw : null
    }, LABEL_KEY)
    .catch(function (): null {
      return null
    })
  // 页面卡住（死循环 / 正在导航）时不能把整个解析拖死
  let timer: NodeJS.Timeout | undefined
  const guard = new Promise<null>(function (resolve) {
    timer = setTimeout(function () {
      resolve(null)
    }, LABEL_PROBE_TIMEOUT_MS)
  })
  try {
    return await Promise.race([probe, guard])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export interface PageLabelInfo {
  label: string
  url: string
  title: string
}

/**
 * 扫一遍所有 page，把 label 读出来并刷新缓存。
 *
 * 缓存命中也要确认页面没被替换（`isClosed`）——WebView2 关掉标签页后旧 Page
 * 对象仍可能被持有，直接操作会抛 `Target closed`。
 */
async function sweep(current: Session): Promise<{ page: Page; label: string }[]> {
  const found: { page: Page; label: string }[] = []
  for (const page of allPages(current.browser)) {
    if (page.isClosed()) continue
    const label = (await readLabel(page)) ?? ''
    if (label) current.pages.set(label, page)
    found.push({ page, label })
    // 页面关了要把缓存条目删掉，否则会一直拿着死引用
    if (!watched.has(page)) {
      watched.add(page)
      page.on('close', function () {
        if (current.pages.get(label) === page) current.pages.delete(label)
      })
    }
  }
  return found
}

/** 列出当前所有标签页（诊断用：`/browser/status`） */
export async function listPages(): Promise<PageLabelInfo[]> {
  const current = await ensureSession()
  const found = await sweep(current)
  const out: PageLabelInfo[] = []
  for (const entry of found) {
    const title = await entry.page.title().catch(function () {
      return ''
    })
    out.push({ label: entry.label, url: entry.page.url(), title })
  }
  return out
}

/**
 * 按 label 找 page。
 *
 * 优先级：缓存 → 全量扫描。找不到时把已知 label 列进错误里 ——
 * 排查时最想知道的就是「到底有哪些」。
 */
export async function pageFor(label: string | null | undefined): Promise<Page> {
  const current = await ensureSession()
  if (label) {
    const cached = current.pages.get(label)
    if (cached && !cached.isClosed()) return cached
  }

  const found = await sweep(current)
  if (!label) {
    const first = found[0]?.page
    if (!first) throw new Error('内嵌浏览器里还没有任何标签页')
    return first
  }
  const resolved = current.pages.get(label)
  if (resolved && !resolved.isClosed()) return resolved
  const known = found
    .map(function (entry) {
      return entry.label
    })
    .filter(function (value) {
      return value.length > 0
    })
  throw new Error(
    `找不到标签页 ${label}。当前可用的：${known.length > 0 ? known.join(', ') : '(无)'}` +
      '（label 由宿主在创建标签页时注入；若页面已刷新而注入失败，重开一次标签页即可）'
  )
}

/**
 * 所有可能承载元素的 frame：主 frame 优先，其余按文档顺序。
 *
 * 这就是「能操作 iframe」的实现点：Playwright 的 `frame.locator()` 对跨域 frame
 * 同样有效（OOPIF 由 Playwright 自己接），不需要我们手工接子 target。
 */
export function framesOf(page: Page): Frame[] {
  return page.frames()
}
