import { describe, expect, it } from 'vitest'

import { isListedSession, isSubagentSession } from './session-list'

describe('session-list', function () {
  it('子代理会话不算列表项', function () {
    expect(isSubagentSession({ origin: 'subagent' })).toBe(true)
    expect(isListedSession({ origin: 'subagent' })).toBe(false)
  })

  it('用户会话照常列出', function () {
    expect(isListedSession({ origin: 'main' })).toBe(true)
  })

  it('来源缺席（老库 / 未水合）按用户会话处理', function () {
    expect(isSubagentSession({})).toBe(false)
    expect(isListedSession({})).toBe(true)
    expect(isListedSession(null)).toBe(true)
    expect(isListedSession(undefined)).toBe(true)
  })
})
