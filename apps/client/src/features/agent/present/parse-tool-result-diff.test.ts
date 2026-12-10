import { describe, expect, it, vi } from 'vitest'

const fetchLineDiff = vi.hoisted(function () {
  return vi.fn()
})

vi.mock('@/features/window/shell-mode', function () {
  return {
    canUseTauriIpc: function () {
      return true
    }
  }
})

vi.mock('@/features/agent/tool-ipc', function () {
  return { fetchLineDiff }
})

const { fetchWriteCodeDiff, parseWriteCodeDiff } = await import('./parse-tool-result')

describe('fetchWriteCodeDiff', function () {
  it('lineDiff 失败时回退到本地 LCS', async function () {
    fetchLineDiff.mockRejectedValue(new Error('ipc down'))
    const args = {
      path: 'src/a.ts',
      before: 'const a = 1\n',
      after: 'const a = 2\n'
    }

    const diff = await fetchWriteCodeDiff(args)

    expect(diff).toEqual(parseWriteCodeDiff(args))
    expect(diff?.additions).toBeGreaterThan(0)
  })
})
