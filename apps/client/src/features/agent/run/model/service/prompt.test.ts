import { beforeEach, describe, expect, it, vi } from 'vitest'

const collectWikiContextSegment = vi.hoisted(function () {
  return vi.fn(async function (): Promise<string | null> {
    return '## 当前库说明书\n\nPURPOSE'
  })
})

vi.mock('@/features/agent/mode', function () {
  return {
    appendModeGuidance: function (text: string) {
      return text
    },
    resolveRunMode: function () {
      return 'agent'
    }
  }
})

vi.mock('@/features/agent/context/active-scenario', function () {
  return { findActiveScenario: function () { return 'general' } }
})

vi.mock('@/features/agent/context/prompt-context', function () {
  return { buildPromptContext: function () { return {} } }
})

vi.mock('@/features/agent/context/prompt-project', function () {
  return { buildSystemPrompt: async function () { return 'BASE SYSTEM' } }
})

vi.mock('@/features/agent/context/prompts', function () {
  return { collectWikiContextSegment }
})

vi.mock('@/features/agent/plan', function () {
  return { isPlanExecuteIntent: function () { return false } }
})

vi.mock('@/features/agent/run/model/service/side-effects', function () {
  return { commitPlanExecute: async function () {} }
})

import { assembleRunPrompt } from '@/features/agent/run/model/service/prompt.ts'

describe('assembleRunPrompt 知识库 RAG 注入', function () {
  beforeEach(function () {
    collectWikiContextSegment.mockClear()
  })

  it('通用场景也注入空间说明书（RAG 默认开启）', async function () {
    const result = await assembleRunPrompt(
      { messages: [{ role: 'user', content: '帮我查一下' }] },
      {} as never,
      {}
    )
    expect('error' in result).toBe(false)
    if ('error' in result) return
    expect(collectWikiContextSegment).toHaveBeenCalledTimes(1)
    expect(result.systemText).toContain('PURPOSE')
  })

  it('RAG 关闭时 bridge 返回 null，系统提示保持基座', async function () {
    collectWikiContextSegment.mockResolvedValueOnce(null)
    const result = await assembleRunPrompt(
      { messages: [{ role: 'user', content: '你好' }] },
      {} as never,
      {}
    )
    if ('error' in result) return
    expect(result.systemText).toBe('BASE SYSTEM')
  })
})
