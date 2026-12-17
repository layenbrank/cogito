/**
 * 向量检索配置（默认开启；端点不可用时自动降级到 FTS，对齐 llm_wiki Embedding）。
 *
 * `enabled` 表达用户意图；`lastProbe` 记录最近一次探测结果，向量层据此与失败冷却
 * 决定是否真的发请求（未配置端点 / 探测失败直接走 FTS，不阻塞 ingest/search）。
 *
 * 端点不吃「本机」默认值：留空时用 `VITE_EMBEDDING_ENDPOINT` 指定的部署入口
 * （打包版 = `https://cogito-corex.cn/embed/v1`，由 nginx 的 `location /embed/` 反代）。
 * 注意 **不能用 API 域名** `api.cogito-corex.cn`：那个站点整站透传到 3000，没有 `/embed/`。
 */
const STORAGE_KEY = 'knowledge.embedding.config'
const EMBEDDING_CONFIG_VERSION = 2

/** 本机 llama-server（Qwen3-Embedding-0.6B），不是 Ollama 的 :11434。仅作显式调试预设。 */
const QWEN3_EMBED_ENDPOINT = 'http://127.0.0.1:11435/v1'

/** 本机 Ollama：同一只 GGUF，但必须带 `OLLAMA_EMBEDDINGS=1` 启动，否则 `/api/embed` 回 501。 */
const OLLAMA_EMBED_ENDPOINT = 'http://127.0.0.1:11434'
const QWEN3_EMBED_MODEL = 'dengcao/Qwen3-Embedding-0.6B:F16'
/**
 * 只加在查询上，文档原文不加。
 * 见 Qwen3-Embedding 的 query instruction。
 */
const QWEN3_QUERY_PREFIX =
  'Instruct: Given a web search query, retrieve relevant passages that answer the query\nQuery: '

type EmbeddingStore = 'lancedb' | 'json'

/** 一次端点探测的结果（设置页展示 + 上报用）。 */
interface EmbeddingProbe {
  at: number
  ok: boolean
  /** 返回向量的维度；`ok=false` 时为空 */
  dim?: number
  error?: string
}

interface EmbeddingConfig {
  version: number
  enabled: boolean
  /** 持久层：LanceDB（库目录 .cogito/lancedb）或 JSON 回退 */
  store: EmbeddingStore
  /** 留空 = 用部署默认端点（见 `toReadEmbeddingEndpoint`） */
  endpoint: string
  apiKey: string
  model: string
  maxChunkChars: number
  overlapChunkChars: number
  concurrency: number
  batchSize: number
  /** ingest 成功后自动 embed */
  embedOnIngest: boolean
  /** 启用前先探测端点（默认 true） */
  probeBeforeEnable: boolean
  /** 最近一次探测结果 */
  lastProbe: EmbeddingProbe | null
  /**
   * 只拼在查询文本前。空字符串表示查询与文档用同一段原文。
   * 末尾空格或换行会原样保留，方便 `Query: ` 这种前缀。
   */
  queryPrefix: string
}

const EMBEDDING_DEFAULTS: EmbeddingConfig = {
  version: EMBEDDING_CONFIG_VERSION,
  enabled: true,
  store: 'lancedb',
  endpoint: '',
  apiKey: '',
  model: 'text-embedding-3-small',
  maxChunkChars: 1200,
  overlapChunkChars: 200,
  // 写路径默认串行：Lance 同一张表的 delete+add 并发会互踩（见 vectorstore.rs 注释）
  concurrency: 1,
  batchSize: 16,
  embedOnIngest: true,
  probeBeforeEnable: true,
  lastProbe: null,
  queryPrefix: ''
}

function parseProbe(raw: unknown): EmbeddingProbe | null {
  if (!raw || typeof raw !== 'object') return null
  const value = raw as Partial<EmbeddingProbe>
  if (typeof value.at !== 'number' || typeof value.ok !== 'boolean') return null
  return {
    at: value.at,
    ok: value.ok,
    dim: typeof value.dim === 'number' ? value.dim : undefined,
    error: typeof value.error === 'string' ? value.error.slice(0, 500) : undefined
  }
}

function readEmbeddingConfig(): EmbeddingConfig {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return { ...EMBEDDING_DEFAULTS }
    const parsed = JSON.parse(raw) as Partial<EmbeddingConfig>
    const endpoint = typeof parsed.endpoint === 'string' ? parsed.endpoint : ''
    const lastProbe = parseProbe(parsed.lastProbe)
    const legacyVersion =
      typeof parsed.version === 'number' && Number.isFinite(parsed.version) ? parsed.version : 1
    // 旧版默认关闭且从未配置过端点 / 探测：视为未动过的默认值，迁移为新版默认开启。
    const untouchedLegacyDefault =
      legacyVersion < EMBEDDING_CONFIG_VERSION &&
      parsed.enabled === false &&
      !endpoint.trim() &&
      lastProbe === null
    const enabled = untouchedLegacyDefault
      ? true
      : typeof parsed.enabled === 'boolean'
        ? parsed.enabled
        : EMBEDDING_DEFAULTS.enabled
    return {
      ...EMBEDDING_DEFAULTS,
      ...parsed,
      version: EMBEDDING_CONFIG_VERSION,
      enabled,
      store: parsed.store === 'json' ? 'json' : 'lancedb',
      // 手改 / 旧版留下的非字符串会让 `.trim()` 在渲染期直接抛，读入时统一收窄
      endpoint,
      apiKey: typeof parsed.apiKey === 'string' ? parsed.apiKey : '',
      model: typeof parsed.model === 'string' ? parsed.model : EMBEDDING_DEFAULTS.model,
      embedOnIngest: parsed.embedOnIngest !== false,
      probeBeforeEnable: parsed.probeBeforeEnable !== false,
      lastProbe,
      queryPrefix: typeof parsed.queryPrefix === 'string' ? parsed.queryPrefix : '',
      maxChunkChars: Math.max(200, Number(parsed.maxChunkChars) || EMBEDDING_DEFAULTS.maxChunkChars),
      overlapChunkChars: Math.max(
        0,
        Number(parsed.overlapChunkChars) || EMBEDDING_DEFAULTS.overlapChunkChars
      ),
      concurrency: Math.max(1, Math.min(8, Number(parsed.concurrency) || EMBEDDING_DEFAULTS.concurrency)),
      batchSize: Math.max(1, Math.min(64, Number(parsed.batchSize) || EMBEDDING_DEFAULTS.batchSize))
    }
  } catch (error) {
    console.warn('[embedding-config] read failed', error)
    return { ...EMBEDDING_DEFAULTS }
  }
}

function writeEmbeddingConfig(config: EmbeddingConfig): void {
  try {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({ ...config, version: EMBEDDING_CONFIG_VERSION })
    )
  } catch (error) {
    console.warn('[embedding-config] write failed', error)
  }
}

function patchEmbeddingConfig(patch: Partial<EmbeddingConfig>): EmbeddingConfig {
  const next = { ...readEmbeddingConfig(), ...patch, version: EMBEDDING_CONFIG_VERSION }
  writeEmbeddingConfig(next)
  return next
}

/**
 * 部署默认端点：只认 `VITE_EMBEDDING_ENDPOINT`。
 *
 * 不从 `VITE_COGITO` 推 origin —— API 域名（`api.cogito-corex.cn`）整站透传到 3000，
 * 没有 `/embed/`；嵌入只挂在主站 nginx（`cogito-corex.cn/embed/`）。猜一个主机名
 * 只会得到 404，所以没有显式配置时宁可不给默认值（开关会拒绝启用并提示先填端点）。
 */
function findDefaultEmbeddingEndpoint(): string {
  return (import.meta.env.VITE_EMBEDDING_ENDPOINT ?? '').trim().replace(/\/+$/, '')
}

/** 有效端点：用户显式填的优先，留空才用部署默认（可能为空 = 未配置）。 */
function toReadEmbeddingEndpoint(config: Pick<EmbeddingConfig, 'endpoint'>): string {
  const stored = config.endpoint.trim()
  return stored || findDefaultEmbeddingEndpoint()
}

/** 无协议时补协议：本机给 http，其它域名给 https。 */
function withEndpointScheme(value: string): string {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) return value
  if (value.startsWith('/')) return value
  const host = value.split('/')[0] ?? ''
  const loopback = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i.test(host)
  return `${loopback ? 'http' : 'https'}://${value}`
}

/**
 * 端点 → 一组**可依次尝试的**请求目标。
 *
 * 用户粘进来的地址可能是：OpenAI 兼容基址（`https://host`、`https://host/v1`）、
 * 完整 `/v1/embeddings`，或 Cloudflare 隧道暴露的 Ollama（`https://host`、`/api/embed`）。
 * 两者的请求体与响应形状不同（`data[].embedding` vs `embeddings[]`），所以这里只回答
 * 「按什么协议、打哪个 URL」，由调用方在 404 / 405 / 501 时回退到下一个。
 */
type EmbeddingWire = 'openai' | 'ollama'

interface EmbeddingTarget {
  wire: EmbeddingWire
  url: string
}

/** 解析成绝对 URL；相对路径（单测里的 `/embed/v1`）原样保留语义，返回 null。 */
function parseEndpointURL(base: string): URL | null {
  try {
    return new URL(base)
  } catch (error) {
    console.debug('[embedding-config] 端点不是绝对 URL，按相对路径处理', base, error)
    return null
  }
}

function toReadEmbeddingTargets(endpoint: string): EmbeddingTarget[] {
  const raw = endpoint.trim()
  if (!raw) throw new Error('embedding 端点未配置')
  const base = withEndpointScheme(raw).replace(/\/+$/, '')

  // 已经是具体接口：原样使用，不做二次拼接
  if (/\/api\/embed$/i.test(base)) return [{ wire: 'ollama', url: base }]
  if (/\/api\/embeddings$/i.test(base)) return [{ wire: 'ollama', url: base }]
  if (/\/embeddings$/i.test(base)) return [{ wire: 'openai', url: base }]

  const parsed = parseEndpointURL(base)
  const origin = parsed?.origin ?? base
  const pathOnly = (parsed?.pathname ?? base).replace(/\/+$/, '')
  const endsWithVersion = /\/v\d+$/i.test(pathOnly)
  const openai: EmbeddingTarget = {
    wire: 'openai',
    url: endsWithVersion ? `${base}/embeddings` : `${base}/v1/embeddings`
  }
  // 只有「裸主机」或「…/v1」才把 `/api/embed` 当同源回退；带其它前缀（`/embed/v1`）时
  // 拼出来的 `/api/embed` 属于另一个站点，猜它只会把错误引到别处。
  const allowOllamaFallback = pathOnly === '' || pathOnly === '/' || /^\/v\d+$/.test(pathOnly)
  const ollamaFallback: EmbeddingTarget[] = allowOllamaFallback
    ? [{ wire: 'ollama', url: `${origin}/api/embed` }]
    : []

  return isOllamaEndpoint(parsed, base) ? [...ollamaFallback, openai] : [openai, ...ollamaFallback]
}

/**
 * Ollama 的默认端口（`:11434`）：直接把它排在前面，省掉一次注定 404/501 的 OpenAI 尝试。
 * 同时认 `trycloudflare` 这类隧道域名 —— 它们后面通常是原生 Ollama，而不是 OpenAI 兼容层。
 */
function isOllamaEndpoint(parsed: URL | null, base: string): boolean {
  if (!parsed) return /:11434(?:[/?#]|$)/.test(base)
  if (parsed.port === '11434') return true
  // trycloudflare 的临时隧道基本都直连原生 Ollama；先试 /api/embed 少一次 404
  return /\.trycloudflare\.com$/i.test(parsed.hostname)
}

/**
 * 端点 → OpenAI 兼容的 `/embeddings` 请求地址（首个目标）。
 *
 * 三种常见写法都要能用：`https://host/embed/v1`、`https://host/embed`、
 * `https://host/v1/embeddings`。旧实现只做 `+ '/embeddings'`，于是
 * `/embed` 变成 `/embed/embeddings`、完整地址被拼两遍。
 */
function toReadEmbeddingURL(endpoint: string): string {
  const targets = toReadEmbeddingTargets(endpoint)
  const openai = targets.find(function (target) {
    return target.wire === 'openai'
  })
  return (openai ?? targets[0]).url
}

/**
 * 打开/关闭 embedding 开关的决策。
 *
 * 开关表达用户意图；无端点也允许开启（向量层自动降级 FTS），有端点时仍先探测。
 */
type EmbeddingTogglePlan =
  | { kind: 'disable' }
  | { kind: 'enable' }
  | { kind: 'probe' }

/** 填本机 Qwen3 Embedding（仅本机调试用，不打开开关）。启用仍要先探测。 */
function qwen3EmbeddingPreset(): Pick<EmbeddingConfig, 'endpoint' | 'model' | 'queryPrefix'> {
  return {
    endpoint: QWEN3_EMBED_ENDPOINT,
    model: QWEN3_EMBED_MODEL,
    queryPrefix: QWEN3_QUERY_PREFIX
  }
}

/** 填本机 Ollama（`:11434`，走 `/api/embed`）。仅在 Ollama 带 `--embeddings` 启动时可用。 */
function ollamaEmbeddingPreset(): Pick<EmbeddingConfig, 'endpoint' | 'model' | 'queryPrefix'> {
  return {
    endpoint: OLLAMA_EMBED_ENDPOINT,
    model: QWEN3_EMBED_MODEL,
    queryPrefix: QWEN3_QUERY_PREFIX
  }
}

/** 是否解析得到可用端点；空端点/部署默认均未配置时返回 false（走 FTS）。 */
function hasUsableEmbeddingEndpoint(config: Pick<EmbeddingConfig, 'endpoint'>): boolean {
  try {
    return Boolean(toReadEmbeddingEndpoint(config).trim())
  } catch (error) {
    console.debug('[embedding-config] 端点不可用:', error)
    return false
  }
}

/**
 * 查询侧前缀。空白前缀原样返回。
 * 前缀以空格或换行结尾时直接拼接，避免把 `Query: ` 和问句拆开。
 */
function prefixEmbeddingQuery(query: string, prefix: string): string {
  if (!prefix.trim()) return query
  if (prefix.endsWith(' ') || prefix.endsWith('\n')) return prefix + query
  return `${prefix}\n${query}`
}

function planEmbeddingToggle(input: {
  checked: boolean
  endpoint: string
  probeBeforeEnable: boolean
}): EmbeddingTogglePlan {
  if (!input.checked) return { kind: 'disable' }
  // 无端点也允许开启：向量层会自动降级到 FTS，不再把开关当成硬失败。
  if (!input.endpoint.trim()) return { kind: 'enable' }
  if (!input.probeBeforeEnable) return { kind: 'enable' }
  return { kind: 'probe' }
}

/** 探测失败只记录结果；保留用户「启用」意图，向量层按失败记录自动降级 FTS。 */
function embeddingProbeFailurePatch(error: unknown, at: number): Partial<EmbeddingConfig> {
  const message = (error instanceof Error ? error.message : String(error)).slice(0, 500)
  return { lastProbe: { at, ok: false, error: message } }
}

/** 探测成功要写的补丁：这时才允许 `enabled=true`，并记下维度。 */
function embeddingProbeSuccessPatch(dim: number, at: number): Partial<EmbeddingConfig> {
  return { enabled: true, lastProbe: { at, ok: true, dim } }
}

export {
  EMBEDDING_CONFIG_VERSION,
  EMBEDDING_DEFAULTS,
  OLLAMA_EMBED_ENDPOINT,
  QWEN3_EMBED_ENDPOINT,
  QWEN3_EMBED_MODEL,
  QWEN3_QUERY_PREFIX,
  embeddingProbeFailurePatch,
  embeddingProbeSuccessPatch,
  findDefaultEmbeddingEndpoint,
  hasUsableEmbeddingEndpoint,
  ollamaEmbeddingPreset,
  patchEmbeddingConfig,
  planEmbeddingToggle,
  prefixEmbeddingQuery,
  qwen3EmbeddingPreset,
  readEmbeddingConfig,
  toReadEmbeddingEndpoint,
  toReadEmbeddingTargets,
  toReadEmbeddingURL,
  writeEmbeddingConfig
}
export type { EmbeddingConfig, EmbeddingProbe, EmbeddingStore, EmbeddingTarget, EmbeddingTogglePlan, EmbeddingWire }
