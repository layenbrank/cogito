/**
 * `runThreadPrompt` 的早退：goose 没就绪时不打传输；只读会话不给本地工具面写能力。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const waitGooseReady = vi.hoisted(function () {
  return vi.fn()
})
const callAgentdJson = vi.hoisted(function () {
  return vi.fn()
})
const invokeGoose = vi.hoisted(function () {
  return vi.fn()
})
const runTurn = vi.hoisted(function () {
  return vi.fn(async function* (input: {
    mcpServers: { name: string; env: { name: string; value: string }[] }[]
  }) {
    void input
    yield { kind: 'stop' as const, stopReason: 'end_turn' }
  })
})
const postBridgeInfo = vi.hoisted(function () {
  return vi.fn(async function () {
    return {
      url: 'http://127.0.0.1:1',
      tokenFile: 'C:/token',
      mcpPath: 'C:/cogito-mcp.exe'
    }
  })
})
const sidecarStatus = vi.hoisted(function () {
  return vi.fn(async function () {
    return { mcpPath: '', dataDir: '' }
  })
})

vi.mock('../service/readiness', function () {
  return {
    waitGooseReady,
    readGooseStatus() {
      return null
    }
  }
})

vi.mock('@/features/agent/transport/agentd-rpc', function () {
  return {
    callAgentd: vi.fn(),
    callAgentdJson,
    invokeGoose,
    findEndpoint: vi.fn(),
    forgetEndpoint: vi.fn(),
    agentdTransport: { call: vi.fn(), callJson: callAgentdJson }
  }
})

vi.mock('@cogito/agent-runtime/agentd/turn', function () {
  return {
    runTurn,
    runTurnEvents: runTurn,
    pumpTurn: vi.fn(),
    pumpTurnWithEvents: vi.fn(),
    TurnFailure: class TurnFailure extends Error {
      code = ''
    }
  }
})

vi.mock('@tauri-apps/api/path', function () {
  return {
    homeDir: vi.fn(async function () {
      return 'C:/Users/test'
    }),
    join: vi.fn(async function (...parts: string[]) {
      return parts.join('/')
    })
  }
})

vi.mock('@/apis/system', function () {
  return {
    PATH_EXISTS: vi.fn(async function () {
      return true
    })
  }
})

vi.mock('@tauri-apps/api/event', function () {
  return {
    listen: vi.fn(async function () {
      return function () {}
    })
  }
})

vi.mock('@tauri-apps/api/core', function () {
  return { invoke: vi.fn() }
})

vi.mock('@/apis/agent-runtime', function () {
  return {
    POST_BRIDGE_INFO: postBridgeInfo,
    GET_AGENTD_READY: vi.fn(async function () {
      return true
    }),
    GET_AGENT_TOOL_CATALOG: vi.fn(async function () {
      return []
    }),
    GET_AGENTD_ENDPOINT: vi.fn()
  }
})

vi.mock('@/apis/directive', function () {
  return { GET_SIDECAR_STATUS: sidecarStatus }
})

const { runThreadPrompt } = await import('../service/turn')

beforeEach(function () {
  waitGooseReady.mockReset()
  callAgentdJson.mockReset()
  invokeGoose.mockReset()
  runTurn.mockClear()
  postBridgeInfo.mockClear()
  sidecarStatus.mockClear()
  callAgentdJson.mockResolvedValue({ thread_id: 't-1' })
  invokeGoose.mockResolvedValue({ value: 0.8 })
})

async function drain(input: { text: string; agentMode?: 'plan' | 'agent' }) {
  const items = []
  for await (const item of runThreadPrompt('t-1', { ...input, workspaceID: null })) {
    items.push(item)
  }
  return items
}

describe('runThreadPrompt 早退', function () {
  it('goose 未就绪时不登记线程、不发起运行', async function () {
    waitGooseReady.mockRejectedValue(new Error('agentd 启动失败'))
    await expect(drain({ text: '你好' })).rejects.toThrow('agentd 启动失败')
    expect(callAgentdJson).not.toHaveBeenCalled()
    expect(runTurn).not.toHaveBeenCalled()
    expect(postBridgeInfo).not.toHaveBeenCalled()
  })

  it('只读会话的本地工具面带 COGITO_READ_ONLY，不注入写能力', async function () {
    waitGooseReady.mockResolvedValue(undefined)
    const items = await drain({ text: '看一下仓库', agentMode: 'plan' })
    expect(items).toEqual([{ kind: 'stop', stopReason: 'end_turn' }])
    expect(runTurn).toHaveBeenCalledTimes(1)
    const input = runTurn.mock.calls[0]?.[0]
    if (!input) throw new Error('runTurn 没有收到参数')
    const local = input.mcpServers.find(function (server) {
      return server.name === 'local'
    })
    expect(local).toBeTruthy()
    expect(local?.env).toContainEqual({ name: 'COGITO_READ_ONLY', value: '1' })
    expect(
      input.mcpServers.some(function (server) {
        return (
          server.name === 'local' &&
          server.env.every(function (entry) {
            return entry.name !== 'COGITO_READ_ONLY'
          })
        )
      })
    ).toBe(false)
  })
})
