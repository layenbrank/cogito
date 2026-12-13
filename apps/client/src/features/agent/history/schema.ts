/**
 * 会话台账的形状与写库映射。没有 IO。
 */
type Session = MagneticTile.Agent.Session
type Message = MagneticTile.Agent.Message
type Workspace = MagneticTile.Agent.Workspace
type WorkspaceFolder = MagneticTile.Agent.WorkspaceFolder
type Usage = MagneticTile.Agent.Usage

interface SessionChange {
  title?: string
  pinned?: boolean
  providerID?: string | null
  workspaceID?: string | null
  unread?: boolean
}

interface MessageChange {
  content?: string
  parentID?: string | null
  format?: string
  sessionID?: string
  updatedAt?: number
}

interface SessionUpdate {
  key: string
  change: SessionChange
}

interface MessageUpdate {
  key: string
  change: MessageChange
}

interface UsageChange {
  sessionID?: string | null
  providerID?: string | null
  model?: string
  inputTokens?: number
  outputTokens?: number
  totalTokens?: number
}

interface UsageUpdate {
  key: string
  change: UsageChange
}

interface WorkspaceUpdate {
  key: string
  change: Partial<Omit<Workspace, 'id'>>
}

interface WorkspaceFolderUpdate {
  key: string
  change: Partial<Omit<WorkspaceFolder, 'id'>>
}

type EventType =
  | 'SESSION:INSERTED'
  | 'SESSION:UPDATED'
  | 'SESSION:REMOVED'
  | 'SESSION:TOREAD'
  | 'SESSION:SYNCED'
  | 'MESSAGE:SYNCED'
  | 'MESSAGE:TOREAD'
  | 'MESSAGE:INSERTED'
  | 'MESSAGE:UPDATED'
  | 'MESSAGE:REMOVED'
  | 'WORKSPACE:SYNCED'
  | 'WORKSPACE_FOLDER:SYNCED'

interface AgentEvent<T = unknown> {
  type: EventType
  payload: T
  timestamp: number
}

/** 台账的全部状态。写操作用它做乐观快照与回滚。 */
interface HistorySnapshot {
  sessions: Session[]
  activeSessionID: string | null
  sessionsLoaded: boolean
  messages: Message[]
  messagesLoaded: boolean
  workspaces: Workspace[]
  workspaceFolders: WorkspaceFolder[]
  activeWorkspaceID: string | null
  workspacesLoaded: boolean
  workspaceFoldersLoaded: boolean
  usages: Usage[]
  usagesLoaded: boolean
}

/** 台账的对外动作。名字与拆分前完全一致，消费方不需要改调用。 */
interface HistoryActions {
  toReadSessions: () => Promise<Session[]>
  toReadSession: (key: string) => Session | null
  toSyncActiveSession: (key: string | null) => void
  toWriteSession: (values: Session[]) => Promise<void>
  toUpdateSession: (values: Partial<Session>[]) => Promise<void>
  toRemoveSession: (keys: string[]) => Promise<void>
  toUpdateSessions: (sessions: Session[]) => void
  toTouchSession: (key: string, at?: number) => void

  toReadMessages: (sessionID?: string) => Promise<Message[]>
  toReadMessage: (key: string) => Message | null
  toWriteMessage: (values: Message[]) => Promise<void>
  toUpdateMessage: (values: Partial<Message>[], options?: { skip?: boolean }) => Promise<void>
  toRemoveMessage: (keys: string[]) => Promise<void>
  toUpdateMessages: (messages: Message[]) => void

  toReadWorkspaces: () => Promise<Workspace[]>
  toWriteWorkspace: (values: Workspace[]) => Promise<void>
  toUpdateWorkspace: (values: Partial<Workspace>[]) => Promise<void>
  toRemoveWorkspace: (keys: string[]) => Promise<void>
  toUpdateWorkspaces: (workspaces: Workspace[]) => void
  toActivateWorkspace: (workspaceID: string | null) => void

  toReadWorkspaceFolders: (workspaceID?: string) => Promise<WorkspaceFolder[]>
  toWriteWorkspaceFolder: (values: WorkspaceFolder[]) => Promise<void>
  toUpdateWorkspaceFolder: (values: Partial<WorkspaceFolder>[]) => Promise<void>
  toRemoveWorkspaceFolder: (keys: string[]) => Promise<void>
  toReplaceWorkspaceFolders: (workspaceID: string, folders: WorkspaceFolder[]) => Promise<void>

  toReadUsages: (filter?: { sessionID?: string }) => Promise<Usage[]>
  toWriteUsage: (values: Usage[]) => Promise<void>
  toUpdateUsage: (values: Partial<Usage>[]) => Promise<void>
  toRemoveUsage: (keys: string[]) => Promise<void>
}

type HistoryStoreState = HistorySnapshot & HistoryActions

function toReadSessionWrite(value: Session): Session {
  return {
    id: value.id,
    title: value.title,
    pinned: value.pinned,
    providerID: value.providerID,
    workspaceID: value.workspaceID,
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
    unread: value.unread,
    origin: value.origin,
    parentID: value.parentID ?? null
  }
}

function toReadMessageWrite(value: Message): Message {
  return {
    id: value.id,
    content: value.content,
    parentID: value.parentID,
    format: value.format,
    sessionID: value.sessionID,
    createdAt: value.createdAt,
    updatedAt: value.updatedAt
  }
}

function toReadWorkspaceWrite(value: Workspace): Workspace {
  return {
    id: value.id,
    title: value.title,
    icon: value.icon,
    color: value.color,
    pinned: value.pinned,
    archivedAt: value.archivedAt,
    createdAt: value.createdAt,
    updatedAt: value.updatedAt
  }
}

function toReadWorkspaceFolderWrite(value: WorkspaceFolder): WorkspaceFolder {
  return {
    id: value.id,
    workspaceID: value.workspaceID,
    path: value.path,
    sort: value.sort,
    createdAt: value.createdAt,
    updatedAt: value.updatedAt
  }
}

function toReadUsageWrite(value: Usage): Usage {
  return {
    id: value.id,
    runID: value.runID,
    sessionID: value.sessionID,
    providerID: value.providerID,
    model: value.model,
    inputTokens: value.inputTokens,
    outputTokens: value.outputTokens,
    totalTokens: value.totalTokens,
    createdAt: value.createdAt
  }
}

export type {
  AgentEvent,
  EventType,
  HistoryActions,
  HistorySnapshot,
  HistoryStoreState,
  Message,
  MessageChange,
  MessageUpdate,
  Session,
  SessionChange,
  SessionUpdate,
  Usage,
  UsageChange,
  UsageUpdate,
  Workspace,
  WorkspaceFolder,
  WorkspaceFolderUpdate,
  WorkspaceUpdate
}
export {
  toReadMessageWrite,
  toReadSessionWrite,
  toReadUsageWrite,
  toReadWorkspaceFolderWrite,
  toReadWorkspaceWrite
}
