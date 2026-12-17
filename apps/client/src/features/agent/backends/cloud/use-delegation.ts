/**
 * 委派长任务的副作用壳：提交、轮询进度、对审批做决定。
 *
 * 状态机（`derivePhase`）与「要不要弹审批卡」（`isApprovalPrompting`）在 `./delegate` 纯函数，
 * 这里只做三件事：发请求、按终态停轮询、把决定过的审批号记进本地集合避免重复弹窗。
 * 轮询由 `useEffect` 驱动：任务非终态时排一次延时快照，快照更新 `task` → effect 重跑再排
 * 下一次（不会积压并发请求）；终态（字典 `016` / `017`）只看 `status`，进度有
 * 「落后一步」的特性，不拿它当停轮询的信号。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import type { AgentThreadSnapshot } from '@cogito/agent-protocol/backend'
import type { ApprovalDecision, SubmitAgentTaskParams } from '@/apis/agent-task.ts'
import type { DelegationPhase } from '@/features/agent/backends/cloud/delegate.ts'
import { cloudAgentBackend } from '@/features/agent/backends/cloud/cloud-backend'
import { reportCaught } from '@/utils/exception-report'

/** 轮询间隔：台账快照是「落后一步」的进度，1.5s 足够跟手，也不会把服务端打热。 */
const POLL_INTERVAL_MS = 1500

interface Delegation {
  snapshot: AgentThreadSnapshot | null
  phase: DelegationPhase
  /** 已决定过的审批号（本地记忆，避免轮询再撞到同一条时重复弹窗） */
  decided: ReadonlySet<string>
  error: string | null
  submit: (params: SubmitAgentTaskParams) => Promise<void>
  decide: (approvalID: string, decision: ApprovalDecision) => Promise<void>
  reset: () => void
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : '操作失败'
}

function useDelegation(): Delegation {
  const [snapshot, updateSnapshot] = useState<AgentThreadSnapshot | null>(null)
  const [submitting, updateSubmitting] = useState(false)
  const [decided, updateDecided] = useState<ReadonlySet<string>>(() => new Set())
  const [error, updateError] = useState<string | null>(null)
  const threadIDRef = useRef<string | null>(null)

  const phase = useMemo<DelegationPhase>(
    function () {
      if (submitting) return 'submitted'
      if (!snapshot) return 'idle'
      if (snapshot.thread.status === 'settled') return 'settled'
      if (snapshot.thread.status === 'awaiting-approval') return 'awaiting_approval'
      return 'running'
    },
    [submitting, snapshot]
  )

  useEffect(
    function () {
      if (!snapshot || snapshot.thread.status === 'settled') return
      const id = snapshot.thread.threadID
      const controller = new AbortController()
      const timer = window.setTimeout(function () {
        cloudAgentBackend
          .read(id, controller.signal)
          .then(function (next) {
            if (!controller.signal.aborted) updateSnapshot(next)
          })
          .catch(function (error: unknown) {
            if (controller.signal.aborted) return
            console.warn('[delegate] 轮询任务进度失败:', error)
          })
      }, POLL_INTERVAL_MS)
      return function () {
        window.clearTimeout(timer)
        controller.abort()
      }
    },
    [snapshot]
  )

  const submit = useCallback(async function (params: SubmitAgentTaskParams) {
    updateError(null)
    updateSubmitting(true)
    updateDecided(new Set())
    try {
      const created = await cloudAgentBackend.submit(params)
      threadIDRef.current = created.thread.threadID
      updateSnapshot(created)
    } catch (error) {
      reportCaught('agent.delegate.submit', error)
      threadIDRef.current = null
      updateSnapshot(null)
      updateError(errorMessage(error))
    } finally {
      updateSubmitting(false)
    }
  }, [])

  const decide = useCallback(async function (gateID: string, decision: ApprovalDecision) {
    const id = threadIDRef.current
    if (!id) return
    updateError(null)
    try {
      await cloudAgentBackend.decide({
        threadID: id,
        gateID: gateID,
        decision: decision.decision,
        reason: decision.reason
      })
      updateDecided(function (prev) {
        const next = new Set(prev)
        next.add(gateID)
        return next
      })
      try {
        const next = await cloudAgentBackend.read(id)
        updateSnapshot(next)
      } catch (error) {
        reportCaught('agent.delegate.refresh', error, 'warning', { taskID: id, approvalID: gateID })
      }
    } catch (error) {
      reportCaught('agent.delegate.decide', error, 'error', {
        taskID: id,
        approvalID: gateID,
        decision
      })
      updateError(errorMessage(error))
    }
  }, [])

  const reset = useCallback(function () {
    threadIDRef.current = null
    updateSnapshot(null)
    updateSubmitting(false)
    updateDecided(new Set())
    updateError(null)
  }, [])

  return { snapshot, phase, decided, error, submit, decide, reset }
}

export { useDelegation }
export type { Delegation }

