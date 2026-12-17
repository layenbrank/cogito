/**
 * zustand 容器：只存快照与动作，动作全部委托给 service。
 */
import { create } from 'zustand'
import type { StateCreator } from 'zustand'
import { devtools, subscribeWithSelector } from 'zustand/middleware'
import { immer } from 'zustand/middleware/immer'

import type { HistoryRepository } from './repository'
import { createHistoryService } from './service'
import type { AgentEvent, HistorySnapshot, HistoryStoreState } from './schema'

const INITIAL_SNAPSHOT: HistorySnapshot = {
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

function toSnapshot(state: HistoryStoreState): HistorySnapshot {
  return {
    sessions: state.sessions,
    activeSessionID: state.activeSessionID,
    sessionsLoaded: state.sessionsLoaded,
    messages: state.messages,
    messagesLoaded: state.messagesLoaded,
    workspaces: state.workspaces,
    workspaceFolders: state.workspaceFolders,
    activeWorkspaceID: state.activeWorkspaceID,
    workspacesLoaded: state.workspacesLoaded,
    workspaceFoldersLoaded: state.workspaceFoldersLoaded,
    usages: state.usages,
    usagesLoaded: state.usagesLoaded
  }
}

type HistoryStateCreator = StateCreator<
  HistoryStoreState,
  [
    ['zustand/devtools', never],
    ['zustand/subscribeWithSelector', never],
    ['zustand/immer', never]
  ],
  [],
  HistoryStoreState
>

interface HistoryStoreDeps {
  repository: HistoryRepository
  emit: (event: AgentEvent) => void
}

function createHistoryStore(deps: HistoryStoreDeps) {
  const stateCreator: HistoryStateCreator = function (set, get) {
    const service = createHistoryService({
      repository: deps.repository,
      emit: deps.emit,
      port: {
        read() {
          return toSnapshot(get())
        },
        commit(next, label) {
          set(next, false, label)
        }
      }
    })

    return {
      ...INITIAL_SNAPSHOT,
      toReadSessions: service.loadSessions,
      toReadSession: service.findSession,
      toSyncActiveSession: service.syncActiveSession,
      toWriteSession: service.writeSessions,
      toUpdateSession: service.updateSessions,
      toRemoveSession: service.removeSessions,
      toUpdateSessions: service.replaceSessions,
      toTouchSession: service.touchSession,

      toReadMessages: service.loadMessages,
      toReadMessage: service.findMessage,
      toWriteMessage: service.writeMessages,
      toUpdateMessage: service.updateMessages,
      toRemoveMessage: service.removeMessages,
      toUpdateMessages: service.replaceMessages,

      toReadWorkspaces: service.loadWorkspaces,
      toWriteWorkspace: service.writeWorkspaces,
      toUpdateWorkspace: service.updateWorkspaces,
      toRemoveWorkspace: service.removeWorkspaces,
      toUpdateWorkspaces: service.replaceWorkspaces,
      toActivateWorkspace: service.activateWorkspace,

      toReadWorkspaceFolders: service.loadWorkspaceFolders,
      toWriteWorkspaceFolder: service.writeWorkspaceFolders,
      toUpdateWorkspaceFolder: service.updateWorkspaceFolders,
      toRemoveWorkspaceFolder: service.removeWorkspaceFolders,
      toReplaceWorkspaceFolders: service.replaceWorkspaceFolders,

      toReadUsages: service.loadUsages,
      toWriteUsage: service.writeUsages,
      toUpdateUsage: service.updateUsages,
      toRemoveUsage: service.removeUsages
    }
  }

  return create<HistoryStoreState>()(
    devtools(
      subscribeWithSelector(immer(stateCreator)),
      {
        name: 'AgentStore',
        enabled: import.meta.env.DEV
      }
    )
  )
}

type HistoryStore = ReturnType<typeof createHistoryStore>

export { createHistoryStore }
export type { HistoryStore }
