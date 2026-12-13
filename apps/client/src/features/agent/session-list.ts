/**
 * 会话列表口径：哪些 `agent_session` 行算「用户会话」。
 *
 * 子代理派生的会话（`origin: 'subagent'`）有自己的 transcript 与 ACP 绑定，但那是一次
 * 派生的内部工作区，不是用户开的会话 —— VS Code Copilot / Codex / Claude Code / Cursor
 * 都把它排除在会话列表与 resume 选择器之外，只在父对话里以可展开卡片呈现
 * （见 `docs/decisions/agent-subagent-boundary.md`）。
 *
 * 左栏、会话搜索、命令面板与任务「固定对话」共用这一把尺子：漏掉任何一处都会变成
 * 「搜得到、左栏里没有」，或者让定时任务绑到一个子会话上。
 */
type SessionLike = { origin?: string | null }

function isSubagentSession(session: SessionLike | null | undefined): boolean {
  return session?.origin === 'subagent'
}

/** 老库 / 列表项还没水合时 `origin` 缺席：按用户会话处理，不能把整张列表判没 */
function isListedSession(session: SessionLike | null | undefined): boolean {
  return !isSubagentSession(session)
}

export { isListedSession, isSubagentSession }
