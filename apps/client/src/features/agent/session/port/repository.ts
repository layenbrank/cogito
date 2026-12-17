/**
 * 会话已经在做的持久化：ACP 绑定、corex 工具偏好、工作区文件夹、用量行。
 * 不新建库；只把对现有 store / 绑定缓存的调用收口到这里。
 */
import {
  POST_ACP_BINDING,
  recallBinding,
  type BindInput,
  type SessionBinding
} from '@/features/agent/backends/local/session-binding'
import { findPref } from '@/features/persist'
import { useAgentStore, type Usage, type WorkspaceFolder } from '@/features/agent/session/history'

function findThreadBinding(threadID: string): SessionBinding | null {
  return recallBinding(threadID)
}

function writeThreadBinding(threadID: string, input: BindInput): Promise<SessionBinding | null> {
  return POST_ACP_BINDING(threadID, input)
}

function findWorkspaceFolders(workspaceID: string | null): WorkspaceFolder[] {
  if (!workspaceID) return []
  return useAgentStore.getState().workspaceFolders.filter(function (item) {
    return item.workspaceID === workspaceID
  })
}

function writeRunUsage(rows: Usage[]): Promise<void> {
  return useAgentStore.getState().toWriteUsage(rows)
}

function findCorexMcpTools(): '0' | '1' {
  return findPref('agent').corexMcpTools
}

export {
  findCorexMcpTools,
  findThreadBinding,
  findWorkspaceFolders,
  writeRunUsage,
  writeThreadBinding
}
