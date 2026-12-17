/**
 * 台账的唯一 IO 点：只调 `@/apis/agent-*`，不解释业务规则。
 */
import {
  DELETE_AGENT_MESSAGES,
  GET_AGENT_MESSAGES,
  PATCH_AGENT_MESSAGES,
  POST_AGENT_MESSAGES
} from '@/apis/agent-message'
import {
  DELETE_AGENT_USAGES,
  GET_AGENT_USAGES,
  PATCH_AGENT_USAGES,
  POST_AGENT_USAGES
} from '@/apis/agent-provider'
import {
  DELETE_AGENT_SESSIONS,
  GET_AGENT_SESSIONS,
  PATCH_AGENT_SESSIONS,
  POST_AGENT_SESSIONS
} from '@/apis/agent-session'
import {
  DELETE_AGENT_WORKSPACES,
  DELETE_AGENT_WORKSPACE_FOLDERS,
  GET_AGENT_WORKSPACES,
  GET_AGENT_WORKSPACE_FOLDERS,
  PATCH_AGENT_WORKSPACES,
  PATCH_AGENT_WORKSPACE_FOLDERS,
  POST_AGENT_WORKSPACES,
  POST_AGENT_WORKSPACE_FOLDERS
} from '@/apis/agent-workspace'

import type {
  Message,
  MessageUpdate,
  Session,
  SessionUpdate,
  Usage,
  UsageUpdate,
  Workspace,
  WorkspaceFolder,
  WorkspaceFolderUpdate,
  WorkspaceUpdate
} from './schema'

interface HistoryRepository {
  readSessions: () => Promise<Session[]>
  writeSessions: (values: Session[]) => Promise<void>
  updateSessions: (values: SessionUpdate[]) => Promise<void>
  removeSessions: (keys: string[]) => Promise<string[]>

  readMessages: (sessionID?: string) => Promise<Message[]>
  writeMessages: (values: Message[]) => Promise<void>
  updateMessages: (values: MessageUpdate[]) => Promise<void>
  removeMessages: (keys: string[]) => Promise<string[]>

  readWorkspaces: () => Promise<Workspace[]>
  writeWorkspaces: (values: Workspace[]) => Promise<void>
  updateWorkspaces: (values: WorkspaceUpdate[]) => Promise<void>
  removeWorkspaces: (keys: string[]) => Promise<void>

  readWorkspaceFolders: (workspaceID?: string) => Promise<WorkspaceFolder[]>
  writeWorkspaceFolders: (values: WorkspaceFolder[]) => Promise<void>
  updateWorkspaceFolders: (values: WorkspaceFolderUpdate[]) => Promise<void>
  removeWorkspaceFolders: (keys: string[]) => Promise<void>

  readUsages: (filter?: { sessionID?: string }) => Promise<Usage[]>
  writeUsages: (values: Usage[]) => Promise<void>
  updateUsages: (values: UsageUpdate[]) => Promise<void>
  removeUsages: (keys: string[]) => Promise<void>
}

function createHistoryRepository(): HistoryRepository {
  return {
    readSessions() {
      return GET_AGENT_SESSIONS<Session[]>()
    },
    writeSessions(values) {
      return POST_AGENT_SESSIONS(values)
    },
    updateSessions(values) {
      return PATCH_AGENT_SESSIONS(values)
    },
    removeSessions(keys) {
      return DELETE_AGENT_SESSIONS(keys)
    },

    readMessages(sessionID) {
      return GET_AGENT_MESSAGES<Message[]>(sessionID ? { sessionID } : {})
    },
    writeMessages(values) {
      return POST_AGENT_MESSAGES(values)
    },
    updateMessages(values) {
      return PATCH_AGENT_MESSAGES(values)
    },
    removeMessages(keys) {
      return DELETE_AGENT_MESSAGES(keys)
    },

    readWorkspaces() {
      return GET_AGENT_WORKSPACES<Workspace[]>({ archived: false })
    },
    writeWorkspaces(values) {
      return POST_AGENT_WORKSPACES(values)
    },
    updateWorkspaces(values) {
      return PATCH_AGENT_WORKSPACES(values)
    },
    removeWorkspaces(keys) {
      return DELETE_AGENT_WORKSPACES(keys)
    },

    readWorkspaceFolders(workspaceID) {
      return GET_AGENT_WORKSPACE_FOLDERS<WorkspaceFolder[]>(workspaceID ? { workspaceID } : {})
    },
    writeWorkspaceFolders(values) {
      return POST_AGENT_WORKSPACE_FOLDERS(values)
    },
    updateWorkspaceFolders(values) {
      return PATCH_AGENT_WORKSPACE_FOLDERS(values)
    },
    removeWorkspaceFolders(keys) {
      return DELETE_AGENT_WORKSPACE_FOLDERS(keys)
    },

    readUsages(filter) {
      return GET_AGENT_USAGES<Usage[]>(filter?.sessionID ? { sessionID: filter.sessionID } : {})
    },
    writeUsages(values) {
      return POST_AGENT_USAGES(values)
    },
    updateUsages(values) {
      return PATCH_AGENT_USAGES(values)
    },
    removeUsages(keys) {
      return DELETE_AGENT_USAGES(keys)
    }
  }
}

export { createHistoryRepository }
export type { HistoryRepository }
