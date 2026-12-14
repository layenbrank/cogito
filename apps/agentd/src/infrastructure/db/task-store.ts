/**
 * 线程任务状态（`task_state`）：**一个线程一份**，todo / plan / 目标共用。
 *
 * 为什么要有它：以前「执行」「计划」「目标」是三套状态（客户端 plan 档案、agentd goal_runs、
 * goose plan part），模型每轮只看得到其中一份，用户看到的和模型看到的不一定是同一个东西。
 * 这里把它收敛成一份可由工具写入、每轮随系统提示注入的状态。
 *
 * 边界：
 * - 只存「任务语义」，不存对话正文（正文仍归客户端 SQLite）；
 * - 读取时做 schema 校验：手改坏的 payload 一律当「没有状态」，不让它污染提示词；
 * - 注入有条数/字数上限：状态是提醒，不是第二份上下文。
 */
import { z } from 'zod'

import type { AgentdDb } from '@/infrastructure/db'

const TODO_STATUSES = ['pending', 'in_progress', 'completed'] as const
const STEP_STATUSES = ['pending', 'in_progress', 'completed', 'skipped'] as const
const RUN_STATUSES = ['idle', 'running', 'done', 'blocked'] as const

/** 注入提示词时的上限：超出部分不展开，只报数量。 */
const MAX_PROMPT_ITEMS = 20
const MAX_PROMPT_CHARS = 3_000

const TodoSchema = z.object({
  id: z.string().trim().min(1).max(64),
  content: z.string().trim().min(1).max(500),
  status: z.enum(TODO_STATUSES).default('pending')
})

const StepSchema = z.object({
  id: z.string().trim().min(1).max(64),
  title: z.string().trim().min(1).max(300),
  status: z.enum(STEP_STATUSES).default('pending')
})

const PlanSchema = z.object({
  title: z.string().trim().max(200).default(''),
  steps: z.array(StepSchema).max(100).default([])
})

const TaskStateSchema = z.object({
  objective: z.string().trim().max(4_000).default(''),
  status: z.enum(RUN_STATUSES).default('idle'),
  todos: z.array(TodoSchema).max(100).default([]),
  plan: PlanSchema.nullable().default(null)
})

type TaskRunStatus = (typeof RUN_STATUSES)[number]
type TaskTodoStatus = (typeof TODO_STATUSES)[number]
type TaskStepStatus = (typeof STEP_STATUSES)[number]
type TaskTodo = z.infer<typeof TodoSchema>
type TaskStep = z.infer<typeof StepSchema>
type TaskState = z.infer<typeof TaskStateSchema>

interface TaskRow {
  payload: string
}

function toReadState(raw: string): TaskState | null {
  try {
    const parsed = TaskStateSchema.safeParse(JSON.parse(raw))
    return parsed.success ? parsed.data : null
  } catch {
    // 手改过 / 半截写入：当没有状态，不要让它把提示词变成乱码
    return null
  }
}

function markTodo(status: TaskTodoStatus): string {
  if (status === 'completed') return 'x'
  return status === 'in_progress' ? '>' : ' '
}

function markStep(status: TaskStepStatus): string {
  if (status === 'completed') return 'x'
  if (status === 'skipped') return '-'
  return status === 'in_progress' ? '>' : ' '
}

class TaskStore {
  constructor(
    private readonly db: AgentdDb,
    private readonly now: () => number = Date.now
  ) {}

  read(threadID: string): TaskState | null {
    const row = this.db.get<TaskRow>(
      'SELECT payload FROM task_state WHERE thread_id = ?',
      threadID
    )
    return row ? toReadState(row.payload) : null
  }

  /** 整份覆盖（todo 语义与 Codex/Claude Code 一致：每次提交完整清单，不做增量合并）。 */
  write(threadID: string, input: unknown): TaskState {
    const parsed = TaskStateSchema.safeParse(input)
    if (!parsed.success) {
      const detail = parsed.error.issues
        .map(function (issue) {
          return `${issue.path.join('.') || '(root)'}: ${issue.message}`
        })
        .join('; ')
      throw new Error(`任务状态不合法：${detail}`)
    }
    this.db.run(
      `INSERT INTO task_state (thread_id, payload, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(thread_id) DO UPDATE SET
         payload = excluded.payload,
         updated_at = excluded.updated_at`,
      threadID,
      JSON.stringify(parsed.data),
      this.now()
    )
    return parsed.data
  }

  clear(threadID: string): void {
    this.db.run('DELETE FROM task_state WHERE thread_id = ?', threadID)
  }

  /**
   * 渲染成系统提示的一段。没有状态时返回空串（调用方据此决定是否拼接）。
   *
   * 注意：这段会参与 `systemTextHash`，状态一变就会重发系统提示 —— 这是有意的：
   * 任务状态变了还不重发，模型就会按旧清单继续干。
   */
  render(threadID: string): string {
    const state = this.read(threadID)
    if (!state) return ''
    const lines: string[] = [`<task-state status="${state.status}">`]
    if (state.objective) lines.push(`目标：${state.objective}`)

    if (state.todos.length > 0) {
      const done = state.todos.filter(function (todo) {
        return todo.status === 'completed'
      }).length
      lines.push(`待办（${done}/${state.todos.length}）：`)
      state.todos.slice(0, MAX_PROMPT_ITEMS).forEach(function (todo, index) {
        lines.push(`- [${markTodo(todo.status)}] ${index + 1}. ${todo.content}`)
      })
      if (state.todos.length > MAX_PROMPT_ITEMS) {
        lines.push(`- …另有 ${state.todos.length - MAX_PROMPT_ITEMS} 项未列出`)
      }
    }

    if (state.plan) {
      if (state.plan.title) lines.push(`计划：${state.plan.title}`)
      state.plan.steps.slice(0, MAX_PROMPT_ITEMS).forEach(function (step, index) {
        lines.push(`${index + 1}. [${markStep(step.status)}] ${step.title}`)
      })
      if (state.plan.steps.length > MAX_PROMPT_ITEMS) {
        lines.push(`…另有 ${state.plan.steps.length - MAX_PROMPT_ITEMS} 步未列出`)
      }
    }

    // 只有表头说明没内容：不注入，避免每轮多一段空壳
    if (lines.length === 1) return ''
    lines.push('</task-state>')
    lines.push('规则：同一时间只推进一个进行中的待办；全部完成前不要宣称任务结束。')
    const text = lines.join('\n')
    return text.length > MAX_PROMPT_CHARS ? `${text.slice(0, MAX_PROMPT_CHARS)}…` : text
  }
}

export { TaskStateSchema, TaskStore }
export type { TaskRunStatus, TaskState, TaskStep, TaskTodo }
