import { beforeEach, describe, expect, it } from 'vitest'

import {
  RAG_ENABLED_KEY,
  readKnowledgeRagEnabled,
  writeKnowledgeRagEnabled
} from '@/views/knowledge/lib/retrieval-mode.ts'

describe('knowledge RAG 开关', function () {
  beforeEach(function () {
    localStorage.clear()
  })

  it('默认开启', function () {
    expect(readKnowledgeRagEnabled()).toBe(true)
  })

  it('关闭后持久化为 false，可再次打开', function () {
    writeKnowledgeRagEnabled(false)
    expect(localStorage.getItem(RAG_ENABLED_KEY)).toBe('false')
    expect(readKnowledgeRagEnabled()).toBe(false)
    writeKnowledgeRagEnabled(true)
    expect(readKnowledgeRagEnabled()).toBe(true)
  })
})
