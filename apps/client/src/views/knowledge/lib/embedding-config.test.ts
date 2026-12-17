/**
 * embedding 开关的决策与会话状态：默认开启，端点缺失/失败自动降级 FTS。
 *
 * 锁的不变式：
 * 1. 默认 enabled=true，旧版未配置端点的默认关闭迁移为开启；
 * 2. 无端点也允许开启（向量层跳过请求，交给 FTS）；
 * 3. 探测失败保留启用意图但记录 lastProbe，向量层按失败记录与冷却降级。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  EMBEDDING_CONFIG_VERSION,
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
  toReadEmbeddingURL
} from '@/views/knowledge/lib/embedding-config.ts'

const STORAGE_KEY = 'knowledge.embedding.config'

beforeEach(function () {
  localStorage.clear()
})

describe('默认开启与旧配置迁移', function () {
  it('没有落盘配置时 Embedding 默认开启', function () {
    const config = readEmbeddingConfig()
    expect(config.enabled).toBe(true)
    expect(config.version).toBe(EMBEDDING_CONFIG_VERSION)
  })

  it('旧版未配置过端点的默认关闭迁移为开启', function () {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ enabled: false }))
    expect(readEmbeddingConfig().enabled).toBe(true)
  })

  it('已配置端点或探测结果时保留显式关闭', function () {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({ enabled: false, endpoint: 'http://embed.local/v1' })
    )
    expect(readEmbeddingConfig().enabled).toBe(false)
  })

  it('未配置端点时不可用，配置后可用', function () {
    expect(hasUsableEmbeddingEndpoint({ endpoint: '' })).toBe(false)
    expect(hasUsableEmbeddingEndpoint({ endpoint: 'http://embed.local/v1' })).toBe(true)
  })
})

describe('planEmbeddingToggle', function () {
  it('关闭开关：不探测直接落 enabled=false', function () {
    expect(
      planEmbeddingToggle({ checked: false, endpoint: 'http://x/v1', probeBeforeEnable: true })
    ).toEqual({ kind: 'disable' })
  })

  it('端点为空白：允许开启（自动降级 FTS）', function () {
    expect(
      planEmbeddingToggle({ checked: true, endpoint: '   ', probeBeforeEnable: true })
    ).toEqual({ kind: 'enable' })
  })

  it('默认（probeBeforeEnable=true）必须先探测', function () {
    expect(
      planEmbeddingToggle({ checked: true, endpoint: 'http://x/v1', probeBeforeEnable: true })
    ).toEqual({ kind: 'probe' })
  })

  it('只有显式关掉 probeBeforeEnable 才允许直接启用', function () {
    expect(
      planEmbeddingToggle({ checked: true, endpoint: 'http://x/v1', probeBeforeEnable: false })
    ).toEqual({ kind: 'enable' })
  })
})

describe('部署默认端点', function () {
  afterEach(function () {
    vi.unstubAllEnvs()
  })

  it('VITE_EMBEDDING_ENDPOINT 优先，并去掉尾斜杠', function () {
    vi.stubEnv('VITE_EMBEDDING_ENDPOINT', 'https://cogito-corex.cn/embed/v1/')
    expect(findDefaultEmbeddingEndpoint()).toBe('https://cogito-corex.cn/embed/v1')
  })

  it('没有显式配置时不给默认值（绝不猜 API 域名或 loopback）', function () {
    vi.stubEnv('VITE_EMBEDDING_ENDPOINT', '')
    expect(findDefaultEmbeddingEndpoint()).toBe('')
  })

  it('用户填了就用用户的，留空才回落部署默认', function () {
    vi.stubEnv('VITE_EMBEDDING_ENDPOINT', 'https://cogito-corex.cn/embed/v1')

    expect(toReadEmbeddingEndpoint({ endpoint: 'https://mine.example.com/v1' })).toBe(
      'https://mine.example.com/v1'
    )
    expect(toReadEmbeddingEndpoint({ endpoint: '  ' })).toBe(
      'https://cogito-corex.cn/embed/v1'
    )
  })

  it('默认端点也没有时返回空串，交给开关拒绝启用', function () {
    vi.stubEnv('VITE_EMBEDDING_ENDPOINT', '')
    expect(toReadEmbeddingEndpoint({ endpoint: '' })).toBe('')
  })
})

describe('toReadEmbeddingURL', function () {
  it.each([
    ['https://api.cogito-corex.cn/embed/v1', 'https://api.cogito-corex.cn/embed/v1/embeddings'],
    ['https://api.cogito-corex.cn/embed/v1/', 'https://api.cogito-corex.cn/embed/v1/embeddings'],
    ['https://api.cogito-corex.cn/embed', 'https://api.cogito-corex.cn/embed/v1/embeddings'],
    [
      'https://api.cogito-corex.cn/v1/embeddings',
      'https://api.cogito-corex.cn/v1/embeddings'
    ],
    ['https://embed.example.com', 'https://embed.example.com/v1/embeddings'],
    ['127.0.0.1:11435/v1', 'http://127.0.0.1:11435/v1/embeddings'],
    ['embed.example.com', 'https://embed.example.com/v1/embeddings'],
    ['/embed/v1', '/embed/v1/embeddings']
  ])('%s → %s', function (endpoint, expected) {
    expect(toReadEmbeddingURL(endpoint)).toBe(expected)
  })

  it('空白端点直接报错，不拼一个相对地址出去', function () {
    expect(function () {
      toReadEmbeddingURL('  ')
    }).toThrow(/端点未配置/)
  })
})

describe('toReadEmbeddingTargets（OpenAI + Ollama 双协议）', function () {
  it('裸主机：先 OpenAI，再同源 Ollama /api/embed', function () {
    expect(toReadEmbeddingTargets('https://ollama.example.com')).toEqual([
      { wire: 'openai', url: 'https://ollama.example.com/v1/embeddings' },
      { wire: 'ollama', url: 'https://ollama.example.com/api/embed' }
    ])
  })

  it('Ollama 默认端口 11434：把 /api/embed 排在前面', function () {
    expect(toReadEmbeddingTargets('127.0.0.1:11434')).toEqual([
      { wire: 'ollama', url: 'http://127.0.0.1:11434/api/embed' },
      { wire: 'openai', url: 'http://127.0.0.1:11434/v1/embeddings' }
    ])
  })

  it('已写明的接口原样使用，不再拼接或回退', function () {
    expect(toReadEmbeddingTargets('https://host/api/embed')).toEqual([
      { wire: 'ollama', url: 'https://host/api/embed' }
    ])
    expect(toReadEmbeddingTargets('https://host/api/embeddings')).toEqual([
      { wire: 'ollama', url: 'https://host/api/embeddings' }
    ])
    expect(toReadEmbeddingTargets('https://host/v1/embeddings')).toEqual([
      { wire: 'openai', url: 'https://host/v1/embeddings' }
    ])
  })

  it('带自定义前缀（/embed/v1）时只走 OpenAI，不猜同源 /api/embed', function () {
    expect(toReadEmbeddingTargets('https://host/embed/v1')).toEqual([
      { wire: 'openai', url: 'https://host/embed/v1/embeddings' }
    ])
  })
})

describe('Qwen3 预设', function () {
  it('只填端点、模型和查询前缀，不把开关打开', function () {
    const preset = qwen3EmbeddingPreset()
    expect(preset.endpoint).toBe('http://127.0.0.1:11435/v1')
    expect(preset.model).toContain('Qwen3-Embedding-0.6B')
    expect(preset.queryPrefix.endsWith('Query: ')).toBe(true)
    expect(preset).not.toHaveProperty('enabled')
  })

  it('查询前缀拼在问句前，空白前缀保持原文', function () {
    const prefix = qwen3EmbeddingPreset().queryPrefix
    expect(prefixEmbeddingQuery('退款规则', prefix)).toBe(`${prefix}退款规则`)
    expect(prefixEmbeddingQuery('退款规则', '   ')).toBe('退款规则')
    expect(prefixEmbeddingQuery('退款规则', 'Note')).toBe('Note\n退款规则')
  })

  it('Ollama 预设指向 11434，并走 /api/embed（协议由 targets 决定）', function () {
    const preset = ollamaEmbeddingPreset()
    expect(preset.endpoint).toBe('http://127.0.0.1:11434')
    expect(toReadEmbeddingTargets(preset.endpoint)[0]).toEqual({
      wire: 'ollama',
      url: 'http://127.0.0.1:11434/api/embed'
    })
  })
})

describe('探测结果落盘', function () {
  it('手改留下的非字符串字段读入时收窄，不让渲染期抛', function () {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({ endpoint: 123, apiKey: null, model: ['x'] })
    )
    const config = readEmbeddingConfig()
    expect(config.endpoint).toBe('')
    expect(config.apiKey).toBe('')
    expect(config.model).toBe('text-embedding-3-small')
  })

  it('失败补丁只记录可读错误，不改写启用意图', function () {
    const patch = embeddingProbeFailurePatch(new Error('embedding 请求超时（6000ms）'), 1_700_000_000_000)
    expect(patch.enabled).toBeUndefined()
    expect(patch.lastProbe).toMatchObject({ ok: false, error: 'embedding 请求超时（6000ms）' })
  })

  it('失败补丁对非 Error 值也不抛，转成字符串', function () {
    const patch = embeddingProbeFailurePatch('FetchError: <no response>', 1)
    expect(patch.enabled).toBeUndefined()
    expect(patch.lastProbe?.error).toContain('no response')
  })

  it('成功补丁才置 enabled=true 并带维度', function () {
    const patch = embeddingProbeSuccessPatch(1536, 42)
    expect(patch).toMatchObject({ enabled: true, lastProbe: { at: 42, ok: true, dim: 1536 } })
  })

  it('探测失败后仍保持启用意图，但记录失败供自动降级', function () {
    patchEmbeddingConfig({ endpoint: 'http://127.0.0.1:9/v1', enabled: true })
    patchEmbeddingConfig(embeddingProbeFailurePatch(new Error('HTTP 500'), Date.now()))

    const config = readEmbeddingConfig()
    expect(config.enabled).toBe(true)
    expect(config.lastProbe?.ok).toBe(false)
    const stored = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') as { enabled?: boolean }
    expect(stored.enabled).toBe(true)
  })
})
