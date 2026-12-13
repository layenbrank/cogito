import { describe, expect, it, vi } from 'vitest'

import type { HistoryRepository } from './repository'
import { createHistoryService } from './service'
import type { AgentEvent, HistorySnapshot, Message, Session, Usage } from './schema'

function session(id: string, updatedAt = 1): Session {
  return {
    id,
    title: id,
    pinned: false,
    providerID: null,
    workspaceID: null,
    createdAt: 1,
    updatedAt,
    unread: false
  }
}

function message(id: string, sessionID: string, createdAt = 1): Message {
  return {
    id,
    content: id,
    parentID: null,
    format: 'local',
    sessionID,
    createdAt,
    updatedAt: createdAt
  }
}

function usage(id: string, sessionID: string): Usage {
  return {
    id,
    runID: id,
    sessionID,
    providerID: null,
    model: 'm',
    inputTokens: 1,
    outputTokens: 1,
    totalTokens: 2,
    createdAt: 1
  }
}

const EMPTY: HistorySnapshot = {
  sessions: [],
  activeSessionID: null,
  sessionsLoaded: false,
  messages: [],
  messagesLoaded: false,
  workspaces: [],
  workspaceFolders: [],
  activeWorkspaceID: null,
  workspacesLoaded: false,
  workspaceFoldersLoaded: false,
  usages: [],
  usagesLoaded: false
}

function createHarness(repository: Partial<HistoryRepository>, initial: Partial<HistorySnapshot> = {}) {
  let state: HistorySnapshot = { ...EMPTY, ...initial }
  const labels: string[] = []
  const events: AgentEvent[] = []
  const service = createHistoryService({
    repository: repository as HistoryRepository,
    emit(event) {
      events.push(event)
    },
    port: {
      read() {
        return state
      },
      commit(next, label) {
        state = next
        labels.push(label)
      }
    },
    now: function () {
      return 1_000
    }
  })
  return {
    service,
    labels,
    events,
    get state() {
      return state
    }
  }
}

describe('history 服务', function () {
  it('读会话：无 active 时选首项，并补读该会话消息', async function () {
    const readMessages = vi.fn(async function () {
      return [message('m1', 's1')]
    })
    const harness = createHarness({
      readSessions: vi.fn(async function () {
        return [session('s1'), session('s2')]
      }),
      readMessages
    })

    await harness.service.loadSessions()

    expect(harness.state.sessions.map((item) => item.id)).toEqual(['s1', 's2'])
    expect(harness.state.activeSessionID).toBe('s1')
    expect(harness.state.messages.map((item) => item.id)).toEqual(['m1'])
    expect(readMessages).toHaveBeenCalledWith('s1')
    expect(harness.events.map((event) => event.type)).toEqual(['MESSAGE:SYNCED', 'SESSION:SYNCED'])
  })

  it('写会话失败时整份回滚', async function () {
    const harness = createHarness({
      writeSessions: vi.fn(async function () {
        throw new Error('db down')
      })
    })
    const row = session('s1')

    await expect(harness.service.writeSessions([row])).rejects.toThrow('db down')

    expect(harness.state.sessions).toEqual([])
    expect(harness.labels).toEqual(['toWriteSession/optimistic', 'toWriteSession/rollback'])
  })

  it('更新会话按 id 合并并回滚', async function () {
    const harness = createHarness(
      {
        updateSessions: vi.fn(async function () {
          throw new Error('nope')
        })
      },
      { sessions: [session('s1', 1), session('s2', 1)] }
    )

    await expect(harness.service.updateSessions([{ id: 's1', title: '改名' }])).rejects.toThrow(
      'nope'
    )

    expect(harness.state.sessions[0].title).toBe('s1')
  })

  it('删除当前会话后回落首项并重读消息', async function () {
    const readMessages = vi.fn(async function () {
      return [message('m2', 's2')]
    })
    const harness = createHarness(
      {
        removeSessions: vi.fn(async function () {
          return ['s1']
        }),
        readMessages
      },
      {
        sessions: [session('s1'), session('s2')],
        activeSessionID: 's1',
        messages: [message('m1', 's1')]
      }
    )

    await harness.service.removeSessions(['s1'])

    expect(harness.state.activeSessionID).toBe('s2')
    expect(harness.state.sessions.map((item) => item.id)).toEqual(['s2'])
    expect(readMessages).toHaveBeenCalledWith('s2')
  })

  it('按会话读消息时替换该会话、保留其它会话', async function () {
    const harness = createHarness(
      {
        readMessages: vi.fn(async function () {
          return [message('m2', 's2', 5)]
        })
      },
      {
        messages: [message('m1', 's1', 1), message('m0', 's2', 3)]
      }
    )

    await harness.service.loadMessages('s2')

    expect(harness.state.messages.map((item) => item.id)).toEqual(['m1', 'm2'])
  })

  it('touch 只前进不回退', function () {
    const harness = createHarness({}, { sessions: [session('s1', 100)] })

    harness.service.touchSession('s1', 50)
    expect(harness.state.sessions[0].updatedAt).toBe(100)

    harness.service.touchSession('s1', 200)
    expect(harness.state.sessions[0].updatedAt).toBe(200)
    expect(harness.events.at(-1)?.type).toBe('SESSION:UPDATED')
  })

  it('删除消息以服务端级联结果为准', async function () {
    const harness = createHarness(
      {
        removeMessages: vi.fn(async function () {
          return ['m1', 'm1-child']
        })
      },
      {
        messages: [message('m1', 's1'), message('m1-child', 's1'), message('m2', 's1')]
      }
    )

    await harness.service.removeMessages(['m1'])

    expect(harness.state.messages.map((item) => item.id)).toEqual(['m2'])
  })

  it('按会话读用量时合并而非整表覆盖', async function () {
    const harness = createHarness(
      {
        readUsages: vi.fn(async function () {
          return [usage('u2', 's2')]
        })
      },
      { usages: [usage('u1', 's1')] }
    )

    await harness.service.loadUsages({ sessionID: 's2' })

    expect(harness.state.usages.map((item) => item.id)).toEqual(['u1', 'u2'])
  })
})
