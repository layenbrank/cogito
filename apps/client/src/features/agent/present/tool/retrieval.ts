/**
 * 检索工具结果 → 命中列表（按分数归一）。
 */

import { firstString, toRecord } from './shared'
import { findBaseName } from './diff'
import { parseEmbeddedJson } from './web'

const RETRIEVAL_HITS_KEYS = ['hits', 'results', 'chunks', 'passages'] as const

export interface RetrievalHit {
  id: string
  source: string
  locator: string
  text: string
  score: number
  fuzzy: boolean
}

/**
 * 原始分数 → 0..1 相对相关度：最相关的那条记 1.00，其余按分数差线性压到 0.50–1.00。
 *
 * 为什么不直接报原始分：bm25 的绝对值跨查询不可比（负值域、受语料量影响），
 * 直接当百分比用会让人以为它跨次可比。所以只报「本次检索内的相对位置」。
 */

function toRelativeScores(scores: readonly number[]): number[] {
  if (scores.length === 0) return []
  const finite = scores.filter(function (score) {
    return Number.isFinite(score)
  })
  if (finite.length === 0) {
    return scores.map(function () {
      return 0
    })
  }
  // bm25：越小越相关
  const best = Math.min.apply(null, finite)
  const worst = Math.max.apply(null, finite)
  const spread = worst - best
  return scores.map(function (score) {
    if (!Number.isFinite(score)) return 0
    if (spread <= 0) return 1
    return 1 - ((score - best) / spread) * 0.5
  })
}

/**
 * 知识库检索结果 → 检索块要的命中行：标题 / 定位 / 片段 / 相对分数。
 *
 * 覆盖两种形状：工具直接返回的对象，和被序列化过的 JSON 字符串。
 * `mode === 'like'`（短词子串回退）时没有可信分数 → `fuzzy: true`，元素不画分数条。
 */

export function parseRetrievalHits(result: unknown): readonly RetrievalHit[] {
  const record =
    toRecord(result) ?? (typeof result === 'string' ? toRecord(parseEmbeddedJson(result)) : null)
  if (!record) return []
  const list = RETRIEVAL_HITS_KEYS.map(function (key) {
    return record[key]
  }).find(function (value) {
    return Array.isArray(value)
  })
  if (!Array.isArray(list) || list.length === 0) return []

  const rawRows: Array<{
    id: string
    source: string
    locator: string
    text: string
    raw: number
    mode: string
  }> = []
  for (let i = 0; i < list.length; i += 1) {
    const row = toRecord(list[i])
    if (!row) continue
    const locator = firstString(row, ['relPath', 'rel_path', 'path', 'locator', 'section']) ?? ''
    const source =
      firstString(row, ['title', 'name', 'source', 'docTitle']) ??
      (locator ? findBaseName(locator) : null) ??
      '未命名文档'
    const text = firstString(row, ['snippet', 'text', 'content', 'excerpt']) ?? ''
    const id = firstString(row, ['docId', 'doc_id', 'id', 'chunkId']) ?? locator + '#' + String(i)
    const raw = typeof row.score === 'number' ? row.score : Number.NaN
    const mode = (firstString(row, ['mode']) ?? '').toLowerCase()
    rawRows.push({ id, source, locator, text, raw, mode })
  }
  if (rawRows.length === 0) return []

  const allLike = rawRows.every(function (row) {
    return row.mode === 'like'
  })
  const noScores = rawRows.every(function (row) {
    return !Number.isFinite(row.raw)
  })
  const fuzzy = allLike || noScores
  const relative = toRelativeScores(
    rawRows.map(function (row) {
      return row.raw
    })
  )

  return rawRows.map(function (row, index) {
    return {
      id: row.id,
      source: row.source,
      locator: row.locator,
      text: row.text,
      score: fuzzy ? 0 : relative[index],
      fuzzy
    }
  })
}
