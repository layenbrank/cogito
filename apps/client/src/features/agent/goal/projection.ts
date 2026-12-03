/**
 * 目标快照的客户端读模型（agentd 是真源，这里只是镜像）。
 *
 * 为什么需要**同步**读：审批策略（`approval-decision.ts` / `effective-approval.ts`）
 * 与通知抑制（`notify.ts`）都是在同步路径上判断「这个会话是不是在无人值守地推进」，
 * 而网络读不可能同步。所以真源由 `goal` 帧推下来落在内存里。
 *
 * 为什么要独立一份而不是直接写 `agent_goal`：那张表是 automation 的目标状态机
 * （`features/automation/runner.ts` 自己驱动轮次），把 chat 的目标写进去会让两边
 * 互相覆盖，而且「有行 = 在跑」的语义会被 agentd 的六态撑破。
 *
 * 快照引用必须稳定：`useSyncExternalStore` 要求同一个状态返回同一个对象，
 * 所以每次变更都**整份替换** Map 里的值，不在原地改。
 */

import { useCallback, useSyncExternalStore } from 'react'
import type { GoalTask } from '@cogito/agent-protocol/goal'
import type { AgentdGoalPayload, AgentdGoalRecord } from '@cogito/agent-runtime/agentd/runs'

interface GoalProjection {
  /** null = agentd 说这个会话没有目标（`clear` 之后） */
  goal: AgentdGoalRecord | null
  tasks: readonly GoalTask[]
}

const projections = new Map<string, GoalProjection>()
const listeners = new Set<() => void>()

function notify(): void {
  for (const listener of Array.from(listeners)) listener()
}

function toReadThreadID(threadID: string): string {
  return threadID.trim()
}

/**
 * 写一份快照（`goal` 帧、启动/迁移回包都走这里）。
 *
 * `clear` 也落在同一条路径上：`goal: null` 是合法快照（表示"没有目标"），
 * 与"还没同步过"（`read` 返回 null）必须区分开 —— 前者要收起横幅，后者要等首帧。
 */
function applyGoalProjection(threadID: string, payload: Omit<AgentdGoalPayload, 'action'>): void {
  const id = toReadThreadID(threadID)
  if (!id) return
  const next: GoalProjection = { goal: payload.goal, tasks: payload.tasks ?? [] }
  const previous = projections.get(id)
  if (
    previous &&
    previous.goal === next.goal &&
    previous.tasks === next.tasks
  ) {
    return
  }
  projections.set(id, next)
  notify()
}

/** 同步读；`null` = 这个会话还没同步过（与「没有目标」不同） */
function readGoalProjection(threadID: string | null | undefined): GoalProjection | null {
  if (!threadID) return null
  return projections.get(toReadThreadID(threadID)) ?? null
}

/** 会话被删 / DB 重置：丢掉镜像，别在界面上留一个不存在的目标 */
function forgetGoalProjection(threadID: string): void {
  const id = toReadThreadID(threadID)
  if (!id) return
  if (projections.delete(id)) notify()
}

function subscribeGoalProjection(listener: () => void): () => void {
  listeners.add(listener)
  return function () {
    listeners.delete(listener)
  }
}

function useGoalProjection(threadID: string | null): GoalProjection | null {
  const read = useCallback(
    function () {
      return readGoalProjection(threadID)
    },
    [threadID]
  )
  return useSyncExternalStore(subscribeGoalProjection, read, read)
}

/** 只给测试用：清空镜像，避免用例之间互相污染 */
function resetGoalProjection(): void {
  projections.clear()
  notify()
}

export {
  applyGoalProjection,
  forgetGoalProjection,
  readGoalProjection,
  resetGoalProjection,
  subscribeGoalProjection,
  useGoalProjection
}
export type { GoalProjection }
