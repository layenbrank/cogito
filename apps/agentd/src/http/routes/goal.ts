/**
 * 目标路由（`/threads/:id/goal`）。agentd 是目标状态的**真源**。
 *
 * ## 客户端只做两件事
 *
 * 1. `action: 'start'` —— 启动一个目标（带 runID 与 spec）；
 * 2. `action: 'transition' | 'task' | 'decision' | 'clear'` —— 上报状态迁移 / 任务状态 /
 *    决策幂等键 / 清空。
 *
 * ## `runID` 为什么要校验
 *
 * 上一轮的工具调用可能在目标被替换**之后**才回来。没有归属校验的话，一个迟到的
 * `transition` 会改写新目标（把刚启动的目标直接标成 complete）。所以
 * `runID` 缺省时取当前目标的，显式给了就要匹配，不匹配一律 409。
 *
 * ## 恢复与停机
 *
 * `active` 就重新驱动；其它状态（含终态）先停掉在飞的那一轮 —— 否则它会继续跑完
 * 当前任务，把刚写下的 paused / blocked 又推成完成。
 */

import type { Express, Request, Response } from 'express'

import {
  GOAL_STATUSES,
  GOAL_TASK_STATUSES,
  toReadGoalSpec
} from '@cogito/agent-protocol/goal'
import type { GoalStatus, GoalTaskStatus } from '@cogito/agent-protocol/goal'

import type { GoalStore } from '@/infrastructure/db/goal-store'
import { sendError } from '@/http/errors'

interface GoalRouteDeps {
  goals: GoalStore | null
  /** 线程是否已登记（未登记一律 404） */
  hasThread(threadID: string): boolean
  /** 广播 `goal` 帧（回包由本文件自己发，保证「先回包再开跑」的顺序） */
  broadcastGoal(threadID: string, action: string): void
  /** 启动（或恢复）目标驱动 */
  startDriving(threadID: string, runID: string): void
  /** 停掉驱动并掐掉在飞的那一轮 */
  stopDriving(threadID: string): void
  /** 清空目标：先停循环再删行 */
  clearGoal(threadID: string): void
}

function toReadThreadID(req: Request): string {
  return String(req.params.threadId ?? '')
}

function toReadBodyString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function mountGoalRoutes(app: Express, deps: GoalRouteDeps): void {
  app.get('/threads/:threadId/goal', function (req: Request, res: Response) {
    const goals = deps.goals
    if (!goals) {
      sendError(res, 'goal_unavailable', '目标存储没装配')
      return
    }
    const threadID = toReadThreadID(req)
    if (!deps.hasThread(threadID)) {
      sendError(res, 'thread_not_found', '这个会话没在这里登记')
      return
    }
    res.json(goals.read(threadID))
  })

  app.post('/threads/:threadId/goal', function (req: Request, res: Response) {
    const goals = deps.goals
    if (!goals) {
      sendError(res, 'goal_unavailable', '目标存储没装配')
      return
    }
    const threadID = toReadThreadID(req)
    if (!deps.hasThread(threadID)) {
      sendError(res, 'thread_not_found', '这个会话没在这里登记')
      return
    }
    const body = (req.body ?? {}) as Record<string, unknown>
    const action = toReadBodyString(body.action)
    const runID = toReadBodyString(body.runID)

    try {
      if (action === 'start') {
        const spec = toReadGoalSpec(body.spec)
        if (!runID || !spec) {
          sendError(res, 'goal_invalid', 'start 需要 runID 与合法 spec.objective')
          return
        }
        goals.start({ threadID, runID, spec })
        deps.broadcastGoal(threadID, 'start')
        // 回包之后再开跑：客户端拿到首个快照就能渲染任务清单，不用等第一轮 turn
        res.json(goals.read(threadID))
        deps.startDriving(threadID, runID)
        return
      }

      if (action === 'transition') {
        const status = toReadBodyString(body.status)
        // 工具调用不知道 runID：缺省时用当前目标的 runID；显式给了仍做归属校验
        const currentRunID = goals.readGoal(threadID)?.runID ?? ''
        const effectiveRunID = runID || currentRunID
        if (!effectiveRunID || !GOAL_STATUSES.includes(status as GoalStatus)) {
          sendError(res, 'goal_invalid', 'status 不在目标状态机里')
          return
        }
        const goal = goals.transition(
          threadID,
          effectiveRunID,
          status as GoalStatus,
          toReadBodyString(body.reason) || null
        )
        if (!goal) {
          sendError(res, 'goal_run_mismatch', '这条回执属于上一个目标')
          return
        }
        deps.broadcastGoal(threadID, 'transition')
        res.json(goals.read(threadID))
        if (goal.status === 'active') deps.startDriving(threadID, effectiveRunID)
        else deps.stopDriving(threadID)
        return
      }

      if (action === 'task') {
        const taskID = toReadBodyString(body.taskID)
        const status = toReadBodyString(body.status)
        const currentRunID = goals.readGoal(threadID)?.runID ?? ''
        const effectiveRunID = runID || currentRunID
        if (
          !effectiveRunID ||
          !taskID ||
          !GOAL_TASK_STATUSES.includes(status as GoalTaskStatus)
        ) {
          sendError(res, 'goal_invalid', 'task 需要 runID/taskID/合法 status')
          return
        }
        if (!goals.setTaskStatus(threadID, effectiveRunID, taskID, status as GoalTaskStatus)) {
          sendError(res, 'task_not_found', '这个任务不在当前目标里')
          return
        }
        deps.broadcastGoal(threadID, 'task')
        res.json(goals.read(threadID))
        return
      }

      if (action === 'decision') {
        const decisionID = toReadBodyString(body.decisionID)
        const currentRunID = goals.readGoal(threadID)?.runID ?? ''
        const effectiveRunID = runID || currentRunID
        if (!effectiveRunID || !decisionID) {
          sendError(res, 'goal_invalid', 'decision 需要 runID/decisionID')
          return
        }
        // 只认第一次：真正的审计行由客户端按这个 id 幂等落库
        res.json({ created: goals.recordDecisionKey(decisionID, threadID, effectiveRunID) })
        return
      }

      if (action === 'clear') {
        deps.clearGoal(threadID)
        res.json({ goal: null, tasks: [] })
        return
      }

      sendError(res, 'goal_action_invalid', `未知 action：${action}`)
    } catch (error) {
      sendError(
        res,
        'goal_failed',
        error instanceof Error ? error.message : String(error)
      )
    }
  })
}

export { mountGoalRoutes }
export type { GoalRouteDeps }
