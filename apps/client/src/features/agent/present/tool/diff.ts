/**
 * 写工具的行级 diff：参数里的 before/after 取对、LCS 切行、统计增删。
 */

import { fetchLineDiff } from '@/features/agent/tool-ipc'
import { canUseTauriIpc } from '@/features/window/shell-mode'

import { firstRawString, firstString, toRecord } from './shared'

export interface WriteDiffStat {
  added: number
  removed: number
}

export type WriteDiffKind = 'context' | 'added' | 'removed'

export interface WriteDiffLine {
  kind: WriteDiffKind
  text: string
}

export interface WriteCodeDiff {
  filename: string
  additions: number
  deletions: number
  lines: readonly WriteDiffLine[]
}

const WRITE_OLD_KEYS = [
  'old_string',
  'oldString',
  'oldText',
  'before',
  'old_content'
] as const

const WRITE_NEW_KEYS = [
  'new_string',
  'newString',
  'newText',
  'after',
  'contents',
  'content',
  'new_content'
] as const

/** 超过此乘积不做 LCS，退回整段删+增，避免大文件卡主线程 */

const LINE_DIFF_LCS_CAP = 200_000

/** 各工具族允许的专项渲染；只剩目录列举（结构确定，不靠正文猜） */

export function findWritePath(args: unknown): string | null {
  const record = toRecord(args)
  if (!record) return null
  const direct = firstString(record, ['filePath', 'path', 'file_path', 'target'])
  if (direct) return direct
  // 多文件 patch：卡片先用第一个文件作标题（全部路径见审阅树）
  const files = record.files
  if (!Array.isArray(files)) return null
  for (const item of files) {
    const row = toRecord(item)
    if (!row) continue
    const path = firstString(row, ['filePath', 'path', 'file_path', 'target'])
    if (path) return path
  }
  return null
}

function splitDiffLines(text: string): string[] {
  if (!text) return []
  return text.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n')
}

/**
 * 未 trim 的 before / after 原文（审阅按块保留用）。
 *
 * `findWriteTextPair` 会把整段文本 trim 掉，渲染 diff 无所谓；但「按块保留」要把结果写回文件，
 * 首行缩进与结尾换行必须原样带回去，所以这条路单独取原文。
 */

export function parseWriteTexts(args: unknown): { before: string | null; after: string | null } {
  const record = toRecord(args)
  if (!record) return { before: null, after: null }
  return {
    before: firstRawString(record, [...WRITE_OLD_KEYS]),
    after: firstRawString(record, [...WRITE_NEW_KEYS])
  }
}

/** 整文件 before / after 的键：`old_string` / `oldText` 是片段级，不在此列 */

const WHOLE_FILE_OLD_KEYS = ['before', 'old_content'] as const

const WHOLE_FILE_NEW_KEYS = ['after', 'new_content'] as const

/** 片段级改动的旧／新正文（goose `edit` 的 `old_string` / `new_string`、本地 `oldText` / `newText`） */

const FRAGMENT_OLD_KEYS = ['old_string', 'oldString', 'oldText'] as const

const FRAGMENT_NEW_KEYS = ['new_string', 'newString', 'newText'] as const

/**
 * 整文件的 before / after 原文（按块审阅用）。
 *
 * 与 `parseWriteTexts` 的区别：这里**不认片段级键**。拿 `old_string` 当 before 去重建全文，
 * 写回去就是「整个文件只剩那一段」—— 这就是「审阅按钮点了必失败」的来源。
 */

export function parseWholeFileTexts(args: unknown): { before: string | null; after: string | null } {
  const record = toRecord(args)
  if (!record) return { before: null, after: null }
  return {
    before: firstRawString(record, [...WHOLE_FILE_OLD_KEYS]),
    after: firstRawString(record, [...WHOLE_FILE_NEW_KEYS])
  }
}

/** 片段级的一段 old → new；缺任一侧就不是「定点替换」形态 */

export function parseFragmentPair(args: unknown): WriteTextPair | null {
  const record = toRecord(args)
  if (!record) return null
  const before = firstRawString(record, [...FRAGMENT_OLD_KEYS])
  const after = firstRawString(record, [...FRAGMENT_NEW_KEYS])
  if (before === null || after === null) return null
  return { before, after }
}

/** 定点替换的批改数组（`cogito_workspace_patch` 的 `edits: [{ oldText, newText }]`） */

const WRITE_EDITS_KEYS = ['edits', 'replacements', 'changes'] as const

/** 一段改动的原文：before 为空 = 新建 / 整段写入，after 为空 = 只删不改 */

export interface WriteTextPair {
  before: string
  after: string
}

/** `edits[]` 里逐段的 before / after 原文；不是批改形态就给空数组 */

function readEditPairs(args: unknown): readonly WriteTextPair[] {
  const record = toRecord(args)
  if (!record) return []
  // 多文件 patch：把每个文件的 edits 拍平，写卡能看到全部改动
  const files = record.files
  if (Array.isArray(files)) {
    const flattened: WriteTextPair[] = []
    for (const item of files) {
      flattened.push(...readEditPairs(item))
    }
    if (flattened.length > 0) return flattened
  }
  for (const key of WRITE_EDITS_KEYS) {
    const list = record[key]
    if (!Array.isArray(list)) continue
    const pairs: WriteTextPair[] = []
    for (const item of list) {
      const row = toRecord(item)
      if (!row) continue
      const before = firstRawString(row, [...WRITE_OLD_KEYS])
      const after = firstRawString(row, [...WRITE_NEW_KEYS])
      if (before === null && after === null) continue
      pairs.push({ before: before ?? '', after: after ?? '' })
    }
    if (pairs.length > 0) return pairs
  }
  return []
}

/**
 * 写工具的「原文对」清单：一段 = 一处改动。
 *
 * 三种真实形态都要认，漏一种那张写卡就会静默退回通用行（CodeDiff / 回合小结一起消失）：
 * - `cogito_workspace_write`：`{ path, content }` —— 只有写完之后的样子（before 未知）；
 * - `cogito_workspace_patch`：`{ path, edits: [{ oldText, newText }] }` —— 一次调用改好几处；
 * - goose `edit`：`{ old_string, new_string }`；带 before + after 的工具按整文件处理。
 */

export function readWritePairs(args: unknown): readonly WriteTextPair[] {
  const edits = readEditPairs(args)
  if (edits.length > 0) return edits
  const { before, after } = parseWriteTexts(args)
  if (before === null && after === null) return []
  return [{ before: before ?? '', after: after ?? '' }]
}

/**
 * 行级 LCS → unified DiffLine；过大时退回整段删+增。
 * 生产路径优先走 Rust `agentTool:lineDiff`（见 `tool-line-diff.ts`）；
 * 本函数保留给单测与非 Tauri 回落。
 */

export function buildLineDiff(
  oldText: string,
  newText: string
): { lines: WriteDiffLine[]; additions: number; deletions: number } {
  if (oldText === newText) {
    const lines = splitDiffLines(oldText).map(function (text) {
      return { kind: 'context' as const, text }
    })
    return { lines, additions: 0, deletions: 0 }
  }

  const oldLines = splitDiffLines(oldText)
  const newLines = splitDiffLines(newText)

  if (oldLines.length === 0) {
    return {
      lines: newLines.map(function (text) {
        return { kind: 'added' as const, text }
      }),
      additions: newLines.length,
      deletions: 0
    }
  }
  if (newLines.length === 0) {
    return {
      lines: oldLines.map(function (text) {
        return { kind: 'removed' as const, text }
      }),
      additions: 0,
      deletions: oldLines.length
    }
  }

  if (oldLines.length * newLines.length > LINE_DIFF_LCS_CAP) {
    return {
      lines: [
        ...oldLines.map(function (text) {
          return { kind: 'removed' as const, text }
        }),
        ...newLines.map(function (text) {
          return { kind: 'added' as const, text }
        })
      ],
      additions: newLines.length,
      deletions: oldLines.length
    }
  }

  const rows = oldLines.length
  const cols = newLines.length
  const dp: Uint32Array[] = Array.from({ length: rows + 1 }, function () {
    return new Uint32Array(cols + 1)
  })
  for (let i = 1; i <= rows; i += 1) {
    const row = dp[i]
    const prev = dp[i - 1]
    const oldLine = oldLines[i - 1]
    for (let j = 1; j <= cols; j += 1) {
      row[j] =
        oldLine === newLines[j - 1]
          ? prev[j - 1] + 1
          : Math.max(prev[j], row[j - 1])
    }
  }

  const reversed: WriteDiffLine[] = []
  let i = rows
  let j = cols
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && oldLines[i - 1] === newLines[j - 1]) {
      reversed.push({ kind: 'context', text: oldLines[i - 1] })
      i -= 1
      j -= 1
    } else if (j > 0 && (i === 0 || dp[i][j - 1] >= dp[i - 1][j])) {
      reversed.push({ kind: 'added', text: newLines[j - 1] })
      j -= 1
    } else {
      reversed.push({ kind: 'removed', text: oldLines[i - 1] })
      i -= 1
    }
  }
  reversed.reverse()

  let additions = 0
  let deletions = 0
  for (let index = 0; index < reversed.length; index += 1) {
    const kind = reversed[index].kind
    if (kind === 'added') additions += 1
    else if (kind === 'removed') deletions += 1
  }
  return { lines: reversed, additions, deletions }
}

/** 写工具 → CodeDiff 数据；一处改动都没有时返回 null（同步，测试 / 首屏用） */

export function parseWriteCodeDiff(args: unknown): WriteCodeDiff | null {
  const pairs = readWritePairs(args)
  if (pairs.length === 0) return null

  const path = findWritePath(args)
  const filename = path ? findBaseName(path) : 'file'

  if (pairs.length === 1) {
    const pair = pairs[0]
    if (pair.before && pair.after) {
      return { filename, ...buildLineDiff(pair.before, pair.after) }
    }
    // 整段写入：没有 before 可比，写进去的内容就是全部新增（这正是「新增了一个文件」的样子）
    if (pair.after) {
      const lines = splitDiffLines(pair.after).map(function (text) {
        return { kind: 'added' as const, text }
      })
      return { filename, additions: lines.length, deletions: 0, lines }
    }
    const lines = splitDiffLines(pair.before).map(function (text) {
      return { kind: 'removed' as const, text }
    })
    return { filename, additions: 0, deletions: lines.length, lines }
  }

  // 多段定点替换：逐段 diff 拼成一条，段间垫一行空上下文 ——
  // 读起来还是「一处一段」，又不用给 CodeDiff 加多段外壳
  const lines: WriteDiffLine[] = []
  let additions = 0
  let deletions = 0
  for (let index = 0; index < pairs.length; index += 1) {
    const diff = buildLineDiff(pairs[index].before, pairs[index].after)
    if (index > 0) lines.push({ kind: 'context', text: '' })
    for (const line of diff.lines) lines.push(line)
    additions += diff.additions
    deletions += diff.deletions
  }
  return { filename, additions, deletions, lines }
}

/** Tauri 下把行级 diff 卸到 Rust；多段 / 缺 before 时直接用本地结果 */

export async function fetchWriteCodeDiff(args: unknown): Promise<WriteCodeDiff | null> {
  const pairs = readWritePairs(args)
  if (pairs.length === 0) return null

  const path = findWritePath(args)
  const filename = path ? findBaseName(path) : 'file'
  const first = pairs[0]
  if (pairs.length === 1 && first.before && first.after && canUseTauriIpc()) {
    try {
      const diff = await fetchLineDiff<{
        lines: WriteDiffLine[]
        additions: number
        deletions: number
      }>(first.before, first.after)
      return { filename, ...diff }
    } catch (error) {
      console.warn('[agent] agentTool:lineDiff 失败，回退 TS LCS:', error)
    }
  }
  return parseWriteCodeDiff(args)
}

/**
 * 一次写工具的净增删（多段合计）：回合小结与工具时间轴共用。
 *
 * 只认「参数里说得清改了什么」的调用；没有路径或没有改动时返回 null。
 * 整段写入（`content`）按新增行计 —— 那时 before 已经不在参数里了。
 */

export function parseWriteChurn(
  args: unknown
): { path: string; additions: number; deletions: number } | null {
  const path = findWritePath(args)
  if (!path) return null
  const diff = parseWriteCodeDiff(args)
  if (!diff) return null
  if (diff.additions === 0 && diff.deletions === 0) return null
  return { path, additions: diff.additions, deletions: diff.deletions }
}

/**
 * 工具卡正文的展示上限。
 *
 * 完整结果仍在 SQLite 里（以及工具详情里），这里只是不把几十万字的日志一次性塞进 DOM：
 * 长输出使 React 渲染 + shiki 高亮成本随体积线性涨，而且是用户根本不会读的部分。
 */

export const RENDER_TEXT_MAX_CHARS = 20_000

/** 异步版 parseToolCard：正文优先 Rust normalize */

export function parseWriteDiffStat(args: unknown): WriteDiffStat | null {
  const codeDiff = parseWriteCodeDiff(args)
  if (codeDiff) {
    return { added: codeDiff.additions, removed: codeDiff.deletions }
  }
  return null
}

export function findBaseName(path: string): string {
  const slash = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'))
  return slash < 0 ? path : path.slice(slash + 1)
}

/** 查询词字段：不同 provider 的叫法不一样，按常见顺序取第一个非空 */
