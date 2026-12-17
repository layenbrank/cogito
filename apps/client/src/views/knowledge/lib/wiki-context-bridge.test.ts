import { beforeEach, describe, expect, it, vi } from 'vitest'

const register = vi.hoisted(function () {
  return vi.fn()
})

vi.mock('@/features/agent/context/prompts', function () {
  return { registerWikiContextSource: register }
})

vi.mock('@/views/knowledge/lib/wiki-context.ts', function () {
  return {
    fetchWikiProjectContext: vi.fn(async function () {
      return {
        purpose: 'PURPOSE',
        schema: 'SCHEMA',
        overview: 'OVERVIEW',
        retrievalHint: '标准检索'
      }
    }),
    formatWikiContextBlock: vi.fn(function () {
      return '## 当前库说明书\n\nPURPOSE'
    })
  }
})

vi.mock('@/stores/spaces', function () {
  return {
    useSpacesStore: {
      getState: function () {
        return {
          spaces: [{ id: 's1', rootPath: 'D:/wiki' }],
          activeSpaceID: 's1'
        }
      }
    }
  }
})

import { writeKnowledgeRagEnabled } from '@/views/knowledge/lib/retrieval-mode.ts'
import { bootstrapWikiContextBridge } from '@/views/knowledge/lib/wiki-context-bridge.ts'

describe('wiki-context-bridge', function () {
  beforeEach(function () {
    localStorage.clear()
    register.mockClear()
  })

  it('RAG 默认开启，有活动空间就注入上下文', async function () {
    bootstrapWikiContextBridge()
    const source = register.mock.calls[0]?.[0] as (() => Promise<string | null>) | undefined
    expect(source).toBeDefined()
    await expect(source?.()).resolves.toContain('PURPOSE')
  })

  it('关闭 RAG 后不再注入', async function () {
    bootstrapWikiContextBridge()
    const source = register.mock.calls[0]?.[0] as (() => Promise<string | null>) | undefined
    writeKnowledgeRagEnabled(false)
    await expect(source?.()).resolves.toBeNull()
  })
})
