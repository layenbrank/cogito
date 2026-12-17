/**
 * 会话台账的用例层：读库、乐观写、事件广播。
 *
 * 不依赖 zustand / React：状态通过 `HistoryCommit` 端口读写，单测用内存实现即可。
 */
import { reportCaught } from '@/utils/exception-report'

import type { HistoryRepository } from './repository'
import type {
  AgentEvent,
  Message,
  Session,
  Usage,
  Workspace,
  WorkspaceFolder
} from './schema'
import {
  toReadMessageWrite,
  toReadSessionWrite,
  toReadUsageWrite,
  toReadWorkspaceFolderWrite,
  toReadWorkspaceWrite
} from './schema'
import { runOptimistic } from './service/optimistic'
import type { HistoryCommit } from './service/optimistic'

interface HistoryServiceDeps {
  repository: HistoryRepository
  port: HistoryCommit
  emit: (event: AgentEvent) => void
  now?: () => number
}

interface HistoryService {
  loadSessions: () => Promise<Session[]>
  findSession: (key: string) => Session | null
  syncActiveSession: (key: string | null) => void
  writeSessions: (values: Session[]) => Promise<void>
  updateSessions: (values: Partial<Session>[]) => Promise<void>
  removeSessions: (keys: string[]) => Promise<void>
  replaceSessions: (sessions: Session[]) => void
  touchSession: (key: string, at?: number) => void

  loadMessages: (sessionID?: string) => Promise<Message[]>
  findMessage: (key: string) => Message | null
  writeMessages: (values: Message[]) => Promise<void>
  updateMessages: (values: Partial<Message>[], options?: { skip?: boolean }) => Promise<void>
  removeMessages: (keys: string[]) => Promise<void>
  replaceMessages: (messages: Message[]) => void

  loadWorkspaces: () => Promise<Workspace[]>
  writeWorkspaces: (values: Workspace[]) => Promise<void>
  updateWorkspaces: (values: Partial<Workspace>[]) => Promise<void>
  removeWorkspaces: (keys: string[]) => Promise<void>
  replaceWorkspaces: (workspaces: Workspace[]) => void
  activateWorkspace: (workspaceID: string | null) => void

  loadWorkspaceFolders: (workspaceID?: string) => Promise<WorkspaceFolder[]>
  writeWorkspaceFolders: (values: WorkspaceFolder[]) => Promise<void>
  updateWorkspaceFolders: (values: Partial<WorkspaceFolder>[]) => Promise<void>
  removeWorkspaceFolders: (keys: string[]) => Promise<void>
  replaceWorkspaceFolders: (workspaceID: string, folders: WorkspaceFolder[]) => Promise<void>

  loadUsages: (filter?: { sessionID?: string }) => Promise<Usage[]>
  writeUsages: (values: Usage[]) => Promise<void>
  updateUsages: (values: Partial<Usage>[]) => Promise<void>
  removeUsages: (keys: string[]) => Promise<void>
}

function toUpdates<T extends { id?: string }>(
  values: Partial<T>[]
): Array<{ key: string; change: Omit<Partial<T>, 'id'> }> {
  return values.map(function (value) {
    const { id, ...change } = value
    return { key: id!, change }
  })
}

function createHistoryService(deps: HistoryServiceDeps): HistoryService {
  const { repository, port, emit } = deps
  const now = deps.now ?? Date.now

  async function loadMessages(sessionID?: string): Promise<Message[]> {
    try {
      const messages = await repository.readMessages(sessionID)
      const next = structuredClone(port.read())
      if (sessionID) {
        const others = next.messages.filter(function (message) {
          return message.sessionID !== sessionID
        })
        next.messages = others.concat(messages).toSorted(function (a, b) {
          return a.createdAt - b.createdAt
        })
      } else {
        next.messages = messages
      }
      next.messagesLoaded = true
      port.commit(next, 'toReadMessages')
      emit({ type: 'MESSAGE:SYNCED', payload: messages, timestamp: now() })
      return messages
    } catch (error) {
      reportCaught('agent-store.toReadMessages', error)
      const next = structuredClone(port.read())
      next.messagesLoaded = true
      port.commit(next, 'toReadMessages/error')
      return []
    }
  }

  return {
    async loadSessions() {
      try {
        const sessions = await repository.readSessions()
        const next = structuredClone(port.read())
        next.sessions = sessions
        next.sessionsLoaded = true
        if (!next.activeSessionID && sessions[0]) {
          next.activeSessionID = sessions[0].id
        }
        port.commit(next, 'toReadSessions')
        if (next.activeSessionID) await loadMessages(next.activeSessionID)
        emit({ type: 'SESSION:SYNCED', payload: sessions, timestamp: now() })
        return sessions
      } catch (error) {
        reportCaught('agent-store.toReadSessions', error)
        const next = structuredClone(port.read())
        next.sessionsLoaded = true
        port.commit(next, 'toReadSessions/error')
        return []
      }
    },

    findSession(key) {
      const session = port.read().sessions.find(function (item) {
        return item.id === key
      })
      const next = structuredClone(port.read())
      next.activeSessionID = key
      port.commit(next, 'toReadSession/active')
      emit({ type: 'SESSION:TOREAD', payload: { session }, timestamp: now() })
      return session ?? null
    },

    syncActiveSession(key) {
      if (port.read().activeSessionID === key) return
      const next = structuredClone(port.read())
      next.activeSessionID = key
      port.commit(next, 'toSyncActiveSession')
    },

    async writeSessions(values) {
      await runOptimistic(port, {
        label: 'toWriteSession',
        apply(draft) {
          draft.sessions.push(...values)
        },
        async write() {
          await repository.writeSessions(values.map(toReadSessionWrite))
          emit({ type: 'SESSION:INSERTED', payload: values, timestamp: now() })
        }
      })
    },

    async updateSessions(values) {
      const hasID = values.every(function (value) {
        return Boolean(value.id)
      })
      if (!hasID) throw new Error('ID is required')

      const updates = new Map<string, Partial<Session>>()
      for (const value of values) {
        if (value.id) updates.set(value.id, value)
      }
      await runOptimistic(port, {
        label: 'toUpdateSession',
        apply(draft) {
          draft.sessions = draft.sessions.map(function (item) {
            const update = updates.get(item.id)
            return update ? Object.assign({}, item, update) : item
          })
        },
        async write() {
          await repository.updateSessions(toUpdates(values))
          emit({ type: 'SESSION:UPDATED', payload: values, timestamp: now() })
        }
      })
    },

    async removeSessions(keys) {
      const keySet = new Set(keys)
      await runOptimistic(port, {
        label: 'toRemoveSession',
        apply(draft) {
          draft.sessions = draft.sessions.filter(function (session) {
            return !keySet.has(session.id)
          })
          if (draft.activeSessionID && keySet.has(draft.activeSessionID)) {
            draft.activeSessionID = draft.sessions[0]?.id ?? null
          }
        },
        async write() {
          await repository.removeSessions(keys)
          const active = port.read().activeSessionID
          if (active) await loadMessages(active)
          emit({ type: 'SESSION:REMOVED', payload: keys, timestamp: now() })
        }
      })
    },

    replaceSessions(sessions) {
      const next = structuredClone(port.read())
      next.sessions = sessions
      port.commit(next, 'toUpdateSessions/synced')
      emit({ type: 'SESSION:SYNCED', payload: sessions, timestamp: now() })
    },

    touchSession(key, at) {
      const updatedAt = at ?? now()
      const next = structuredClone(port.read())
      const session = next.sessions.find(function (item) {
        return item.id === key
      })
      if (!session || session.updatedAt >= updatedAt) return
      session.updatedAt = updatedAt
      port.commit(next, 'toTouchSession')
      emit({ type: 'SESSION:UPDATED', payload: [{ id: key, updatedAt }], timestamp: updatedAt })
    },

    loadMessages,
    findMessage(key) {
      const message = port.read().messages.find(function (item) {
        return item.id === key
      })
      emit({ type: 'MESSAGE:TOREAD', payload: { message }, timestamp: now() })
      return message ?? null
    },

    async writeMessages(values) {
      await runOptimistic(port, {
        label: 'toWriteMessage',
        apply(draft) {
          draft.messages = draft.messages.concat(values)
        },
        async write() {
          await repository.writeMessages(values.map(toReadMessageWrite))
          emit({ type: 'MESSAGE:INSERTED', payload: values, timestamp: now() })
        }
      })
    },

    async updateMessages(values, options) {
      const hasID = values.every(function (value) {
        return Boolean(value.id)
      })
      if (!hasID) throw new Error('ID is required')

      const updates = new Map<string, Partial<Message>>()
      for (const value of values) {
        if (value.id) updates.set(value.id, value)
      }
      await runOptimistic(port, {
        label: 'toUpdateMessage',
        apply(draft) {
          draft.messages = draft.messages
            .map(function (item) {
              const update = updates.get(item.id)
              return update ? Object.assign({}, item, update) : item
            })
            .toSorted(function (a, b) {
              return a.createdAt - b.createdAt
            })
        },
        async write() {
          if (options?.skip) return
          await repository.updateMessages(toUpdates(values))
          emit({ type: 'MESSAGE:UPDATED', payload: values, timestamp: now() })
        }
      })
    },

    async removeMessages(keys) {
      const former = structuredClone(port.read())
      try {
        // 服务端会按 parentID 级联删子孙：用返回集合收敛，而不是入参
        const removed = await repository.removeMessages(keys)
        const removedSet = new Set(removed)
        const next = structuredClone(former)
        next.messages = former.messages.filter(function (message) {
          return !removedSet.has(message.id)
        })
        port.commit(next, 'toRemoveMessage/settled')
        emit({ type: 'MESSAGE:REMOVED', payload: removed, timestamp: now() })
      } catch (error) {
        port.commit(former, 'toRemoveMessage/rollback')
        throw error
      }
    },

    replaceMessages(messages) {
      const next = structuredClone(port.read())
      next.messages = messages
      port.commit(next, 'toUpdateMessages/synced')
      emit({ type: 'MESSAGE:SYNCED', payload: messages, timestamp: now() })
    },

    async loadWorkspaces() {
      try {
        const workspaces = await repository.readWorkspaces()
        const next = structuredClone(port.read())
        next.workspaces = workspaces
        next.workspacesLoaded = true
        if (!next.activeWorkspaceID && workspaces[0]) {
          next.activeWorkspaceID = workspaces[0].id
        }
        port.commit(next, 'toReadWorkspaces')
        emit({ type: 'WORKSPACE:SYNCED', payload: workspaces, timestamp: now() })
        return workspaces
      } catch (error) {
        reportCaught('agent-store.toReadWorkspaces', error)
        const next = structuredClone(port.read())
        next.workspacesLoaded = true
        port.commit(next, 'toReadWorkspaces/error')
        return []
      }
    },

    async writeWorkspaces(values) {
      await runOptimistic(port, {
        label: 'toWriteWorkspace',
        apply(draft) {
          draft.workspaces.push(...values)
          if (!draft.activeWorkspaceID && values[0]) {
            draft.activeWorkspaceID = values[0].id
          }
        },
        async write() {
          await repository.writeWorkspaces(values.map(toReadWorkspaceWrite))
        }
      })
    },

    async updateWorkspaces(values) {
      const hasID = values.every(function (value) {
        return Boolean(value.id)
      })
      if (!hasID) throw new Error('ID is required')

      const updates = new Map<string, Partial<Workspace>>()
      for (const value of values) {
        if (value.id) updates.set(value.id, value)
      }
      await runOptimistic(port, {
        label: 'toUpdateWorkspace',
        apply(draft) {
          draft.workspaces = draft.workspaces
            .map(function (item) {
              const update = updates.get(item.id)
              return update ? Object.assign({}, item, update) : item
            })
            .filter(function (item) {
              return !item.archivedAt
            })
          if (
            draft.activeWorkspaceID &&
            !draft.workspaces.some(function (item) {
              return item.id === draft.activeWorkspaceID
            })
          ) {
            draft.activeWorkspaceID = draft.workspaces[0]?.id ?? null
          }
        },
        async write() {
          await repository.updateWorkspaces(toUpdates(values))
        }
      })
    },

    async removeWorkspaces(keys) {
      const keySet = new Set(keys)
      await runOptimistic(port, {
        label: 'toRemoveWorkspace',
        apply(draft) {
          draft.workspaces = draft.workspaces.filter(function (workspace) {
            return !keySet.has(workspace.id)
          })
          draft.workspaceFolders = draft.workspaceFolders.filter(function (folder) {
            return !keySet.has(folder.workspaceID)
          })
          if (draft.activeWorkspaceID && keySet.has(draft.activeWorkspaceID)) {
            draft.activeWorkspaceID = draft.workspaces[0]?.id ?? null
          }
        },
        async write() {
          await repository.removeWorkspaces(keys)
        }
      })
    },

    replaceWorkspaces(workspaces) {
      const next = structuredClone(port.read())
      next.workspaces = workspaces
      port.commit(next, 'toUpdateWorkspaces/synced')
      emit({ type: 'WORKSPACE:SYNCED', payload: workspaces, timestamp: now() })
    },

    activateWorkspace(workspaceID) {
      const next = structuredClone(port.read())
      next.activeWorkspaceID = workspaceID
      port.commit(next, 'toActivateWorkspace')
    },

    async loadWorkspaceFolders(workspaceID) {
      try {
        const folders = await repository.readWorkspaceFolders(workspaceID)
        const next = structuredClone(port.read())
        if (workspaceID) {
          next.workspaceFolders = [
            ...next.workspaceFolders.filter(function (folder) {
              return folder.workspaceID !== workspaceID
            }),
            ...folders
          ]
        } else {
          next.workspaceFolders = folders
        }
        next.workspaceFoldersLoaded = true
        port.commit(next, 'toReadWorkspaceFolders')
        emit({ type: 'WORKSPACE_FOLDER:SYNCED', payload: folders, timestamp: now() })
        return folders
      } catch (error) {
        reportCaught('agent-store.toReadWorkspaceFolders', error)
        const next = structuredClone(port.read())
        next.workspaceFoldersLoaded = true
        port.commit(next, 'toReadWorkspaceFolders/error')
        return []
      }
    },

    async writeWorkspaceFolders(values) {
      await runOptimistic(port, {
        label: 'toWriteWorkspaceFolder',
        apply(draft) {
          draft.workspaceFolders.push(...values)
        },
        async write() {
          await repository.writeWorkspaceFolders(values.map(toReadWorkspaceFolderWrite))
        }
      })
    },

    async updateWorkspaceFolders(values) {
      const hasID = values.every(function (value) {
        return Boolean(value.id)
      })
      if (!hasID) throw new Error('ID is required')

      const updates = new Map<string, Partial<WorkspaceFolder>>()
      for (const value of values) {
        if (value.id) updates.set(value.id, value)
      }
      await runOptimistic(port, {
        label: 'toUpdateWorkspaceFolder',
        apply(draft) {
          draft.workspaceFolders = draft.workspaceFolders.map(function (item) {
            const update = updates.get(item.id)
            return update ? Object.assign({}, item, update) : item
          })
        },
        async write() {
          await repository.updateWorkspaceFolders(toUpdates(values))
        }
      })
    },

    async removeWorkspaceFolders(keys) {
      const keySet = new Set(keys)
      await runOptimistic(port, {
        label: 'toRemoveWorkspaceFolder',
        apply(draft) {
          draft.workspaceFolders = draft.workspaceFolders.filter(function (folder) {
            return !keySet.has(folder.id)
          })
        },
        async write() {
          await repository.removeWorkspaceFolders(keys)
        }
      })
    },

    async replaceWorkspaceFolders(workspaceID, folders) {
      const removeKeys = port
        .read()
        .workspaceFolders.filter(function (folder) {
          return folder.workspaceID === workspaceID
        })
        .map(function (folder) {
          return folder.id
        })
      await runOptimistic(port, {
        label: 'toReplaceWorkspaceFolders',
        apply(draft) {
          draft.workspaceFolders = [
            ...draft.workspaceFolders.filter(function (folder) {
              return folder.workspaceID !== workspaceID
            }),
            ...folders
          ]
        },
        async write() {
          if (removeKeys.length) await repository.removeWorkspaceFolders(removeKeys)
          if (folders.length) {
            await repository.writeWorkspaceFolders(folders.map(toReadWorkspaceFolderWrite))
          }
        }
      })
    },

    async loadUsages(filter) {
      try {
        const usages = await repository.readUsages(filter)
        const next = structuredClone(port.read())
        // 按 session 拉取时合并进全局，勿整表覆盖（其它会话用量还在 settings 页要用）
        if (filter?.sessionID) {
          const kept = next.usages.filter(function (usage) {
            return usage.sessionID !== filter.sessionID
          })
          next.usages = [...kept, ...usages]
        } else {
          next.usages = usages
        }
        next.usagesLoaded = true
        port.commit(next, 'toReadUsages')
        return usages
      } catch (error) {
        reportCaught('agent-store.toReadUsages', error)
        const next = structuredClone(port.read())
        next.usagesLoaded = true
        port.commit(next, 'toReadUsages/error')
        return []
      }
    },

    async writeUsages(values) {
      await runOptimistic(port, {
        label: 'toWriteUsage',
        apply(draft) {
          draft.usages.push(...values)
        },
        async write() {
          await repository.writeUsages(values.map(toReadUsageWrite))
        }
      })
    },

    async updateUsages(values) {
      const hasID = values.every(function (value) {
        return Boolean(value.id)
      })
      if (!hasID) throw new Error('ID is required')

      const updates = new Map<string, Partial<Usage>>()
      for (const value of values) {
        if (value.id) updates.set(value.id, value)
      }
      await runOptimistic(port, {
        label: 'toUpdateUsage',
        apply(draft) {
          draft.usages = draft.usages.map(function (item) {
            const update = updates.get(item.id)
            return update ? Object.assign({}, item, update) : item
          })
        },
        async write() {
          await repository.updateUsages(toUpdates(values))
        }
      })
    },

    async removeUsages(keys) {
      const keySet = new Set(keys)
      await runOptimistic(port, {
        label: 'toRemoveUsage',
        apply(draft) {
          draft.usages = draft.usages.filter(function (usage) {
            return !keySet.has(usage.id)
          })
        },
        async write() {
          await repository.removeUsages(keys)
        }
      })
    }
  }
}

export { createHistoryService }
export type { HistoryService, HistoryServiceDeps }
