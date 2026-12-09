/**
 * `cogito_browser_read` / `act` / `wait` 的 Playwright 实现。
 *
 * ## 与旧实现的差别（只有一处，但是关键的一处）
 *
 * 旧实现所有 `Runtime.evaluate` 都落在主 frame，于是**页面里的 iframe 完全操作不到**
 * （内嵌编辑器、支付/登录组件、很多管理后台的表单都在 iframe 里）。这里改成：
 *
 * - 读：逐个 frame 各跑一遍抽取，条目带 `frame` 序号（0 = 主 frame）；
 * - 操作：在「主 frame → 其它 frame（文档顺序）」里找第一个命中 selector 的 frame，
 *   也可以用 `frame` 参数直接指定。**工具名与参数向后兼容**，只是多了一个可选 `frame`。
 *
 * 其余行为刻意与旧实现对齐：返回字段名、默认值、上限、`ok/reason` 约定都不变，
 * 这样提示词与既有的重试逻辑不用改。
 */

import type { Frame, Locator, Page } from 'playwright-core'

/** outline 条目上限（默认/硬上限） */
const OUTLINE_LIMIT_DEFAULT = 60
const OUTLINE_LIMIT_MAX = 200

/** `text` 正文字符上限（默认/硬上限） */
const TEXT_MAX_DEFAULT = 8000
const TEXT_MAX_MAX = 200_000

/** 等待类工具的默认/上下限（毫秒） */
const WAIT_TIMEOUT_DEFAULT = 8000
const WAIT_TIMEOUT_MIN = 100
const WAIT_TIMEOUT_MAX = 60_000

/** 单次交互动作的超时：比 Playwright 默认的 30s 短得多，卡住要尽快把控制权还给模型 */
const ACTION_TIMEOUT_MS = 8000

export interface ReadArgs {
  tab?: string
  mode?: string
  limit?: number
  maxChars?: number
  selector?: string
  value?: string
  frame?: number
}

export interface ActArgs {
  tab?: string
  action: string
  selector?: string
  value?: string
  frame?: number
}

export interface WaitArgs {
  tab?: string
  condition?: string
  selector?: string
  timeoutMs?: number
  frame?: number
}

function toInteger(value: unknown, fallback: number, min: number, max: number): number {
  const parsed = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(parsed)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(parsed)))
}

function toStringValue(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

/** 页面里跑抽取脚本：可见性判定 + 稳定 selector + 可读描述 */
const OUTLINE_SCRIPT = String.raw`
  (options) => {
    const nodes = Array.from(
      document.querySelectorAll('a, button, input, textarea, select, summary, [role="button"], [role="link"], [role="tab"], [contenteditable="true"]')
    )
    const isVisible = (el) => {
      // checkVisibility 隐式包含 display/visibility/opacity/content-visibility
      if (typeof el.checkVisibility === 'function') {
        return el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
      }
      return el.offsetParent !== null || el.getClientRects().length > 0
    }
    const path = (el) => {
      const parts = []
      let node = el
      while (node && node.nodeType === 1 && parts.length < 5) {
        let part = node.tagName.toLowerCase()
        if (node.id) { parts.unshift(part + '#' + node.id); break }
        const parent = node.parentElement
        if (parent && (parts.length > 0 || node !== document.body)) {
          const index = Array.prototype.indexOf.call(parent.children, node) + 1
          part += ':nth-child(' + index + ')'
        }
        parts.unshift(part)
        node = node.parentElement
      }
      return parts.join(' > ')
    }
    const describe = (el) => {
      // 极少数元素（fieldset / 自定义元素）没有 innerText，退到 textContent
      const raw = el.innerText || el.textContent || el.value ||
        el.getAttribute('aria-label') || el.getAttribute('placeholder') ||
        el.getAttribute('title') || ''
      return {
        tag: el.tagName.toLowerCase(),
        type: el.getAttribute('type') || null,
        text: String(raw).trim().replace(/\s+/g, ' ').slice(0, 120),
        disabled: el.disabled === true || el.getAttribute('aria-disabled') === 'true',
        href: el.getAttribute('href') || null,
        selector: path(el)
      }
    }
    const items = []
    let hidden = 0
    for (const el of nodes) {
      if (items.length >= options.limit) break
      if (!isVisible(el)) { hidden += 1; continue }
      items.push(describe(el))
    }
    return { items, total: nodes.length, skippedHidden: hidden }
  }
`

const TEXT_SCRIPT = String.raw`
  (maxChars) => {
    const body = document.body
    if (!body) return { text: '', chars: 0, truncated: false }
    const text = (body.innerText || '').replace(/\n{3,}/g, '\n\n').trim()
    return { text: text.slice(0, maxChars), chars: text.length, truncated: text.length > maxChars }
  }
`

const ASSERT_TEXT_SCRIPT = String.raw`
  (input) => {
    const root = input.scope ? document.querySelector(input.scope) : document.body
    if (!root) return { ok: false, reason: '断言范围无匹配元素' }
    const text = (root.innerText || '').trim()
    const ok = input.needle.length > 0 && text.includes(input.needle)
    return { ok: ok, reason: ok ? null : '未找到期望文本' }
  }
`

const VISIBLE_SCRIPT = String.raw`
  (selector) => {
    const el = document.querySelector(selector)
    if (!el) return { ok: false, reason: '没有匹配的元素' }
    const visible = typeof el.checkVisibility === 'function'
      ? el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
      : (el.offsetParent !== null || el.getClientRects().length > 0)
    return { ok: Boolean(visible), reason: visible ? null : '元素不可见' }
  }
`

/**
 * 把「函数字面量 + 参数」拼成一条立即调用表达式，供 `frame.evaluate` 在表达式模式下执行。
 *
 * 导出是为了单测：真跑要走 Playwright（得真实浏览器），但拼接规则可以纯函数验证。
 */
export function buildImmediateCallExpression(script: string, arg: unknown): string {
  return `(${script})(${JSON.stringify(arg ?? null)})`
}

/**
 * 在某一 frame 里跑注入脚本。
 *
 * `script` 是 `(arg) => {...}` 形式的**函数字面量字符串**。Playwright 的
 * `frame.evaluate` 收到字符串时走「表达式模式」：它只会求值这个表达式（得到一个函数，
 * 无法序列化返回），**不会**把 `arg` 传进去。所以用 `buildImmediateCallExpression`
 * 拼成「立即调用」表达式，等价于真正把函数跑一遍、拿到可序列化的结果。
 *
 * 之前直接 `frame.evaluate(script, arg)` + `catch 吞错`，后果是每次 read 都**静默**
 * 返回空（outline 空、正文空、断言恒 false），比旧版的报错更难发现。
 */
async function inFrame<T>(frame: Frame, script: string, arg: unknown): Promise<T | null> {
  try {
    return (await frame.evaluate(buildImmediateCallExpression(script, arg))) as T
  } catch {
    return null
  }
}

function frameIndex(page: Page, frame: Frame): number {
  const frames = page.frames()
  const index = frames.indexOf(frame)
  return index < 0 ? 0 : index
}

/** 主 frame 优先，其余按文档顺序；`only` 给了就只看那一帧 */
function orderedFrames(page: Page, only?: number): Frame[] {
  const frames = page.frames()
  if (only === undefined) return frames
  const picked = frames[only]
  return picked ? [picked] : []
}

interface OutlineItem {
  tag: string
  type: string | null
  text: string
  disabled: boolean
  href: string | null
  selector: string
  frame: number
}

/** 读：outline / text / assertText / assertVisible */
export async function readPage(page: Page, args: ReadArgs): Promise<Record<string, unknown>> {
  const mode = toStringValue(args.mode) || 'outline'
  const url = page.url()
  const title = await page.title().catch(function () {
    return ''
  })

  if (mode === 'text') {
    const maxChars = toInteger(args.maxChars, TEXT_MAX_DEFAULT, 200, TEXT_MAX_MAX)
    const result = await inFrame<{ text: string; chars: number; truncated: boolean }>(
      page.mainFrame(),
      TEXT_SCRIPT,
      maxChars
    )
    return {
      url,
      title,
      text: result?.text ?? '',
      chars: result?.chars ?? 0,
      truncated: result?.truncated ?? false
    }
  }

  if (mode === 'assertText') {
    const needle = toStringValue(args.value)
    const scope = toStringValue(args.selector)
    for (const frame of orderedFrames(page, args.frame)) {
      const result = await inFrame<{ ok: boolean; reason: string | null }>(
        frame,
        ASSERT_TEXT_SCRIPT,
        { needle, scope }
      )
      if (!result) continue
      if (result.ok) {
        return { ok: true, reason: null, needle, url, title, frame: frameIndex(page, frame) }
      }
    }
    return {
      ok: false,
      reason: needle ? '未找到期望文本' : '缺少 value（assertText 需要期望子串）',
      needle,
      url,
      title
    }
  }

  if (mode === 'assertVisible') {
    const selector = toStringValue(args.selector)
    if (!selector) return { ok: false, reason: '缺少 selector', url, title }
    for (const frame of orderedFrames(page, args.frame)) {
      const result = await inFrame<{ ok: boolean; reason: string | null }>(
        frame,
        VISIBLE_SCRIPT,
        selector
      )
      if (result?.ok) {
        return { ok: true, reason: null, selector, url, title, frame: frameIndex(page, frame) }
      }
    }
    return { ok: false, reason: '元素不存在或不可见', selector, url, title }
  }

  // 默认 outline：逐帧聚合，条目带 frame 序号（0 = 主 frame）
  const limit = toInteger(args.limit, OUTLINE_LIMIT_DEFAULT, 1, OUTLINE_LIMIT_MAX)
  const items: OutlineItem[] = []
  let total = 0
  let skippedHidden = 0
  for (const frame of orderedFrames(page, args.frame)) {
    const remaining = limit - items.length
    if (remaining <= 0) break
    const result = await inFrame<{
      items: Omit<OutlineItem, 'frame'>[]
      total: number
      skippedHidden: number
    }>(frame, OUTLINE_SCRIPT, { limit: remaining })
    if (!result) continue
    total += result.total
    skippedHidden += result.skippedHidden
    const index = frameIndex(page, frame)
    for (const item of result.items) items.push({ ...item, frame: index })
  }
  return { url, title, items, total, skippedHidden }
}

interface ResolvedTarget {
  frame: Frame
  locator: Locator
}

/**
 * 在 frame 树里找第一个命中 selector 的元素。
 *
 * 先主 frame（绝大多数情况，也最便宜），再按文档顺序看子 frame —— 这就是「能点进
 * iframe」的地方。`first()` 是有意的：strict mode 对重复选择器直接抛错，
 * 而旧实现取的就是第一个。
 */
export async function resolveTarget(
  page: Page,
  selector: string,
  only?: number
): Promise<ResolvedTarget> {
  if (!selector) throw new Error('缺少 selector')
  for (const frame of orderedFrames(page, only)) {
    const locator = frame.locator(selector).first()
    let count = 0
    try {
      count = await locator.count()
    } catch {
      continue
    }
    if (count > 0) return { frame, locator }
  }
  throw new Error(
    only === undefined
      ? `没有找到匹配 ${selector} 的元素（已搜索主 frame 与全部 ${page.frames().length - 1} 个子 frame）`
      : `第 ${only} 个 frame 里没有匹配 ${selector} 的元素`
  )
}

/** 动页面：click / type / press / scroll / hover / reload / select */
export async function actPage(page: Page, args: ActArgs): Promise<Record<string, unknown>> {
  const action = toStringValue(args.action)
  const selector = toStringValue(args.selector)
  const value = toStringValue(args.value)
  const started = Date.now()

  if (action === 'reload') {
    const hard = value === 'hard'
    if (hard) {
      // Playwright 没有 ignoreCache，直接用 CDP 的 Page.reload 才等价
      const session = await page.context().newCDPSession(page)
      try {
        await session.send('Page.reload', { ignoreCache: true })
      } finally {
        await session.detach().catch(function () {
          return undefined
        })
      }
    } else {
      await page.reload({ waitUntil: 'domcontentloaded', timeout: ACTION_TIMEOUT_MS })
    }
    return { ok: true, action, hard, elapsedMs: Date.now() - started }
  }

  if (action === 'scroll') {
    // 与旧实现一致：不传像素时走 600px 一步
    const pixels = Number(value) || 600
    await page.mainFrame().evaluate(function (amount: number) {
      const scope = globalThis as unknown as { scrollBy: (x: number, y: number) => void }
      scope.scrollBy(0, amount)
    }, pixels)
    return { ok: true, action, value: pixels, elapsedMs: Date.now() - started }
  }

  if (action === 'press' && !selector) {
    await page.keyboard.press(value)
    return { ok: true, action, value, elapsedMs: Date.now() - started }
  }

  const target = await resolveTarget(page, selector, args.frame)
  const frame = frameIndex(page, target.frame)

  if (action === 'click') {
    // 先按正常可交互性检查点；超时再 force（旧实现也有同样的降级链）
    try {
      await target.locator.click({ timeout: ACTION_TIMEOUT_MS })
      return { ok: true, action, selector, frame, mode: 'playwright', elapsedMs: Date.now() - started }
    } catch (error) {
      await target.locator.click({ force: true, timeout: ACTION_TIMEOUT_MS })
      return {
        ok: true,
        action,
        selector,
        frame,
        mode: 'force',
        reason: error instanceof Error ? error.message.split('\n')[0] : String(error),
        elapsedMs: Date.now() - started
      }
    }
  }

  if (action === 'type') {
    await target.locator.fill(value, { timeout: ACTION_TIMEOUT_MS })
    return { ok: true, action, selector, frame, value, elapsedMs: Date.now() - started }
  }

  if (action === 'press') {
    await target.locator.press(value, { timeout: ACTION_TIMEOUT_MS })
    return { ok: true, action, selector, frame, value, elapsedMs: Date.now() - started }
  }

  if (action === 'hover') {
    await target.locator.hover({ timeout: ACTION_TIMEOUT_MS })
    return { ok: true, action, selector, frame, elapsedMs: Date.now() - started }
  }

  if (action === 'select') {
    // value 可以是 option value 也可以是可见文案：先按 value 试，失败再按 label 试
    try {
      const picked = await target.locator.selectOption({ value }, { timeout: ACTION_TIMEOUT_MS })
      return { ok: true, action, selector, frame, value, picked, elapsedMs: Date.now() - started }
    } catch {
      const picked = await target.locator.selectOption({ label: value }, { timeout: ACTION_TIMEOUT_MS })
      return { ok: true, action, selector, frame, value, picked, elapsedMs: Date.now() - started }
    }
  }

  throw new Error(
    `不支持的 action：${action || '(空)'}（可用：click / type / press / scroll / hover / reload / select）`
  )
}

/** 等待：selector / visible / clickable / networkIdle */
export async function waitPage(page: Page, args: WaitArgs): Promise<Record<string, unknown>> {
  const condition = toStringValue(args.condition) || 'selector'
  const timeoutMs = toInteger(args.timeoutMs, WAIT_TIMEOUT_DEFAULT, WAIT_TIMEOUT_MIN, WAIT_TIMEOUT_MAX)
  const started = Date.now()

  if (condition === 'networkIdle') {
    try {
      await page.waitForLoadState('networkidle', { timeout: timeoutMs })
      return { ok: true, condition, elapsedMs: Date.now() - started }
    } catch (error) {
      return {
        ok: false,
        reason: `等待 networkIdle 超时`,
        condition,
        elapsedMs: Date.now() - started,
        error: error instanceof Error ? error.message.split('\n')[0] : String(error)
      }
    }
  }

  const selector = toStringValue(args.selector)
  if (!selector) return { ok: false, reason: '缺少 selector', condition }
  const state = condition === 'selector' ? 'attached' : 'visible'

  try {
    const target = await resolveTarget(page, selector, args.frame)
    await target.locator.waitFor({ state, timeout: timeoutMs })
    if (condition === 'clickable') {
      // waitFor 只看可见性；「可点」还要未 disabled 且能接事件
      await target.locator.waitFor({ state: 'visible', timeout: timeoutMs })
      if (!(await target.locator.isEnabled())) {
        return { ok: false, reason: '元素不可用（disabled）', condition, selector }
      }
    }
    return {
      ok: true,
      condition,
      selector,
      frame: frameIndex(page, target.frame),
      elapsedMs: Date.now() - started
    }
  } catch (error) {
    return {
      ok: false,
      reason: `等待 ${condition} 超时`,
      condition,
      selector,
      elapsedMs: Date.now() - started,
      error: error instanceof Error ? error.message.split('\n')[0] : String(error)
    }
  }
}
