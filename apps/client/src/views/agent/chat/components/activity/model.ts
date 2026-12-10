/**
 * 活动流模型（纯函数）：把一次 tool-call 归一成「一行活动」，再把一串活动合成分区头。
 *
 * 目标不是「再包一层组件」，而是把**分类 / 动词 / 对象 / 统计**从渲染里彻底拆出来：
 * - 渲染层只认 `ActivityRow`（一行）与 `ActivitySection`（分区），不再 if 链分派 8 种卡；
 * - 分类口径只有这一份（旧代码里 `tool-labels` / `parse-tool-result` / `tool-timeline` / `tool-activity`
 *   各判一套状态与图标，同一调用在不同卡里可能显示成不同状态）；
 * - 统计（±行 / 命中数 / 耗时）在这里统一取，视图不再各自解析结果。
 *
 * 兼容策略：解析仍复用已测过的 `parse-tool-result` 纯函数（写 diff 统计、web 来源、检索命中），
 * 等它们迁到独立 lib 后再把 import 换成新路径；这里不复制实现。
 */
import type { ActivityStat, ActivityStatTone } from '@cogito/design/assistant/activity-row'

import {
  isBrowserTool,
  isCalendarTool,
  isReadTool,
  isRetrievalTool,
  isSearchTool,
  isShellTool,
  isSubagentTool,
  isWebTool,
  toAgentToolLabel,
  usesWriteCard
} from '@/features/agent/tool-labels'
import { summarize } from '@/views/agent/chat/components/tool-card-format'
import {
  findWritePath,
  parseRetrievalHits,
  parseWebSources,
  parseWriteDiffStat
} from '@/views/agent/chat/components/parse-tool-result'
import { toShellCommand } from '@/views/agent/chat/components/tool-output'

type ActivityKind =
  | 'read'
  | 'search'
  | 'edit'
  | 'run'
  | 'web'
  | 'browser'
  | 'retrieval'
  | 'calendar'
  | 'subagent'
  | 'other'

interface ToolActivityMeta {
  kind: ActivityKind
  icon: string
  /** 中文动词（「读取文件」「运行命令」），来自 `toAgentToolLabel` */
  verb: string
  /** 等宽对象：路径 / 命令 / 查询 */
  target: string
  stats: ActivityStat[]
  failed: boolean
}

interface ActivitySectionSummary {
  label: string
  icon: string
  /** `5 步` */
  meta: string
  stats: ActivityStat[]
}

const KIND_META: Record<ActivityKind, { icon: string; section: string }> = {
  read: { icon: 'lucide:file-text', section: '探索' },
  search: { icon: 'lucide:search', section: '探索' },
  edit: { icon: 'lucide:file-pen-line', section: '编辑' },
  run: { icon: 'lucide:square-terminal', section: '运行' },
  web: { icon: 'lucide:globe', section: '检索' },
  browser: { icon: 'lucide:compass', section: '浏览' },
  retrieval: { icon: 'lucide:book-open', section: '检索' },
  calendar: { icon: 'lucide:calendar-clock', section: '日程' },
  subagent: { icon: 'lucide:bot', section: '子任务' },
  other: { icon: 'lucide:wrench', section: '动作' }
}

/**
 * 子任务状态（Rust `agents::Status` 的 lower-case 序列化）→ 中文标签 + 色调。
 *
 * `wait` / `result` 的返回体里也带 `status`，所以这张表既给行内统计用，也给详情卡的状态药丸用。
 */
const SUBAGENT_STATUS: Record<
  string,
  { label: string; tone: ActivityStatTone; active: boolean }
> = {
  queued: { label: '排队中', tone: 'muted', active: true },
  running: { label: '执行中', tone: 'warning', active: true },
  done: { label: '已完成', tone: 'success', active: false },
  failed: { label: '失败', tone: 'danger', active: false },
  cancelled: { label: '已取消', tone: 'muted', active: false }
}

/** 未知状态返回 `null`（模型可能塞任意字符串，不硬编码成「失败」） */
function toSubagentStatus(
  value: unknown
): { label: string; tone: ActivityStatTone; active: boolean } | null {
  if (typeof value !== 'string') return null
  return SUBAGENT_STATUS[value.trim().toLowerCase()] ?? null
}

function toRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object') return null
  return value as Record<string, unknown>
}

/** 结果可能是被序列化过的 JSON 字符串（工具走 MCP 文本通道时这么回来） */
function toOutputRecord(value: unknown): Record<string, unknown> | null {
  const record = toRecord(value)
  if (record) return record
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed.startsWith('{')) return null
  try {
    return toRecord(JSON.parse(trimmed))
  } catch (error) {
    console.warn('[agent/activity] 工具结果不是合法 JSON，按原文展示', error)
    return null
  }
}

function firstString(record: Record<string, unknown> | null, keys: readonly string[]): string {
  if (!record) return ''
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return ''
}

function toActivityKind(toolName: string): ActivityKind {
  const lower = toolName.toLowerCase()
  if (usesWriteCard(toolName)) return 'edit'
  if (isShellTool(toolName)) return 'run'
  // 浏览器工具名里带 `read` / `act`，必须排在 read 之前，否则会被当成「读文件」
  if (isBrowserTool(toolName)) return 'browser'
  if (isWebTool(toolName)) return 'web'
  if (isRetrievalTool(toolName)) return 'retrieval'
  // `wait` / `result` 只认分派那一类的工具名会漏：它们同属「子任务」这条线
  if (isSubagentTool(toolName)) return 'subagent'
  if (lower.includes('agent_wait') || lower.includes('agent_result')) return 'subagent'
  if (isCalendarTool(toolName)) return 'calendar'
  // `cogito_workspace_search` 不在 `isSearchTool` 的白名单里（那是给「按名字分卡」用的）：
  // 活动流只需要「是在搜索」，名字里带 search 且不是检索类就走探索。
  if (isSearchTool(toolName) || lower.includes('search')) return 'search'
  if (isReadTool(toolName)) return 'read'
  return 'other'
}

/** 去掉协议头与末尾斜杠：行内对象区窄，`https://` 占 8 个字符却不带信息 */
function trimURL(value: string): string {
  return value.replace(/^https?:\/\//i, '').replace(/\/$/, '')
}

/** tab 标签可能是占位值 `active`，不是可读对象 */
function firstTabLabel(record: Record<string, unknown> | null): string {
  const value = firstString(record, ['tab', 'label'])
  return value === 'active' ? '' : value
}

/** 对象：优先「这一行最关键的名词」，没有再退回参数里的第一个可读字段 */
function findTarget(
  kind: ActivityKind,
  toolName: string,
  args: unknown,
  result: unknown
): string {
  const record = toRecord(args)
  const output = toOutputRecord(result)
  if (kind === 'read' || kind === 'edit') return findWritePath(args) ?? firstString(record, ['path', 'filePath', 'file_path'])
  if (kind === 'run') return toShellCommand(args)?.command ?? ''
  if (kind === 'search') return firstString(record, ['pattern', 'query', 'q'])
  if (kind === 'web' || kind === 'retrieval') return firstString(record, ['query', 'q', 'url'])
  if (kind === 'browser') {
    const url = firstString(record, ['url', 'href']) || firstString(output, ['url'])
    if (url) return trimURL(url)
    return (
      firstString(record, ['selector']) ||
      firstString(record, ['action', 'mode']) ||
      firstString(output, ['title']) ||
      firstTabLabel(record) ||
      firstString(output, ['tab', 'label'])
    )
  }
  if (kind === 'subagent') {
    // wait / result 的结果里才有 title；spawn 只有 args 里有 prompt
    return (
      firstString(output, ['title']) ||
      firstString(record, ['title']) ||
      firstString(record, ['prompt', 'description']) ||
      firstString(output, ['jobID', 'id'])
    )
  }
  return firstString(output, ['title', 'description']) || summarize(args) || toAgentToolLabel(toolName)
}

function formatMs(raw: number): string {
  return raw >= 1000 ? `${(raw / 1000).toFixed(1)}s` : `${Math.round(raw)}ms`
}

function toDurationStat(result: unknown): ActivityStat | null {
  const record = toRecord(result)
  if (!record) return null
  const raw = record.elapsedMs ?? record.elapsed_ms
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return null
  return { key: 'elapsed', label: formatMs(raw) }
}

function toCountStat(result: unknown, key: string): ActivityStat | null {
  const record = toRecord(result)
  if (!record) return null
  const raw = record.count ?? record.total
  if (typeof raw === 'number' && Number.isFinite(raw)) return { key, label: `${raw}` }
  return null
}

/**
 * 结果里的行级改动（`cogito_workspace_patch` 把每处替换的增删行放在 `matches[]` 里）。
 *
 * 参数侧只能拿到「写整段 / old→new」的 diff；定点替换的落点在结果里，不在参数里。
 */
function toResultDiffStat(result: unknown): { added: number; removed: number } | null {
  const record = toOutputRecord(result)
  const matches = Array.isArray(record?.matches) ? record.matches : []
  let added = 0
  let removed = 0
  for (const match of matches) {
    const row = toRecord(match)
    if (typeof row?.addedLines === 'number') added += row.addedLines
    if (typeof row?.removedLines === 'number') removed += row.removedLines
  }
  return added > 0 || removed > 0 ? { added, removed } : null
}

function toStats(
  kind: ActivityKind,
  toolName: string,
  args: unknown,
  result: unknown
): ActivityStat[] {
  if (kind === 'edit') {
    // 定点替换的落点在结果里（参数只有锚点与替换文本），结果有 matches 就以它为准
    const stat = toResultDiffStat(result) ?? parseWriteDiffStat(args)
    if (!stat) return []
    const stats: ActivityStat[] = []
    if (stat.added > 0) stats.push({ key: 'added', label: `+${stat.added}`, tone: 'success' })
    if (stat.removed > 0) stats.push({ key: 'removed', label: `−${stat.removed}`, tone: 'danger' })
    return stats
  }
  if (kind === 'run') {
    const stats: ActivityStat[] = []
    // 等到超时还没静下来（如 `npm run dev`）：输出只是到目前为止的部分，得说明白
    if (toOutputRecord(result)?.isRunning === true) {
      stats.push({ key: 'running', label: '仍在运行', tone: 'warning' })
    }
    const elapsed = toDurationStat(result)
    if (elapsed) stats.push(elapsed)
    return stats
  }
  if (kind === 'search') {
    const count = toCountStat(result, 'hits')
    if (count) return [{ key: 'hits', label: `${count.label} 处` }]
    return []
  }
  if (kind === 'web') {
    const count = parseWebSources(toolName, args, result, '').length
    return count > 0 ? [{ key: 'sources', label: `${count} 来源` }] : []
  }
  if (kind === 'browser') {
    const record = toOutputRecord(result)
    const stats: ActivityStat[] = []
    const total =
      typeof record?.total === 'number'
        ? record.total
        : Array.isArray(record?.items)
          ? record.items.length
          : 0
    if (total > 0) stats.push({ key: 'elements', label: `${total} 元素` })
    if (typeof record?.chars === 'number' && record.chars > 0) {
      stats.push({ key: 'chars', label: `${record.chars} 字` })
    }
    const elapsed = toDurationStat(result)
    if (elapsed) stats.push(elapsed)
    return stats
  }
  if (kind === 'subagent') {
    const record = toOutputRecord(result)
    const stats: ActivityStat[] = []
    const status = toSubagentStatus(record?.status)
    if (status) stats.push({ key: 'subagent', label: status.label, tone: status.tone })
    if (typeof record?.waitedMs === 'number' && record.waitedMs > 0) {
      stats.push({ key: 'waited', label: `等 ${formatMs(record.waitedMs)}` })
    }
    return stats
  }
  if (kind === 'retrieval') {
    const count = parseRetrievalHits(result).length
    return count > 0 ? [{ key: 'chunks', label: `${count} 段` }] : []
  }
  if (kind === 'read') {
    const record = toRecord(result)
    const lines = record?.totalLines
    if (typeof lines === 'number' && lines > 0) return [{ key: 'lines', label: `${lines} 行` }]
  }
  return []
}

/** 一次 tool-call → 一行活动（分类 / 动词 / 对象 / 统计 / 是否失败） */
function toToolActivity(input: {
  toolName: string
  args: unknown
  result: unknown
  isError?: boolean
}): ToolActivityMeta {
  const kind = toActivityKind(input.toolName)
  return {
    kind,
    icon: KIND_META[kind].icon,
    verb: toAgentToolLabel(input.toolName),
    target: findTarget(kind, input.toolName, input.args, input.result),
    stats: toStats(kind, input.toolName, input.args, input.result),
    failed: input.isError === true
  }
}

/** 一串活动 → 分区头（名称 / 图标 / 步数 / 聚合统计） */
function toSectionSummary(metas: readonly ToolActivityMeta[]): ActivitySectionSummary {
  const kinds = new Set(metas.map((meta) => meta.kind))
  const single = kinds.size === 1 ? metas[0]?.kind : undefined
  const icon = single ? KIND_META[single].icon : 'lucide:activity'
  const label = single ? KIND_META[single].section : '动作'

  let added = 0
  let removed = 0
  for (const meta of metas) {
    for (const stat of meta.stats) {
      if (stat.key === 'added') added += Number.parseInt(stat.label.slice(1), 10) || 0
      if (stat.key === 'removed') removed += Number.parseInt(stat.label.slice(1), 10) || 0
    }
  }
  const failed = metas.filter((meta) => meta.failed).length
  const stats: ActivityStat[] = []
  if (added > 0) stats.push({ key: 'added', label: `+${added}`, tone: 'success' })
  if (removed > 0) stats.push({ key: 'removed', label: `−${removed}`, tone: 'danger' })
  if (failed > 0) stats.push({ key: 'failed', label: `${failed} 失败`, tone: 'danger' })

  return { label, icon, meta: `${metas.length} 步`, stats }
}

/**
 * 整轮一行构成：`探索 8 · 编辑 3 (+120 −30) · 运行 4 · 1 失败`。
 *
 * 只给**结算后收起**的过程折叠条用（跑的时候那一行是「当前这一步」）。
 * 与 `toSectionSummary` 的区别：这里按语义分区合并，而不是按「连续同类」分块。
 */
function toTurnDetail(metas: readonly ToolActivityMeta[]): string {
  if (metas.length === 0) return ''
  const counts = new Map<string, number>()
  let added = 0
  let removed = 0
  let failed = 0
  for (const meta of metas) {
    const label = KIND_META[meta.kind].section
    counts.set(label, (counts.get(label) ?? 0) + 1)
    if (meta.failed) failed += 1
    for (const stat of meta.stats) {
      if (stat.key === 'added') added += Number.parseInt(stat.label.slice(1), 10) || 0
      if (stat.key === 'removed') removed += Number.parseInt(stat.label.slice(1), 10) || 0
    }
  }
  const parts: string[] = []
  for (const [label, count] of counts) {
    if (label === '编辑' && (added > 0 || removed > 0)) {
      parts.push(`编辑 ${count} (+${added} −${removed})`)
      continue
    }
    parts.push(`${label} ${count}`)
  }
  if (failed > 0) parts.push(`${failed} 失败`)
  return parts.join(' · ')
}

/** 分区切片：一个 group 里按**语义分区**再切成若干段，每段渲染一个 `ActivitySection` */
interface ActivitySectionSlice {
  key: string
  label: string
  icon: string
  meta: string
  stats: ActivityStat[]
  indices: number[]
  metas: ToolActivityMeta[]
}

interface ToolPartLike {
  type?: unknown
  toolName?: unknown
  args?: unknown
  result?: unknown
  isError?: unknown
}

/**
 * 把一个连续的 tool group 按语义分区切开（探索 / 编辑 / 运行 / 检索 / 子任务…）。
 *
 * 同一个 group 里经常是「读 2 → 写 1 → 跑 1 → 再读 1」：只写一个「动作 N 步」会把阶段读没了。
 * 这里按出现顺序切段，段内保持原顺序；渲染层每段一个分区头 + 原样的活动行。
 */
function splitToolSections(
  parts: readonly ToolPartLike[],
  indices: readonly number[]
): ActivitySectionSlice[] {
  const slices: ActivitySectionSlice[] = []
  for (const index of indices) {
    const part = parts[index]
    if (part?.type !== 'tool-call' || typeof part.toolName !== 'string') continue
    const meta = toToolActivity({
      toolName: part.toolName,
      args: part.args,
      result: part.result,
      isError: part.isError === true
    })
    const label = KIND_META[meta.kind].section
    const last = slices[slices.length - 1]
    if (last && last.label === label) {
      last.indices.push(index)
      last.metas.push(meta)
      continue
    }
    slices.push({
      key: `${label}:${index}`,
      label,
      icon: KIND_META[meta.kind].icon,
      meta: '',
      stats: [],
      indices: [index],
      metas: [meta]
    })
  }
  for (const slice of slices) {
    const summary = toSectionSummary(slice.metas)
    slice.meta = summary.meta
    slice.stats = summary.stats
    // 图标跟**段内首个动作**走：同一分区里常混着读与搜（都叫「探索」），
    // 用 `toSectionSummary` 的混合兜底图标（activity）反而把阶段读没了。
    slice.icon = slice.metas[0]?.icon ?? summary.icon
  }
  return slices
}

export {
  KIND_META,
  SUBAGENT_STATUS,
  splitToolSections,
  toActivityKind,
  toSectionSummary,
  toSubagentStatus,
  toToolActivity,
  toTurnDetail
}
export type { ActivityKind, ActivitySectionSlice, ActivitySectionSummary, ToolActivityMeta }
