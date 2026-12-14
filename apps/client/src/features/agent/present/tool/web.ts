/**
 * 联网工具结果 → 引用来源（title/href/domain）。
 */

import { toDomain } from '@cogito/design/assistant/web-search-state'
import { isWebTool } from '@/features/agent/tool-labels'

import { firstString, parseToolOutputText, toRecord } from './shared'

const HTTP_URL = /https?:\/\/[^\s)\]"']+/g

export interface WebSource {
  title: string
  href: string
  /** 展示用域名（元素行右侧的等宽标签） */
  domain: string
}

const WEB_QUERY_KEYS = [
  'query',
  'q',
  'search',
  'searchQuery',
  'search_query',
  'keyword',
  'keywords'
] as const

/** 结构化来源里认的字段：链接与标题各一组 */

const WEB_HREF_KEYS = ['url', 'href', 'link', 'uri', 'source_url'] as const

const WEB_TITLE_KEYS = ['title', 'name', 'heading', 'label', 'page_title'] as const

/** 结果常挂在某一层数组下：这些键继续往下钻（`{results: []}` / `{data: {sources: []}}`） */

const WEB_SOURCE_KEYS = [
  'results',
  'sources',
  'items',
  'links',
  'pages',
  'entries',
  'references',
  'data'
] as const

/** markdown 链接：标题比 URL 好读，能拆就拆 */

const MARKDOWN_LINK = /\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)/g

/** 查询词（`args.query` 一类的字段）：联网检索与库内检索共用同一套键名 */

export function extractQuery(args: unknown): string | null {
  const record = toRecord(args)
  if (!record) return null
  return firstString(record, [...WEB_QUERY_KEYS])
}

/** 联网检索的查询词（历史名字，与 `extractQuery` 同一实现） */

export const extractWebQuery = extractQuery

function isHttpUrl(value: string): boolean {
  return /^https?:\/\//i.test(value)
}

function toWebSource(href: string, title?: string | null): WebSource {
  const url = href.trim()
  return { title: (title ?? '').trim() || url, href: url, domain: toDomain(url) }
}

/**
 * 结构化结果 → 来源行：数组逐条取，对象往下钻一层。
 *
 * 联网检索的返回形状各家不同（`{results: [{title, url}]}` / `{data: {sources: [...]}}` /
 * 直接一个数组），所以按「认字段 + 钻一层」处理，不给 provider 写分支。
 */

function collectWebSources(value: unknown, out: WebSource[], depth: number): void {
  if (depth > 3 || value === null || value === undefined) return
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) collectWebSources(value[i], out, depth + 1)
    return
  }
  const record = toRecord(value)
  if (!record) return
  const href = firstString(record, [...WEB_HREF_KEYS])
  if (href && isHttpUrl(href)) {
    out.push(toWebSource(href, firstString(record, [...WEB_TITLE_KEYS])))
  }
  for (let i = 0; i < WEB_SOURCE_KEYS.length; i += 1) {
    const nested = record[WEB_SOURCE_KEYS[i]]
    if (nested && typeof nested === 'object') collectWebSources(nested, out, depth + 1)
  }
}

/** 结果是「被序列化过的 JSON 字符串」时先解一层（ACP 的 content 块常这样） */

export function parseEmbeddedJson(text: string): unknown {
  const trimmed = text.trim()
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return null
  try {
    return JSON.parse(trimmed)
    // eslint-disable-next-line ith/catch-must-report -- 解析失败只说明「不是编码过的 JSON」，属预期分支，逐条上报会刷屏
  } catch {
    return null
  }
}

/**
 * 联网检索的来源清单：结构化优先，文本兜底。
 *
 * 结构化（`result` 或结果里编码的 JSON）能拿到**标题** —— 这是 `web-search` 元素
 * 每行最要紧的那半截；只有文本时才退回「markdown 链接 → 裸 URL」，那时标题只能退化成
 * URL 本身。参数里的 `url`（`web_fetch` 这类单页抓取）排最前：它就是这次读的
 * 那一个来源。
 */

export function parseWebSources(
  toolName: string,
  args: unknown,
  result: unknown,
  outputText?: string
): readonly WebSource[] {
  if (!isWebTool(toolName)) return []

  const found: WebSource[] = []
  const record = toRecord(result)
  if (record) collectWebSources(record, found, 0)
  if (typeof result === 'string') {
    const embedded = parseEmbeddedJson(result)
    if (embedded) collectWebSources(embedded, found, 0)
  }

  const argRecord = toRecord(args)
  const argUrl = argRecord && firstString(argRecord, ['url', 'href', 'uri'])
  if (argUrl && isHttpUrl(argUrl)) {
    /*
     * 结构化结果里已经有这个链接时**别插队**：参数里能给的只有搜索词，
     * 排在最前会把后面那条真标题挤掉（去重按 href，先入列的算数），
     * 于是单页抓取的来源行标题变成了一串查询词。
     */
    const known = found.some(function (source) {
      return source.href === argUrl
    })
    if (!known) found.unshift(toWebSource(argUrl, extractWebQuery(args)))
  }

  if (found.length === 0) {
    const text = outputText ?? parseToolOutputText(result)
    MARKDOWN_LINK.lastIndex = 0
    let match = MARKDOWN_LINK.exec(text)
    while (match !== null) {
      found.push(toWebSource(match[2], match[1]))
      match = MARKDOWN_LINK.exec(text)
    }
    const urls = text.match(HTTP_URL) ?? []
    for (let i = 0; i < urls.length; i += 1) found.push(toWebSource(urls[i]))
  }

  const rows: WebSource[] = []
  const seen = new Set<string>()
  for (let i = 0; i < found.length; i += 1) {
    const source = found[i]
    if (seen.has(source.href)) continue
    seen.add(source.href)
    rows.push(source)
  }
  return rows
}

/** 日历工具返回的日程列表键名（`cogito_calendar_read` 可能直接给数组，也可能包一层） */
