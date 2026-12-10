/**
 * 会话复用：第二轮必须打在上一次的 session 上。
 *
 * 这里用假 supervisor（不发真 ACP）验证三件事：
 * 1. 首轮 `session/new` 一次，`sessionId` 写回 state（因此进 checkpoint）；
 * 2. 第二轮**不再** `session/new`，prompt 打到同一个 session；
 * 3. goose 重启导致旧 session 失效时，自动重开一次而不是把错误抛给用户。
 */

import { MemorySaver } from '@langchain/langgraph-checkpoint'
import { describe, expect, it } from 'vitest'

import type { GooseAcpClient } from '@/goose/client'
import { compileGooseGraph } from '@/graph/module'
import type { GooseSupervisorPort } from '@/graph/module'
import { isStaleSession } from '@/graph/service/session'

interface FakeTurn {
  /** 本次 prompt 要吐的正文 */
  reply: string
  /** 非空表示这次 prompt 抛错（模拟会话失效） */
  failWith?: string
}

/**
 * 假 goose：按 script 顺序回应 prompt。
 * `failOnce` 用来模拟「goose 重启后旧 session 不存在」。
 */
function buildFakeGoose(script: FakeTurn[]): {
  supervisor: GooseSupervisorPort
  newSessions: string[]
  prompts: { sessionId: string; text: string }[]
  requests: { method: string; params: unknown }[]
} {
  const newSessions: string[] = []
  const prompts: { sessionId: string; text: string }[] = []
  const requests: { method: string; params: unknown }[] = []
  const listeners = new Set<(sessionId: string, update: unknown) => void>()
  let sessionSeq = 0
  let turnIndex = 0
  let stale: string | null = null

  const client = {
    pid: 1,
    initialize: function () {
      return Promise.resolve({ protocolVersion: 1, agentCapabilities: {} })
    },
    newSession: function () {
      sessionSeq += 1
      const sessionId = `session-${sessionSeq}`
      newSessions.push(sessionId)
      return Promise.resolve({ sessionId })
    },
    prompt: function (sessionId: string, text: string) {
      prompts.push({ sessionId, text })
      if (stale === sessionId) {
        return Promise.reject(new Error('session not found: -32002'))
      }
      const turn = script[turnIndex] ?? { reply: '' }
      turnIndex += 1
      if (turn.failWith) {
        // 让这个 session 之后一直失效，模拟 goose 重启
        stale = sessionId
        return Promise.reject(new Error(turn.failWith))
      }
      for (const listener of listeners) {
        listener(sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: turn.reply }
        })
      }
      return Promise.resolve({ stopReason: 'end_turn' })
    },
    cancel: function () {
      return Promise.resolve()
    },
    request: function (method: string, params: unknown) {
      requests.push({ method, params })
      return Promise.resolve({})
    },
    onSessionUpdate: function (listener: (sessionId: string, update: unknown) => void) {
      listeners.add(listener)
      return function () {
        listeners.delete(listener)
      }
    },
    onPermissionRequest: function () {},
    onElicitationRequest: function () {},
    close: function () {}
  } satisfies GooseAcpClient

  const supervisor = {
    start: function () {
      return Promise.resolve()
    },
    stop: function () {
      return Promise.resolve()
    },
    restart: function () {
      return Promise.resolve()
    },
    client: function () {
      return client
    },
    snapshot: function () {
      return { state: 'ready' as const, restarts: 0 }
    }
  } satisfies GooseSupervisorPort

  return { supervisor, newSessions, prompts, requests }
}

describe('goose 图的会话复用', function () {
  it('第二轮复用第一轮的 session，不再 session/new', async function () {
    const fake = buildFakeGoose([{ reply: '第一轮' }, { reply: '第二轮' }])
    const graph = compileGooseGraph({ supervisor: fake.supervisor, checkpointer: new MemorySaver() })
    const config = { configurable: { thread_id: 'thread-a' } }

    const first = await graph.invoke({ prompt: '你好', cwd: '/w' }, config)
    expect(first.reply).toBe('第一轮')
    expect(first.sessionId).toBe('session-1')

    const second = await graph.invoke({ prompt: '接着说', cwd: '/w' }, config)
    expect(second.reply).toBe('第二轮')
    expect(second.sessionId).toBe('session-1')

    expect(fake.newSessions).toEqual(['session-1'])
    expect(fake.prompts).toEqual([
      { sessionId: 'session-1', text: '你好' },
      { sessionId: 'session-1', text: '接着说' }
    ])
  })

  it('cwd 变化时重开会话（否则工具继续在旧目录读写）', async function () {
    const fake = buildFakeGoose([{ reply: 'first' }, { reply: 'second' }])
    const graph = compileGooseGraph({ supervisor: fake.supervisor, checkpointer: new MemorySaver() })
    const config = { configurable: { thread_id: 'thread-cwd' } }

    await graph.invoke({ prompt: 'first', cwd: '/w1' }, config)
    await graph.invoke({ prompt: 'second', cwd: '/w2' }, config)

    expect(fake.newSessions).toEqual(['session-1', 'session-2'])
  })

  it('新建与复用会话都会调用 onSession 登记', async function () {
    const fake = buildFakeGoose([{ reply: 'a' }, { reply: 'b' }])
    const seen: Array<{ threadID: string; sessionId: string }> = []
    const graph = compileGooseGraph({
      supervisor: fake.supervisor,
      checkpointer: new MemorySaver(),
      onSession: function (threadID, sessionId) {
        seen.push({ threadID, sessionId })
      }
    })
    const config = { configurable: { thread_id: 'thread-on-session' } }

    await graph.invoke({ prompt: 'a', cwd: '/w' }, config)
    await graph.invoke({ prompt: 'b', cwd: '/w' }, config)

    expect(seen).toEqual([
      { threadID: 'thread-on-session', sessionId: 'session-1' },
      { threadID: 'thread-on-session', sessionId: 'session-1' }
    ])
  })

  it('旧 session 失效时重开一次并把新 sessionId 写回', async function () {
    const fake = buildFakeGoose([
      { reply: '第一轮' },
      { reply: '', failWith: 'session not found: -32002' },
      { reply: '重开后' }
    ])
    const graph = compileGooseGraph({ supervisor: fake.supervisor, checkpointer: new MemorySaver() })
    const config = { configurable: { thread_id: 'thread-b' } }

    await graph.invoke({ prompt: 'first', cwd: '/w' }, config)
    const second = await graph.invoke({ prompt: 'second', cwd: '/w' }, config)

    expect(second.reply).toBe('重开后')
    expect(second.sessionId).toBe('session-2')
    expect(fake.newSessions).toEqual(['session-1', 'session-2'])
  })

  it('只认「会话类」错误：普通失败仍要抛出', function () {
    expect(isStaleSession(new Error('session not found: -32002'))).toBe(true)
    expect(isStaleSession(new Error('session closed'))).toBe(true)
    expect(isStaleSession(new Error('ACP session/prompt 超时'))).toBe(false)
    expect(isStaleSession(new Error('network down'))).toBe(false)
  })

  it('MCP 配置变了（app 重启换了桥端口）就重开会话，不沿用旧工具面', async function () {
    const fake = buildFakeGoose([{ reply: '第一轮' }, { reply: '第二轮' }])
    const graph = compileGooseGraph({ supervisor: fake.supervisor, checkpointer: new MemorySaver() })
    const config = { configurable: { thread_id: 'thread-c' } }
    const servers = function (url: string) {
      return [
        {
          name: 'local',
          command: 'cogito-mcp.exe',
          args: [],
          env: [{ name: 'COGITO_BRIDGE_URL', value: url }]
        }
      ]
    }

    await graph.invoke(
      { prompt: 'first', cwd: '/w', mcpServers: servers('http://127.0.0.1:50001') },
      config
    )
    // 桥端口变了：旧会话挂的 cogito-mcp 再也连不上，必须换会话而不是复用
    const second = await graph.invoke(
      { prompt: 'second', cwd: '/w', mcpServers: servers('http://127.0.0.1:50002') },
      config
    )

    expect(second.sessionId).toBe('session-2')
    expect(fake.newSessions).toEqual(['session-1', 'session-2'])
  })

  it('MCP 配置没变时继续复用（指纹稳定，不白丢上下文）', async function () {
    const fake = buildFakeGoose([{ reply: '第一轮' }, { reply: '第二轮' }])
    const graph = compileGooseGraph({ supervisor: fake.supervisor, checkpointer: new MemorySaver() })
    const config = { configurable: { thread_id: 'thread-d' } }
    const servers = [
      {
        name: 'local',
        command: 'cogito-mcp.exe',
        args: [],
        // env 顺序变了不算变化：指纹排序后再比
        env: [
          { name: 'COGITO_BRIDGE_URL', value: 'http://127.0.0.1:50001' },
          { name: 'COGITO_SESSION_ID', value: 'goose-acp:t' }
        ]
      }
    ]
    const reordered = [
      {
        ...servers[0],
        env: [
          { name: 'COGITO_SESSION_ID', value: 'goose-acp:t' },
          { name: 'COGITO_BRIDGE_URL', value: 'http://127.0.0.1:50001' }
        ]
      }
    ]

    await graph.invoke({ prompt: 'first', cwd: '/w', mcpServers: servers }, config)
    const second = await graph.invoke(
      { prompt: 'second', cwd: '/w', mcpServers: reordered },
      config
    )

    expect(second.sessionId).toBe('session-1')
    expect(fake.newSessions).toEqual(['session-1'])
  })
})

/**
 * 权限档（mode）必须在**每一轮**下发到 goose 的 `configOptions.mode`。
 *
 * 用 `session/set_mode` 是错的：goose 对那个方法宽容返回 `{}` 但状态不变
 * （实测：设 approve 后 write 仍直接执行）。这里锁住三件事：
 * 1. 走 `session/set_config_option`，`configId='mode'`；
 * 2. 不传 mode 时不下发（沿用 goose 当前档，避免把 `undefined` 写成某个值）；
 * 3. 复用会话时**仍然**下发 —— 用户中途换档必须立刻生效，不能只认首轮。
 */
describe('权限档下发（mode → goose configOption）', function () {
  function setConfigCalls(fake: { requests: { method: string; params: unknown }[] }) {
    return fake.requests.filter(function (call) {
      return call.method === 'session/set_config_option'
    })
  }

  it('首轮按 mode 下发 session/set_config_option', async function () {
    const fake = buildFakeGoose([{ reply: 'ok' }])
    const graph = compileGooseGraph({ supervisor: fake.supervisor, checkpointer: new MemorySaver() })
    const config = { configurable: { thread_id: 'mode-a' } }

    await graph.invoke({ prompt: 'x', cwd: '/w', mode: 'approve' }, config)

    expect(setConfigCalls(fake)).toEqual([
      {
        method: 'session/set_config_option',
        params: { sessionId: 'session-1', configId: 'mode', value: 'approve' }
      }
    ])
  })

  it('没传 mode 就不下发（沿用 goose 当前档）', async function () {
    const fake = buildFakeGoose([{ reply: 'ok' }])
    const graph = compileGooseGraph({ supervisor: fake.supervisor, checkpointer: new MemorySaver() })
    const config = { configurable: { thread_id: 'mode-b' } }

    await graph.invoke({ prompt: 'x', cwd: '/w' }, config)

    expect(setConfigCalls(fake)).toEqual([])
  })

  it('复用会话时换档：第二轮按新值再下发一次', async function () {
    const fake = buildFakeGoose([{ reply: 'a' }, { reply: 'b' }])
    const graph = compileGooseGraph({ supervisor: fake.supervisor, checkpointer: new MemorySaver() })
    const config = { configurable: { thread_id: 'mode-c' } }

    await graph.invoke({ prompt: 'first', cwd: '/w', mode: 'approve' }, config)
    await graph.invoke({ prompt: 'second', cwd: '/w', mode: 'smart_approve' }, config)

    const values = setConfigCalls(fake).map(function (call) {
      return (call.params as { value: string }).value
    })
    expect(values).toEqual(['approve', 'smart_approve'])
    // 两轮同一个 goose 会话
    expect(fake.newSessions).toEqual(['session-1'])
  })
})
