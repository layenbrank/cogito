import { beforeEach, describe, expect, it, vi } from 'vitest'

const runThreadPrompt = vi.hoisted(function () {
  return vi.fn(async function* (_threadID: string, _input: { agentMode?: string }) {})
})
const findSendBlocker = vi.hoisted(function () {
  return vi.fn(async function () {
    return null as string | null
  })
})
const commitThreadMode = vi.hoisted(function () {
  return vi.fn(async function () {})
})

vi.mock('@/features/agent/session/port', function () {
  return {
    runThreadPrompt,
    findApprovalState: vi.fn(),
    requestThreadPermission: vi.fn(),
    respondToApproval: vi.fn(),
    respondToElicitation: vi.fn()
  }
})

vi.mock('@/features/quota/gate', async function (importOriginal) {
  const actual: Record<string, unknown> = await importOriginal()
  return { ...actual, findSendBlocker }
})

vi.mock('@/features/agent/context/prompt-project', function () {
  return {
    buildSystemPrompt: vi.fn(async function () {
      return 'system'
    }),
    findAgentCwd: function () {
      return null
    }
  }
})

vi.mock('@/features/agent/run/background-turn', async function (importOriginal) {
  const actual: Record<string, unknown> = await importOriginal()
  return {
    ...actual,
    consumeBackgroundTurn: async function* (
      _threadID: string,
      _uiSignal: AbortSignal | undefined,
      start: (signal: AbortSignal) => AsyncIterable<unknown>
    ) {
      yield* start(new AbortController().signal)
    }
  }
})

vi.mock('@/features/agent/mode', async function (importOriginal) {
  const actual: Record<string, unknown> = await importOriginal()
  return { ...actual, commitThreadMode }
})

import { buildModelPort } from '@/features/agent/run/model'
import { useProviderStore, type AgentProvider } from '@/stores/provider'

function makeProvider(): AgentProvider {
  return {
    id: 'openai-1',
    kind: 'openai',
    name: 'OpenAI',
    baseUrl: null,
    models: null,
    model: 'gpt-4o',
    enabled: true,
    createdAt: 1,
    updatedAt: 1
  }
}

function resetProviders(providers: AgentProvider[]) {
  useProviderStore.setState({
    providers,
    providersLoaded: true,
    activeProviderID: providers[0]?.id ?? null,
    activeProviderPicked: true
  })
}

async function drain(events: AsyncIterable<{ kind: string; message?: string }>) {
  const collected: { kind: string; message?: string }[] = []
  for await (const event of events) collected.push(event)
  return collected
}

describe('buildModelPort.run 早退', function () {
  beforeEach(function () {
    runThreadPrompt.mockClear()
    findSendBlocker.mockReset()
    findSendBlocker.mockResolvedValue(null)
    commitThreadMode.mockClear()
    resetProviders([])
  })

  it('缺少 threadID 时首帧给出错误，不发起运行', async function () {
    const port = buildModelPort()
    const events = await drain(
      port.run(
        {
          providerID: 'openai-1',
          model: 'gpt-4o',
          messages: [{ role: 'user', content: '你好' }],
          host: {}
        },
        new AbortController().signal
      )
    )

    expect(events[0]).toMatchObject({
      kind: 'error',
      message: '[agent/port] 会话身份未就绪，已拒绝发起运行'
    })
    expect(runThreadPrompt).not.toHaveBeenCalled()
  })

  it('配额拦截时直接返回错误，不调用 runThreadPrompt', async function () {
    resetProviders([makeProvider()])
    findSendBlocker.mockResolvedValue('今日额度已用尽')
    const port = buildModelPort()
    const events = await drain(
      port.run(
        {
          providerID: 'openai-1',
          model: 'gpt-4o',
          messages: [{ role: 'user', content: '你好' }],
          host: { threadID: 'thread-1', workspaceID: null }
        },
        new AbortController().signal
      )
    )

    expect(
      events.map(function (event) {
        return event.kind
      })
    ).toEqual(['error'])
    expect(events[0]?.message).toBe('今日额度已用尽')
    expect(runThreadPrompt).not.toHaveBeenCalled()
  })

  it('计划模式遇到开工句时切到执行再发', async function () {
    resetProviders([makeProvider()])
    const port = buildModelPort()
    await drain(
      port.run(
        {
          providerID: 'openai-1',
          model: 'gpt-4o',
          messages: [
            {
              role: 'user',
              content: '开始执行',
              metadata: { modeSnapshot: { mode: 'plan', at: 1 } }
            }
          ],
          host: { threadID: 'thread-1', workspaceID: null }
        },
        new AbortController().signal
      )
    )

    expect(commitThreadMode).toHaveBeenCalledWith('thread-1', 'agent')
    expect(runThreadPrompt).toHaveBeenCalledTimes(1)
    const prompt = runThreadPrompt.mock.calls[0]?.[1]
    expect(prompt).toMatchObject({ agentMode: 'agent' })
  })
})
