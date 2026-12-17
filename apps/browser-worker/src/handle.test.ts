import { describe, expect, it } from 'vitest'

import { handleLine } from '@/handle'

function parseLine(line: string): Record<string, unknown> {
  return JSON.parse(line) as Record<string, unknown>
}

describe('handleLine', function () {
  it('非法 JSON 与缺 method 都回 ok:false 而不是抛', async function () {
    const bad = parseLine(await handleLine('not-json'))
    expect(bad.ok).toBe(false)
    expect(bad.id).toBeNull()

    const noMethod = parseLine(await handleLine('{"id":7}'))
    expect(noMethod).toEqual({ id: 7, ok: false, error: '缺少 method' })
  })

  it('未知工具报错并回显 id', async function () {
    const response = parseLine(await handleLine('{"id":3,"method":"cogito_browser_unknown"}'))
    expect(response.id).toBe(3)
    expect(response.ok).toBe(false)
    expect(String(response.error)).toContain('不由 browser-worker 执行')
  })

  it('端点未启用时 status 直接回 disabled，不拉起 Playwright', async function () {
    const saved = process.env.COGITO_BROWSE_CDP_PORT
    delete process.env.COGITO_BROWSE_CDP_PORT
    try {
      const response = parseLine(await handleLine('{"id":4,"method":"status"}'))
      expect(response).toEqual({
        id: 4,
        ok: true,
        result: { enabled: false, port: null, httpUrl: null, connected: false, pages: [] }
      })
    } finally {
      if (saved !== undefined) process.env.COGITO_BROWSE_CDP_PORT = saved
    }
  })
})
