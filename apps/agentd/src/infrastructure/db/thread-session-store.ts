/**
 * 线程 → goose 会话绑定（sessionId / MCP 指纹 / cwd）。
 *
 * 单轮执行已脱离 LangGraph checkpoint，但跨轮仍必须复用同一个 goose 会话，
 * 否则模型看不到上一轮上下文。表属于可重建缓存：缺失会触发 agentd 启动自愈重建。
 */

import type { AgentdDb } from '@/infrastructure/db'

interface ThreadSessionState {
  threadID: string
  sessionID: string
  mcpFingerprint: string
  mcpServers: readonly unknown[]
  cwd: string
}

interface ThreadSessionRow {
  thread_id: string
  session_id: string
  mcp_fingerprint: string
  mcp_servers: string
  cwd: string
}

function parseMcpServers(raw: string): readonly unknown[] {
  try {
    const parsed: unknown = JSON.parse(raw || '[]')
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

class ThreadSessionStore {
  private readonly db: AgentdDb

  constructor(db: AgentdDb) {
    this.db = db
  }

  read(threadID: string): ThreadSessionState | null {
    const key = threadID.trim()
    if (!key) return null
    const row = this.db.get<ThreadSessionRow>(
      'SELECT thread_id, session_id, mcp_fingerprint, mcp_servers, cwd FROM thread_session_state WHERE thread_id = ?',
      key
    )
    if (!row) return null
    return {
      threadID: row.thread_id,
      sessionID: row.session_id,
      mcpFingerprint: row.mcp_fingerprint,
      mcpServers: parseMcpServers(row.mcp_servers),
      cwd: row.cwd
    }
  }

  write(state: ThreadSessionState): void {
    if (!state.threadID.trim() || !state.sessionID.trim()) return
    this.db.run(
      `INSERT INTO thread_session_state (thread_id, session_id, mcp_fingerprint, mcp_servers, cwd, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(thread_id) DO UPDATE SET
         session_id = excluded.session_id,
         mcp_fingerprint = excluded.mcp_fingerprint,
         mcp_servers = excluded.mcp_servers,
         cwd = excluded.cwd,
         updated_at = excluded.updated_at`,
      state.threadID.trim(),
      state.sessionID,
      state.mcpFingerprint,
      JSON.stringify(state.mcpServers),
      state.cwd,
      Date.now()
    )
  }
}

export { ThreadSessionStore }
export type { ThreadSessionState }
