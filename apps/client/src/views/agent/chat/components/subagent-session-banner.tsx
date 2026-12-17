/**
 * 子会话提示条：当前看的是子代理派生的会话。
 *
 * 子会话不进左栏（没有「当前位置」，也没有返回路径），所以打开它时必须自带一条回来的路 ——
 * 与 VS Code 的 Open Subagent 一致：子会话是**只读视图**，导航根永远是父对话
 * （见 `docs/decisions/agent-subagent-boundary.md`）。
 */
import { Icon } from '@iconify/react/offline'
import { useAui } from '@assistant-ui/react'
import { Button } from '@cogito/design/components/button'
import { toast } from 'sonner'

import { useSessionThreadID } from './use-session-thread-id'
import { leaveNewThread } from '@/features/agent/new-thread'
import { useAgentStore } from '@/features/agent/session/history'
import { isSubagentSession } from '@/features/agent/session-list'

function SubagentSessionBanner() {
  const aui = useAui()
  const threadID = useSessionThreadID()
  const session = useAgentStore(function (state) {
    return state.sessions.find(function (item) {
      return item.id === threadID
    })
  })
  const parentID = session?.parentID ?? null

  if (!isSubagentSession(session)) return null

  function back() {
    if (!parentID) return
    // 切到已有会话 = 放弃未落库的新会话，归属槽要清
    leaveNewThread()
    void aui.threads
      .reload()
      .then(function () {
        aui.threads.switchToThread(parentID)
      })
      .catch(function (cause: unknown) {
        toast.error(cause instanceof Error ? cause.message : '返回父会话失败')
      })
  }

  return (
    <div className="border-border/50 bg-muted/40 text-muted-foreground flex h-8 shrink-0 items-center gap-2 border-b px-3">
      <Icon
        icon="lucide:git-branch"
        className="size-3.5 shrink-0"
      />
      <span className="truncate text-xs">子任务会话 · 只读</span>
      {parentID ? (
        <Button
          variant="ghost"
          size="xs"
          className="ms-auto shrink-0"
          onClick={back}>
          <Icon
            icon="lucide:arrow-left"
            data-icon="inline-start"
          />
          返回父会话
        </Button>
      ) : null}
    </div>
  )
}

export { SubagentSessionBanner }
