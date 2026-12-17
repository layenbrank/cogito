/**
 * 子任务审批卡：子会话要写文件 / 执行命令时，把请求浮在**父会话**对话区底部等用户拍板。
 *
 * 为什么卡片长在这里而不是子会话里：子会话的审批卡只存在于它自己的消息流中，而用户正在
 * 干别的（父会话里等结果），根本看不见 —— 这就是以前「子任务一律拒绝写工具」的由来。
 * 现在把请求提升到父会话，用户点一次，子会话继续跑；不点就 5 分钟后按拒绝收尾。
 *
 * 与工具卡的审批条的差别：那条属于**某一条消息**（历史重建、票据失效都要按快照渲染），
 * 这里属于**运行中的票据**，来源是 `features/agent/subagent-approvals.ts` 的待办队列。
 */
import { ApprovalCard } from '@cogito/design/assistant/approval-card'
import { useEffect, useSyncExternalStore } from 'react'

import { chatModelPort } from '@/features/agent/session/instance'
import {
  listSubagentApprovals,
  settleSubagentApproval,
  subscribeSubagentApprovals,
  type SubagentApproval
} from '@/features/agent/approval'
import { isShellTool, toAgentToolLabel } from '@/features/agent/tool-labels'
import { summarize } from '@/features/agent/present/tool-card-format'
import { toShellCommand } from '@/features/agent/present/tool-output'
import { useAgentStore } from '@/features/agent/session/history'
import { isSubagentSession } from '@/features/agent/session-list'
import { useSessionThreadID } from '@/views/agent/chat/components/use-session-thread-id'

/** 票据是否已被别处答过（用户可能点进了子会话自己的卡）—— 一秒一次足够 */
const STALE_CHECK_MS = 1_000

const EMPTY: readonly SubagentApproval[] = []

function usePendingApprovals(): readonly SubagentApproval[] {
  return useSyncExternalStore(
    subscribeSubagentApprovals,
    listSubagentApprovals,
    function () {
      return EMPTY
    }
  )
}

function findDetail(item: SubagentApproval): string {
  if (isShellTool(item.toolName)) {
    const shell = toShellCommand(item.input)
    if (shell) return shell.command
  }
  return summarize(item.input)
}

function SubagentApprovalRow(props: { item: SubagentApproval }) {
  const item = props.item
  const detail = findDetail(item)
  return (
    <ApprovalCard
      state="request"
      title={`子任务「${item.jobTitle}」需要你确认`}
      subtitle={`${toAgentToolLabel(item.toolName)} · 允许后它继续跑；拒绝则这一步不做，它会带着原因收尾`}
      command={detail || undefined}
      allowOnceLabel="允许一次"
      denyLabel="拒绝"
      onAllowOnce={function () {
        settleSubagentApproval(item.toolCallID, true)
      }}
      onDeny={function () {
        settleSubagentApproval(item.toolCallID, false)
      }}
    />
  )
}

function SubagentApprovalSurface() {
  const pending = usePendingApprovals()
  const parentSessionID = useSessionThreadID()

  // 队列是全局的，卡片只该出现在**发起它的父会话**里：否则用户在 B 会话时会看到
  // A 会话子任务要写文件的卡。父会话 id 从子会话行上取（`origin=subagent` 的 `parentID`），
  // 不必往票据里加字段；取不到就照旧显示 —— 宁可多显示一次，也别让卡悄悄消失。
  const visible = pending.filter(function (item) {
    const child = useAgentStore.getState().sessions.find(function (session) {
      return session.id === item.threadID
    })
    const parent = child && isSubagentSession(child) ? (child.parentID ?? null) : null
    return parent === null || parentSessionID === null || parent === parentSessionID
  })

  // 用户在子会话自己的卡上答过之后，这张卡要立刻消失：否则点它就是一个已失效的票据
  useEffect(
    function () {
      if (visible.length === 0) return undefined
      const timer = setInterval(function () {
        for (const item of visible) {
          const live = chatModelPort.findApprovalState?.(item.toolCallID)
          // `boolean` = 已经有结论（`pending` / `null` 都不算：一个是还在等，一个是查不到）
          if (typeof live === 'boolean') settleSubagentApproval(item.toolCallID, live)
        }
      }, STALE_CHECK_MS)
      return function () {
        clearInterval(timer)
      }
    },
    [visible]
  )

  if (visible.length === 0) return null
  return (
    <div
      data-slot="subagent-approval-surface"
      className="mx-4 mb-3 flex max-h-[50vh] flex-col gap-2 overflow-y-auto">
      {visible.map(function (item) {
        return (
          <SubagentApprovalRow
            key={item.toolCallID}
            item={item}
          />
        )
      })}
    </div>
  )
}

export { SubagentApprovalSurface }
