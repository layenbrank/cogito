/**
 * 向量库：默认 LanceDB（Rust）；可回退 JSON localStorage。
 *
 * ## 这一层为什么这么写
 *
 * 用户报的症状是「开了 embedding 就卡死、整个 App 消失」。根因在 Rust 侧
 * （并发 delete+add、无维度校验、无超时），但前端也在放大它：
 * 旧实现每个 invoke 都没有超时、失败只 `console.error`，于是一个挂住的 IPC
 * 会让 Promise 永不 settle —— 设置页转圈、搜索栏卡住，用户以为「整个程序死了」。
 *
 * 所以这里统一加三样东西：
 * 1. **每个请求都有 AbortController / 超时**（embedding 8s，IPC 12s）；
 * 2. **写路径串行 + 失败退避重试**（Lance 单表 delete+add 不能并发）；
 * 3. **可取消**（`cancelEmbeddingWork()`，切库/关开关时立刻停）。
 *
 * 失败不再抛出给调用方：搜索返回 `[]`（上层自动降级到 FTS），
 * 写入返回 `false` 并记一条可上报的 warn。
 */
import {
  DELETE_VECTOR_ALL,
  DELETE_VECTOR,
  GET_VECTOR_COUNT,
  POST_VECTOR_SEARCH,
  POST_VECTOR_UPSERT
} from '@/apis/vector'

import {
  hasUsableEmbeddingEndpoint,
  prefixEmbeddingQuery,
  readEmbeddingConfig,
  toReadEmbeddingEndpoint,
  toReadEmbeddingTargets,
  type EmbeddingConfig,
  type EmbeddingTarget
} from '@/views/knowledge/lib/embedding-config.ts'
import { useSpacesStore } from '@/stores/spaces'

const INDEX_KEY = 'knowledge.vector.index'
/** 查询 embedding 的超时：超过就降级到 FTS（用户等 8s 还能接受） */
const SEARCH_TIMEOUT_MS = 8_000
/** 写入单条的 embedding 超时 */
const UPSERT_TIMEOUT_MS = 15_000
/** IPC 侧超时：Rust 内部是 10s，这里留 2s 余量兜底 */
const IPC_TIMEOUT_MS = 12_000
/** 探测端点用的超时：1.2GB 模型首次加载可能要几十秒 */
const PROBE_TIMEOUT_MS = 60_000
/** 单条写入的重试次数（含首次） */
const UPSERT_ATTEMPTS = 2
/** 失败退避（毫秒） */
const RETRY_BACKOFF_MS = [400, 1_200] as const
/**
 * 写并发上限：**固定 1**。
 * Lance 同一张表的 delete+add 并发会互相覆盖 manifest（旧实现默认 2，正是卡死主因之一）。
 */
const MAX_UPSERT_CONCURRENCY = 1

interface VectorHit {
  docId: string
  score: number
  snippet: string
}

interface VectorRecord {
  docId: string
  snippet: string
  embedding: number[]
  updatedAt: number
}

type VectorIndex = Record<string, VectorRecord>

/** 端点刚失败后的冷却：期间直接走 FTS，避免每条笔记都等一次超时重试 */
const EMBEDDING_RETRY_COOLDOWN_MS = 60_000
let embeddingCooldownUntil = 0

function canUseEmbedding(config: EmbeddingConfig): boolean {
  if (!config.enabled) return false
  if (!hasUsableEmbeddingEndpoint(config)) return false
  const now = Date.now()
  if (now < embeddingCooldownUntil) return false
  if (
    config.lastProbe &&
    !config.lastProbe.ok &&
    now - config.lastProbe.at < EMBEDDING_RETRY_COOLDOWN_MS
  ) {
    return false
  }
  return true
}

function markEmbeddingCooldown(): void {
  embeddingCooldownUntil = Date.now() + EMBEDDING_RETRY_COOLDOWN_MS
}

function resetEmbeddingAvailability(): void {
  embeddingCooldownUntil = 0
}

/** 取消标记：切库 / 关开关 / 用户点「停止」时置位，正在跑的批次会尽快退出。 */
let cancelEpoch = 0

function cancelEmbeddingWork(): void {
  cancelEpoch += 1
  resetEmbeddingAvailability()
}

function isCancelled(epoch: number): boolean {
  return epoch !== cancelEpoch
}

function sleep(ms: number): Promise<void> {
  return new Promise(function (resolve) {
    setTimeout(resolve, ms)
  })
}

/** 给任意 Promise 套一个超时（IPC 没有 AbortController）。 */
function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>(function (resolve, reject) {
    const timer = setTimeout(function () {
      reject(new Error(`${label} 超时（${ms}ms）`))
    }, ms)
    promise.then(
      function (value) {
        clearTimeout(timer)
        resolve(value)
      },
      function (error: unknown) {
        clearTimeout(timer)
        reject(error instanceof Error ? error : new Error('unknown rejection', { cause: error }))
      }
    )
  })
}

function findActiveRootPath(): string | null {
  const state = useSpacesStore.getState()
  const space = state.spaces.find(function (item) {
    return item.id === state.activeSpaceID
  })
  return space?.rootPath ?? null
}

function readIndex(): VectorIndex {
  try {
    const raw = localStorage.getItem(INDEX_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as VectorIndex
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch (error) {
    console.warn('[vector-store] read index failed', error)
    return {}
  }
}

function writeIndex(index: VectorIndex): void {
  try {
    localStorage.setItem(INDEX_KEY, JSON.stringify(index))
  } catch (error) {
    console.warn('[vector-store] write index failed', error)
  }
}

function cosine(a: number[], b: number[]): number {
  const len = Math.min(a.length, b.length)
  if (len === 0) return 0
  let dot = 0
  let left = 0
  let right = 0
  for (let i = 0; i < len; i += 1) {
    dot += a[i] * b[i]
    left += a[i] * a[i]
    right += b[i] * b[i]
  }
  const denom = Math.sqrt(left) * Math.sqrt(right)
  return denom === 0 ? 0 : dot / denom
}

/**
 * 调一次嵌入接口。超时用 `AbortController` 真取消（不是只 race），
 * 否则一个挂住的请求会一直占着连接。
 *
 * 两种协议都支持：OpenAI 兼容 `/v1/embeddings`（`data[0].embedding`）与
 * Ollama 原生 `/api/embed`（`embeddings[0]`）—— Cloudflare 隧道暴露的多半是后者。
 */
class EmbeddingHttpError extends Error {
  readonly status: number

  constructor(status: number, message: string) {
    super(message)
    this.name = 'EmbeddingHttpError'
    this.status = status
  }
}

/** 换一种协议重试可能成功的状态：路径不存在 / 方法不允许 / 上游不支持该协议。 */
const EMBEDDING_FALLBACK_STATUSES = new Set([404, 405, 501])

function embeddingErrorMessage(status: number, body: string): string {
  const detail = body.trim().slice(0, 200)
  const hint = /does not support embeddings|--embeddings/i.test(body)
    ? '（Ollama 需以 OLLAMA_EMBEDDINGS=1 / --embeddings 启动）'
    : ''
  return `embedding HTTP ${status}${hint}${detail ? `：${detail}` : ''}`
}

async function requestEmbedding(
  target: EmbeddingTarget,
  text: string,
  config: EmbeddingConfig,
  timeoutMs: number
): Promise<number[]> {
  const controller = new AbortController()
  const timer = setTimeout(function () {
    controller.abort()
  }, timeoutMs)
  const legacyOllama = /\/api\/embeddings$/i.test(target.url)
  try {
    const response = await fetch(target.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(config.apiKey ? { authorization: `Bearer ${config.apiKey}` } : {})
      },
      signal: controller.signal,
      body: JSON.stringify({
        model: config.model,
        ...(legacyOllama
          ? { prompt: text.slice(0, config.maxChunkChars) }
          : { input: text.slice(0, config.maxChunkChars) })
      })
    })
    if (!response.ok) {
      let body = ''
      try {
        body = await response.text()
      } catch (readError) {
        console.debug('[vector-store] 读取 embedding 错误响应失败', readError)
      }
      throw new EmbeddingHttpError(response.status, embeddingErrorMessage(response.status, body))
    }
    const json = (await response.json()) as {
      data?: { embedding?: number[] }[]
      embeddings?: number[][]
      embedding?: number[]
    }
    const embedding =
      target.wire === 'ollama'
        ? (json.embeddings?.[0] ?? json.embedding)
        : json.data?.[0]?.embedding
    if (!Array.isArray(embedding) || embedding.length === 0) {
      throw new Error('embedding 响应缺少向量')
    }
    return embedding
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') {
      throw new Error(`embedding 请求超时（${timeoutMs}ms）`)
    }
    throw error
  } finally {
    clearTimeout(timer)
  }
}

async function fetchEmbedding(
  text: string,
  config: EmbeddingConfig,
  timeoutMs = SEARCH_TIMEOUT_MS
): Promise<number[]> {
  const targets = toReadEmbeddingTargets(toReadEmbeddingEndpoint(config))
  let lastError: unknown = null
  for (const target of targets) {
    try {
      return await requestEmbedding(target, text, config, timeoutMs)
    } catch (error) {
      lastError = error
      // 只有「这个地址不支持这种协议」才换下一种；超时 / 连不上直接如实报
      if (!(error instanceof EmbeddingHttpError) || !EMBEDDING_FALLBACK_STATUSES.has(error.status)) {
        throw error
      }
      console.warn('[vector-store] embedding 协议不匹配，尝试下一个目标', target.url, error.message)
    }
  }
  throw lastError instanceof Error ? lastError : new Error('embedding 请求失败')
}

/**
 * 探测端点是否可用（设置页「启用」前先跑这个）。
 * 成功返回维度 —— 同时也就把「模型换过、维度对不上」的问题提前暴露出来。
 */
async function probeEmbeddingEndpoint(config: EmbeddingConfig): Promise<{ dim: number }> {
  const embedding = await fetchEmbedding('probe', config, PROBE_TIMEOUT_MS)
  resetEmbeddingAvailability()
  return { dim: embedding.length }
}

async function searchVectors(query: string, topK = 8): Promise<VectorHit[]> {
  const config = readEmbeddingConfig()
  if (!canUseEmbedding(config)) return []
  if (!query.trim()) return []
  try {
    const queryVec = await fetchEmbedding(
      prefixEmbeddingQuery(query, config.queryPrefix),
      config,
      SEARCH_TIMEOUT_MS
    )
    if (config.store === 'lancedb') {
      const root = findActiveRootPath()
      if (!root) return []
      const rows = await withTimeout(
        POST_VECTOR_SEARCH<{ pageId: string; score: number }[]>({
          projectPath: root,
          queryEmbedding: queryVec,
          topK
        }),
        IPC_TIMEOUT_MS,
        '向量检索'
      )
      return rows.map(function (row) {
        return {
          docId: row.pageId,
          score: row.score,
          snippet: row.pageId
        }
      })
    }
    const index = readIndex()
    const scored: VectorHit[] = []
    for (const record of Object.values(index)) {
      scored.push({
        docId: record.docId,
        score: cosine(queryVec, record.embedding),
        snippet: record.snippet
      })
    }
    return scored
      .sort(function (a, b) {
        return b.score - a.score
      })
      .slice(0, topK)
  } catch (error) {
    // 降级：让上层（search-hybrid）继续用 FTS 结果；冷却期内不再重复等超时
    markEmbeddingCooldown()
    console.warn('[vector-store] search failed, fallback to FTS', error)
    return []
  }
}

async function upsertPageEmbedding(input: {
  docId: string
  text: string
}): Promise<boolean> {
  const config = readEmbeddingConfig()
  if (!canUseEmbedding(config)) return false
  try {
    const embedding = await fetchEmbedding(input.text, config, UPSERT_TIMEOUT_MS)
    if (config.store === 'lancedb') {
      const root = findActiveRootPath()
      if (!root) return false
      await withTimeout(
        POST_VECTOR_UPSERT({
          projectPath: root,
          pageId: input.docId.replace(/\\/g, '/'),
          embedding
        }),
        IPC_TIMEOUT_MS,
        '写入向量'
      )
      return true
    }
    const index = readIndex()
    index[input.docId] = {
      docId: input.docId,
      snippet: input.text.slice(0, 180),
      embedding,
      updatedAt: Date.now()
    }
    writeIndex(index)
    return true
  } catch (error) {
    markEmbeddingCooldown()
    console.warn('[vector-store] upsert failed', input.docId, error)
    return false
  }
}

/** 带退避重试的单条写入。 */
async function upsertWithRetry(item: { docId: string; text: string }): Promise<boolean> {
  for (let attempt = 0; attempt < UPSERT_ATTEMPTS; attempt += 1) {
    if (!canUseEmbedding(readEmbeddingConfig())) return false
    const ok = await upsertPageEmbedding(item)
    if (ok) return true
    if (attempt < UPSERT_ATTEMPTS - 1) {
      await sleep(RETRY_BACKOFF_MS[Math.min(attempt, RETRY_BACKOFF_MS.length - 1)])
    }
  }
  return false
}

/**
 * 批量 upsert。**串行**执行（`MAX_UPSERT_CONCURRENCY = 1`），
 * 每写完一条检查一次取消标记；返回成功条数，永不抛。
 */
async function upsertPageEmbeddings(
  items: { docId: string; text: string }[]
): Promise<number> {
  const config = readEmbeddingConfig()
  if (!canUseEmbedding(config) || items.length === 0) return 0
  const epoch = cancelEpoch
  const batchSize = Math.max(1, config.batchSize)
  let ok = 0
  let index = 0
  // 保留 concurrency 配置语义，但实际并发不超过 1
  const workers = Math.max(1, Math.min(MAX_UPSERT_CONCURRENCY, config.concurrency))
  async function worker(): Promise<void> {
    while (index < items.length) {
      if (isCancelled(epoch)) {
        console.info('[vector-store] 批量写入已取消')
        return
      }
      const current = index
      index += 1
      const item = items[current]
      if (!item) continue
      // batchSize 只用来切批，便于在批次边界让出事件循环
      if (current > 0 && current % batchSize === 0) {
        await sleep(0)
      }
      const success = await upsertWithRetry(item)
      if (success) ok += 1
    }
  }
  await Promise.all(
    Array.from({ length: workers }, function () {
      return worker()
    })
  )
  console.info(`[vector-store] 批量写入完成 ${ok}/${items.length}`)
  return ok
}

async function removePageEmbedding(docId: string): Promise<void> {
  const config = readEmbeddingConfig()
  if (config.store === 'lancedb') {
    const root = findActiveRootPath()
    if (!root) return
    try {
      await withTimeout(
        DELETE_VECTOR({
          projectPath: root,
          pageId: docId.replace(/\\/g, '/')
        }),
        IPC_TIMEOUT_MS,
        '删除向量'
      )
    } catch (error) {
      console.warn('[vector-store] lance delete failed', error)
    }
    return
  }
  const index = readIndex()
  if (!(docId in index)) return
  delete index[docId]
  writeIndex(index)
}

async function countVectors(): Promise<number> {
  const config = readEmbeddingConfig()
  if (config.store === 'lancedb') {
    const root = findActiveRootPath()
    if (!root) return 0
    try {
      return await withTimeout(
        GET_VECTOR_COUNT({ projectPath: root }),
        IPC_TIMEOUT_MS,
        '统计向量'
      )
    } catch (error) {
      console.warn('[vector-store] lance count failed', error)
      return 0
    }
  }
  return Object.keys(readIndex()).length
}

/**
 * 清空当前库的向量索引（设置页显式按钮，不在挂载时隐式做）。
 * LanceDB 侧删表；JSON 侧清 localStorage。
 */
async function clearVectorIndex(): Promise<void> {
  cancelEmbeddingWork()
  const config = readEmbeddingConfig()
  if (config.store === 'lancedb') {
    const root = findActiveRootPath()
    if (!root) return
    await withTimeout(
      DELETE_VECTOR_ALL({ projectPath: root }),
      IPC_TIMEOUT_MS,
      '清空向量索引'
    )
    return
  }
  localStorage.removeItem(INDEX_KEY)
}

export {
  EMBEDDING_RETRY_COOLDOWN_MS,
  INDEX_KEY,
  MAX_UPSERT_CONCURRENCY,
  cancelEmbeddingWork,
  canUseEmbedding,
  clearVectorIndex,
  countVectors,
  probeEmbeddingEndpoint,
  removePageEmbedding,
  resetEmbeddingAvailability,
  searchVectors,
  upsertPageEmbedding,
  upsertPageEmbeddings
}
export type { VectorHit }
