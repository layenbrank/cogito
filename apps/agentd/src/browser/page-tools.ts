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

/**
 * `waitAfter: 'idle'` 的等待窗口。
 *
 * Playwright 的 `networkidle` 要求「连续 500ms 零在飞请求」，而老后台常有
 * 长轮询 / CDP 长连接，这条条件永远不会成立 —— 用 8s 等它只是白占时间。
 * 这里只等一个短窗口，没等到就把 `idleReached: false` 明确写进回执。
 */
const SETTLE_IDLE_TIMEOUT_MS = 2500

export interface ReadArgs {
  tab?: string
  mode?: string
  limit?: number
  maxChars?: number
  selector?: string
  value?: string
  /** 数字 = 指定帧；`'all'` = 合并全部帧（仅 text 有意义） */
  frame?: number | string
  /** `outline` 是否把隐藏元素也收进来（默认 false，只统计到 skippedHidden） */
  includeHidden?: boolean
}

export interface ActArgs {
  tab?: string
  action: string
  selector?: string
  value?: string
  frame?: number | string
  /** 动作完成后额外等一等：`nav` = 等到新文档就位，`idle` = 等到短窗口无新请求 */
  waitAfter?: string
}

export interface WaitArgs {
  tab?: string
  condition?: string
  selector?: string
  timeoutMs?: number
  frame?: number | string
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
      const visible = isVisible(el)
      if (!visible) {
        hidden += 1
        // 默认跳过隐藏节点；includeHidden 时也收进来并打标，
        // 否则「明明有这个按钮却 outline 里没有」永远查不清
        if (!options.includeHidden) continue
      }
      const item = describe(el)
      if (!visible) item.hidden = true
      items.push(item)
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

/**
 * 单元素取值：`mode=text` 带 `selector` 时用。
 *
 * 只给 `innerText` 不够 —— 「这个单元格到底写了什么」经常在 `value`（输入框）、
 * `checked`（勾选态）或属性（`href` / `data-id`）里。返回 null 表示没命中，
 * 让调用方继续看下一个 frame。
 */
const ELEMENT_SCRIPT = String.raw`
  (input) => {
    const el = document.querySelector(input.selector)
    if (!el) return { found: false }
    const attr = (name) => el.getAttribute(name)
    const attrs = {}
    for (const name of ['href', 'src', 'title', 'name', 'type', 'alt', 'placeholder', 'aria-label', 'data-id']) {
      const value = attr(name)
      if (value !== null) attrs[name] = value
    }
    const raw = String(el.innerText || el.textContent || '')
    const text = raw.trim().replace(/\n{3,}/g, '\n\n')
    return {
      found: true,
      tag: el.tagName.toLowerCase(),
      text: text.slice(0, input.maxChars),
      chars: text.length,
      value: typeof el.value === 'string' ? el.value : null,
      checked: typeof el.checked === 'boolean' ? el.checked : null,
      disabled: el.disabled === true || attr('aria-disabled') === 'true',
      attrs: attrs
    }
  }
`

const ASSERT_TEXT_SCRIPT = String.raw`
  (input) => {
    const root = input.scope ? document.querySelector(input.scope) : document.body
    if (!root) return { ok: false, reason: '断言范围无匹配元素', chars: 0 }
    const text = String(root.innerText || '').trim()
    if (input.needle.length === 0) return { ok: false, reason: '缺少期望子串', chars: text.length }

    // 命中次数：多处出现时本身就是有用信息（列表渲染两次 / 隐藏模板位）
    let count = 0
    let from = 0
    while ((from = text.indexOf(input.needle, from)) >= 0) {
      count += 1
      from += input.needle.length
    }
    if (count > 0) return { ok: true, count: count, chars: text.length }

    // 失败时把「当前文本开头」与「最相近的前缀命中」一起给回去，
    // 否则模型只能再调一次 text 人工比对（而 text 又可能读错 frame）
    const nearest = (() => {
      const limit = Math.min(input.needle.length - 1, 12)
      for (let length = limit; length >= 2; length -= 1) {
        const head = input.needle.slice(0, length)
        const at = text.indexOf(head)
        if (at >= 0) {
          return {
            matchedPrefix: head,
            around: text.slice(Math.max(0, at - 40), at + 80)
          }
        }
      }
      return null
    })()
    return {
      ok: false,
      reason: '未找到期望文本',
      chars: text.length,
      excerpt: text.slice(0, input.excerptChars),
      nearest: nearest
    }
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

type FrameArg = number | 'all' | undefined

/** `frame` 参数可能是数字、数字字符串，也可能是 `'all'` */
export function toFrameArg(value: unknown): FrameArg {
  if (value === 'all') return 'all'
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value)
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return Math.trunc(parsed)
  }
  return undefined
}

interface FrameSelection {
  frames: Frame[]
  /** 越界等原因造成的失败；非空时调用方直接把它当 reason 返回 */
  error?: string
}

/**
 * 挑出要处理的 frame。
 *
 * 帧号越界**必须报错**：以前返回空数组，read 就静默给出 `{items:[], total:0}`，
 * 和「这个 frame 本来就是空页面」完全无法区分，wait 也要白等到超时才发现。
 */
function pickFrames(page: Page, only: FrameArg): FrameSelection {
  const frames = page.frames()
  if (only === undefined || only === 'all') return { frames }
  const picked = frames[only]
  if (picked === undefined) {
    return {
      frames: [],
      error: `没有第 ${only} 个 frame（本页共 ${frames.length} 个，序号从 0 开始）`
    }
  }
  return { frames: [picked] }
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

/** 单个元素的取值结果（`mode=text` + `selector`） */
interface ElementValue {
  tag: string
  text: string
  chars: number
  value: string | null
  checked: boolean | null
  disabled: boolean
  attrs: Record<string, string>
}

/** `assertText` 的失败现场：给模型足够信息判断「是读错帧，还是真没有」 */
interface AssertTextMiss {
  reason?: string
  chars?: number
  excerpt?: string
  nearest?: { matchedPrefix: string; around: string } | null
}

/** 读：outline / text / assertText / assertVisible */
export async function readPage(page: Page, args: ReadArgs): Promise<Record<string, unknown>> {
  const mode = toStringValue(args.mode) || 'outline'
  const url = page.url()
  const title = await page.title().catch(function () {
    return ''
  })
  const frameArg = toFrameArg(args.frame)
  const selection = pickFrames(page, frameArg)

  // 帧号越界先失败：不然后面所有模式都会静默返回「空」
  if (selection.error !== undefined) {
    return { ok: false, reason: selection.error, url, title, frame: frameArg }
  }
  const frames = selection.frames
  // 显式指定了某个 frame 时，「读不出来」必须报错：静默返回空串/空列表
  // 会让模型以为「这个 frame 里没有内容」，然后去别的 frame 白找。
  const explicit = typeof frameArg === 'number'
  const frameFailure = function (frame: Frame): string {
    return `第 ${frameIndex(page, frame)} 个 frame 读取失败（可能已卸载、跨源受限或脚本执行出错）`
  }

  if (mode === 'text') {
    const maxChars = toInteger(args.maxChars, TEXT_MAX_DEFAULT, 200, TEXT_MAX_MAX)
    const scope = toStringValue(args.selector)

    // 带 selector：取这个元素的值（表格单元格 / 输入框 / 链接都走这条）
    if (scope) {
      for (const frame of frames) {
        const value = await inFrame<ElementValue & { found: boolean }>(frame, ELEMENT_SCRIPT, {
          selector: scope,
          maxChars
        })
        if (value === null) {
          if (explicit) {
            return { ok: false, reason: frameFailure(frame), selector: scope, url, title }
          }
          continue
        }
        const { found, ...element } = value
        if (!found) continue
        return { url, title, selector: scope, frame: frameIndex(page, frame), ...element }
      }
      return { ok: false, reason: `没有匹配 ${scope} 的元素`, selector: scope, url, title }
    }

    // frame=all：所有帧的正文按文档顺序拼起来，每段标上帧号
    if (frameArg === 'all') {
      const sections: { frame: number; chars: number }[] = []
      const failedFrames: number[] = []
      let text = ''
      let truncated = false
      for (const frame of frames) {
        const result = await inFrame<{ text: string; chars: number }>(
          frame,
          TEXT_SCRIPT,
          TEXT_MAX_MAX
        )
        if (result === null) {
          // 读不出来的帧必须留下痕迹：否则「这篇文档只有主 frame 的内容」和
          // 「iframe 里的内容被吞了」看起来一模一样
          failedFrames.push(frameIndex(page, frame))
          continue
        }
        if (result.chars === 0) continue
        const index = frameIndex(page, frame)
        const block = `[frame ${index}] ${result.text}`
        const remaining = maxChars - text.length
        if (remaining <= 0) {
          truncated = true
          break
        }
        text += (text.length > 0 ? '\n\n' : '') + block.slice(0, remaining)
        if (block.length > remaining) truncated = true
        sections.push({ frame: index, chars: result.chars })
      }
      return {
        url,
        title,
        frame: 'all',
        text,
        chars: text.length,
        truncated,
        sections,
        ...(failedFrames.length > 0 ? { failedFrames } : {})
      }
    }

    // 没指定帧：主 frame 正文（与旧行为一致）
    const main = frames[0] ?? page.mainFrame()
    const result = await inFrame<{ text: string; chars: number; truncated: boolean }>(
      main,
      TEXT_SCRIPT,
      maxChars
    )
    if (result === null) {
      return { ok: false, reason: frameFailure(main), url, title, frame: frameIndex(page, main) }
    }
    return {
      url,
      title,
      text: result.text,
      chars: result.chars,
      truncated: result.truncated
    }
  }

  if (mode === 'assertText') {
    const needle = toStringValue(args.value)
    const scope = toStringValue(args.selector)
    let miss: (AssertTextMiss & { frame: number }) | null = null
    let unreadable: Frame | null = null
    let readable = 0
    for (const frame of frames) {
      const result = await inFrame<
        { ok: boolean; count?: number } & AssertTextMiss
      >(frame, ASSERT_TEXT_SCRIPT, { needle, scope, excerptChars: 400 })
      if (result === null) {
        if (unreadable === null) unreadable = frame
        continue
      }
      readable += 1
      if (result.ok) {
        return {
          ok: true,
          reason: null,
          needle,
          count: result.count ?? 1,
          frame: frameIndex(page, frame),
          url,
          title
        }
      }
      // 记住首个失败帧的现场，但**继续找**后面的 frame（命中可能在后头）
      if (miss === null) miss = { ...result, frame: frameIndex(page, frame) }
    }
    const fallbackReason = needle
      ? '未找到期望文本'
      : '缺少 value（assertText 需要期望子串）'
    return {
      ok: false,
      reason:
        miss?.reason ??
        (unreadable !== null && readable === 0
          ? frameFailure(unreadable)
          : fallbackReason),
      needle,
      chars: miss?.chars ?? 0,
      excerpt: miss?.excerpt ?? null,
      nearest: miss?.nearest ?? null,
      frame: miss?.frame ?? (unreadable !== null ? frameIndex(page, unreadable) : null),
      url,
      title
    }
  }

  if (mode === 'assertVisible') {
    const selector = toStringValue(args.selector)
    if (!selector) return { ok: false, reason: '缺少 selector', url, title }
    let unreadable: Frame | null = null
    let readable = 0
    for (const frame of frames) {
      const result = await inFrame<{ ok: boolean; reason: string | null }>(
        frame,
        VISIBLE_SCRIPT,
        selector
      )
      if (result === null) {
        if (unreadable === null) unreadable = frame
        continue
      }
      readable += 1
      if (result.ok) {
        return { ok: true, reason: null, selector, url, title, frame: frameIndex(page, frame) }
      }
    }
    return {
      ok: false,
      reason:
        unreadable !== null && readable === 0 ? frameFailure(unreadable) : '元素不存在或不可见',
      selector,
      url,
      title
    }
  }

  // 默认 outline：逐帧聚合，条目带 frame 序号（0 = 主 frame）
  const limit = toInteger(args.limit, OUTLINE_LIMIT_DEFAULT, 1, OUTLINE_LIMIT_MAX)
  const includeHidden = args.includeHidden === true
  const items: OutlineItem[] = []
  const failedFrames: number[] = []
  let total = 0
  let skippedHidden = 0
  for (const frame of frames) {
    const remaining = limit - items.length
    if (remaining <= 0) break
    const result = await inFrame<{
      items: (Omit<OutlineItem, 'frame'> & { hidden?: boolean })[]
      total: number
      skippedHidden: number
    }>(frame, OUTLINE_SCRIPT, { limit: remaining, includeHidden })
    if (!result) {
      failedFrames.push(frameIndex(page, frame))
      continue
    }
    total += result.total
    skippedHidden += result.skippedHidden
    const index = frameIndex(page, frame)
    for (const item of result.items) items.push({ ...item, frame: index })
  }
  if (explicit && failedFrames.length > 0) {
    return {
      ok: false,
      reason: `第 ${failedFrames[0]} 个 frame 读取失败（可能已卸载、跨源受限或脚本执行出错）`,
      url,
      title,
      frame: frameArg
    }
  }
  return {
    url,
    title,
    items,
    total,
    skippedHidden,
    ...(failedFrames.length > 0 ? { failedFrames } : {})
  }
}

interface ResolvedTarget {
  frame: Frame
  locator: Locator
  /** 其它帧里也命中同一 selector 的（0 条 = 没有歧义） */
  others: { frame: number; count: number }[]
}

/**
 * 在 frame 树里找第一个命中 selector 的元素。
 *
 * 先主 frame（绝大多数情况，也最便宜），再按文档顺序看子 frame —— 这就是「能点进
 * iframe」的地方。`first()` 是有意的：strict mode 对重复选择器直接抛错，
 * 而旧实现取的就是第一个。
 *
 * 但「取第一个」有个隐患：`#btnSearch` 这种 id 在多个 iframe 里都存在时，会静默
 * 落到主 frame 的那个上。所以这里把**其它帧的命中数**一起返回，调用方写进回执，
 * 模型看到 `otherFrames` 就知道该用 `frame` 显式指定。
 */
export async function resolveTarget(
  page: Page,
  selector: string,
  only?: FrameArg
): Promise<ResolvedTarget> {
  if (!selector) throw new Error('缺少 selector')
  const selection = pickFrames(page, only)
  if (selection.error !== undefined) throw new Error(selection.error)

  const hits: { frame: Frame; locator: Locator; count: number }[] = []
  for (const frame of selection.frames) {
    const locator = frame.locator(selector).first()
    let count = 0
    try {
      count = await locator.count()
    } catch {
      continue
    }
    if (count > 0) hits.push({ frame, locator, count })
  }

  const first = hits[0]
  if (first === undefined) {
    throw new Error(
      only === undefined
        ? `没有找到匹配 ${selector} 的元素（已搜索主 frame 与全部 ${page.frames().length - 1} 个子 frame）`
        : `第 ${String(only)} 个 frame 里没有匹配 ${selector} 的元素`
    )
  }
  return {
    frame: first.frame,
    locator: first.locator,
    others: hits.slice(1).map(function (hit) {
      return { frame: frameIndex(page, hit.frame), count: hit.count }
    })
  }
}

/** 动作后的稳定等待；`false` = idle 窗口内请求仍未停（轮询/长连接页面）。 */
async function settle(page: Page, waitAfter: string): Promise<boolean> {
  if (waitAfter === 'nav') {
    // 新文档就位 + 资源到位；SPA 路由不会触发导航，所以超时就当好了
    await page
      .waitForLoadState('domcontentloaded', { timeout: ACTION_TIMEOUT_MS })
      .catch(function () {
        return undefined
      })
    await page.waitForLoadState('load', { timeout: ACTION_TIMEOUT_MS }).catch(function () {
      return undefined
    })
    return true
  }
  if (waitAfter === 'idle') {
    try {
      await page.waitForLoadState('networkidle', { timeout: SETTLE_IDLE_TIMEOUT_MS })
      return true
    } catch {
      return false
    }
  }
  return true
}

/**
 * `waitAfter: 'idle'` 的回执字段。
 *
 * 没等到 idle 不是失败：页面在轮询时这是常态。但必须让模型看见，否则它会以为
 * 「点了没反应」，或者再补一个必然超时的 networkIdle。
 */
function idleNote(waitAfter: string, idleReached: boolean): Record<string, unknown> {
  if (waitAfter !== 'idle') return {}
  return idleReached
    ? { idleReached: true }
    : {
        idleReached: false,
        idleHint:
          '等待窗口内页面仍在发请求（轮询 / 长连接不会 idle）；要等具体结果请用 wait 的 selector / visible'
      }
}

/** 动页面：click / dblclick / type / append / clear / press / scroll / hover / reload / select / check / uncheck */
export async function actPage(page: Page, args: ActArgs): Promise<Record<string, unknown>> {
  const action = toStringValue(args.action)
  const selector = toStringValue(args.selector)
  const value = toStringValue(args.value)
  const waitAfter = toStringValue(args.waitAfter)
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
    // 不传像素时走 600px 一步；回执里区分「本次滚了多少」与「现在在哪」
    const pixels = Number(value) || 600
    const scrollY = await page.mainFrame().evaluate(function (amount: number) {
      const scope = globalThis as unknown as {
        scrollBy: (x: number, y: number) => void
        scrollY: number
      }
      scope.scrollBy(0, amount)
      return scope.scrollY
    }, pixels)
    return {
      ok: true,
      action,
      value: pixels,
      scrolledBy: pixels,
      scrollY,
      elapsedMs: Date.now() - started
    }
  }

  if (action === 'press' && !selector) {
    await page.keyboard.press(value)
    return { ok: true, action, value, elapsedMs: Date.now() - started }
  }

  const target = await resolveTarget(page, selector, toFrameArg(args.frame))
  const frame = frameIndex(page, target.frame)
  // 其它帧里也有同名元素时一并报回去：跨 iframe 撞名只能靠 frame 显式消歧
  const ambiguity = target.others.length > 0 ? { otherFrames: target.others } : {}

  if (action === 'click') {
    // 先按正常可交互性检查点；超时再 force（旧实现也有同样的降级链）
    try {
      await target.locator.click({ timeout: ACTION_TIMEOUT_MS })
      const idleReached = await settle(page, waitAfter)
      return {
        ok: true,
        action,
        selector,
        frame,
        mode: 'playwright',
        ...ambiguity,
        ...idleNote(waitAfter, idleReached),
        elapsedMs: Date.now() - started
      }
    } catch (error) {
      await target.locator.click({ force: true, timeout: ACTION_TIMEOUT_MS })
      const idleReached = await settle(page, waitAfter)
      return {
        ok: true,
        action,
        selector,
        frame,
        mode: 'force',
        reason: error instanceof Error ? error.message.split('\n')[0] : String(error),
        ...ambiguity,
        ...idleNote(waitAfter, idleReached),
        elapsedMs: Date.now() - started
      }
    }
  }

  if (action === 'dblclick') {
    await target.locator.dblclick({ timeout: ACTION_TIMEOUT_MS })
    const idleReached = await settle(page, waitAfter)
    return {
      ok: true,
      action,
      selector,
      frame,
      ...ambiguity,
      ...idleNote(waitAfter, idleReached),
      elapsedMs: Date.now() - started
    }
  }

  if (action === 'type') {
    // **覆盖**式输入：fill 会先清空再写。要追加用 append。
    await target.locator.fill(value, { timeout: ACTION_TIMEOUT_MS })
    return {
      ok: true,
      action,
      selector,
      frame,
      value,
      mode: 'overwrite',
      ...ambiguity,
      elapsedMs: Date.now() - started
    }
  }

  if (action === 'append') {
    // 逐字符敲：触发 pressed 事件链（一些控件只认 keydown 而不是 input）
    await target.locator.pressSequentially(value, { timeout: ACTION_TIMEOUT_MS })
    return {
      ok: true,
      action,
      selector,
      frame,
      value,
      mode: 'append',
      ...ambiguity,
      elapsedMs: Date.now() - started
    }
  }

  if (action === 'clear') {
    await target.locator.fill('', { timeout: ACTION_TIMEOUT_MS })
    return { ok: true, action, selector, frame, ...ambiguity, elapsedMs: Date.now() - started }
  }

  if (action === 'check' || action === 'uncheck') {
    const checked = action === 'check'
    // setChecked 会先看当前状态，已经是目标态就不点 —— 比一个裸 click 可靠
    await target.locator.setChecked(checked, { timeout: ACTION_TIMEOUT_MS })
    return {
      ok: true,
      action,
      selector,
      frame,
      checked,
      ...ambiguity,
      elapsedMs: Date.now() - started
    }
  }

  if (action === 'press') {
    await target.locator.press(value, { timeout: ACTION_TIMEOUT_MS })
    return { ok: true, action, selector, frame, value, ...ambiguity, elapsedMs: Date.now() - started }
  }

  if (action === 'hover') {
    await target.locator.hover({ timeout: ACTION_TIMEOUT_MS })
    return { ok: true, action, selector, frame, ...ambiguity, elapsedMs: Date.now() - started }
  }

  if (action === 'select') {
    // value 可以是 option value 也可以是可见文案：先按 value 试，失败再按 label 试
    try {
      const picked = await target.locator.selectOption({ value }, { timeout: ACTION_TIMEOUT_MS })
      return {
        ok: true,
        action,
        selector,
        frame,
        value,
        picked,
        ...ambiguity,
        elapsedMs: Date.now() - started
      }
    } catch {
      const picked = await target.locator.selectOption(
        { label: value },
        { timeout: ACTION_TIMEOUT_MS }
      )
      return {
        ok: true,
        action,
        selector,
        frame,
        value,
        picked,
        ...ambiguity,
        elapsedMs: Date.now() - started
      }
    }
  }

  throw new Error(
    `不支持的 action：${action || '(空)'}（可用：click / dblclick / type / append / clear / press / scroll / hover / reload / select / check / uncheck）`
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
        reason:
          '等待 networkIdle 超时：页面一直有在飞请求（轮询 / 长连接 / 第三方脚本不会 idle）。改用 selector / visible，或直接等某个接口的响应',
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
    const target = await resolveTarget(page, selector, toFrameArg(args.frame))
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
      ...(target.others.length > 0 ? { otherFrames: target.others } : {}),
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
