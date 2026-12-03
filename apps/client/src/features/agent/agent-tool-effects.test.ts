import { beforeEach, describe, expect, it, vi } from 'vitest'

const { catalogMock } = vi.hoisted(function () {
  return { catalogMock: vi.fn() }
})

vi.mock('@/apis/agent-runtime', function () {
  return { GET_AGENT_TOOL_CATALOG: catalogMock }
})

import {
  ensureToolEffects,
  readToolEffectsStatus,
  readToolReadOnly,
  resetToolEffects
} from './agent-tool-effects'

function row(name: string, effect: 'read' | 'write') {
  return { name, effect, risk: effect }
}

describe('agent/tool-effects：工具效果目录', function () {
  beforeEach(function () {
    catalogMock.mockReset()
    resetToolEffects()
  })

  it('加载成功后按目录判定，并剥掉 server 前缀', async function () {
    catalogMock.mockResolvedValue([
      row('cogito_code_impact', 'read'),
      row('cogito_workspace_write', 'write')
    ])

    await expect(ensureToolEffects()).resolves.toBe(true)

    expect(readToolEffectsStatus()).toBe('ready')
    expect(readToolReadOnly('local__cogito_code_impact')).toBe(true)
    expect(readToolReadOnly('cogito_workspace_write')).toBe(false)
    // 目录已加载但不认识：交给审批层按「未知」处理（计划模式推卡），不是按写直接拒
    expect(readToolReadOnly('third_party_unknown')).toBeNull()
  })

  it('第一次失败后下一次会重试（不是终身回退名字启发式）', async function () {
    catalogMock.mockRejectedValueOnce(new Error('bridge not ready'))

    await expect(ensureToolEffects()).resolves.toBe(false)
    expect(readToolEffectsStatus()).toBe('failed')
    // 未加载 = undefined：调用方仍可回退名字分词，而不是把它当「未知工具」
    expect(readToolReadOnly('cogito_code_impact')).toBeUndefined()

    catalogMock.mockResolvedValueOnce([row('cogito_code_impact', 'read')])

    await expect(ensureToolEffects()).resolves.toBe(true)
    expect(readToolEffectsStatus()).toBe('ready')
    expect(readToolReadOnly('cogito_code_impact')).toBe(true)
  })

  it('并发调用只打一次目录请求', async function () {
    let resolveRows: (rows: ReturnType<typeof row>[]) => void = function () {}
    catalogMock.mockReturnValue(
      new Promise<ReturnType<typeof row>[]>(function (resolve) {
        resolveRows = resolve
      })
    )

    const first = ensureToolEffects()
    const second = ensureToolEffects()
    expect(catalogMock).toHaveBeenCalledTimes(1)

    resolveRows([row('cogito_workspace_read', 'read')])
    await expect(first).resolves.toBe(true)
    await expect(second).resolves.toBe(true)
  })
})
