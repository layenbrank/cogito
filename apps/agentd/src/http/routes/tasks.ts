/**
 * 线程任务状态路由（`/threads/:id/tasks`）。
 *
 * 模型侧通过 `cogito_todo_write` / `cogito_plan_write` 工具写这里（工具 → 桥 → agentd），
 * 客户端也可以读写（右栏任务面板）。agentd 每轮把快照渲染进系统提示，因此
 * **状态一变就广播 `tasks` 帧**，让 UI 与模型看到同一份。
 */
import type { Express, Request, Response } from 'express'

import type { TaskStore } from '@/infrastructure/db/task-store'
import { sendError } from '@/http/errors'

interface TaskRouteDeps {
  tasks: TaskStore | null
  /** 线程是否已登记（未登记一律 404） */
  hasThread(threadID: string): boolean
  /** 广播 `tasks` 帧（回包由本文件自己发） */
  broadcastTasks(threadID: string, action: string): void
}

function toReadThreadID(req: Request): string {
  return String(req.params.threadId ?? '')
}

function mountTaskRoutes(app: Express, deps: TaskRouteDeps): void {
  app.get('/threads/:threadId/tasks', function (req: Request, res: Response) {
    const tasks = deps.tasks
    if (!tasks) {
      sendError(res, 'tasks_unavailable', '任务状态存储没装配')
      return
    }
    const threadID = toReadThreadID(req)
    if (!deps.hasThread(threadID)) {
      sendError(res, 'thread_not_found', '这个会话没在这里登记')
      return
    }
    res.json({ state: tasks.read(threadID) })
  })

  app.post('/threads/:threadId/tasks', function (req: Request, res: Response) {
    const tasks = deps.tasks
    if (!tasks) {
      sendError(res, 'tasks_unavailable', '任务状态存储没装配')
      return
    }
    const threadID = toReadThreadID(req)
    if (!deps.hasThread(threadID)) {
      sendError(res, 'thread_not_found', '这个会话没在这里登记')
      return
    }
    const body = (req.body ?? {}) as Record<string, unknown>
    const action = typeof body.action === 'string' ? body.action.trim() : ''

    try {
      if (action === 'clear') {
        tasks.clear(threadID)
        deps.broadcastTasks(threadID, 'clear')
        res.json({ state: null })
        return
      }
      if (action !== 'write') {
        sendError(res, 'tasks_invalid', 'action 只支持 write / clear')
        return
      }
      const state = tasks.write(threadID, body.state)
      deps.broadcastTasks(threadID, 'write')
      res.json({ state })
    } catch (error) {
      sendError(
        res,
        'tasks_invalid',
        error instanceof Error ? error.message : String(error)
      )
    }
  })
}

export { mountTaskRoutes }
