/**
 * 目标任务的解析与调度（纯函数，不碰数据库 / goose）。
 *
 * planner 是**模型**，它的输出是文本，所以这里必须容忍三种现实：
 * 1. 首选的 ```json 块（结构最稳）；
 * 2. 模型改用 markdown 清单（`1.` / `- [ ]`）；
 * 3. 什么都没解析出来 —— 返回 `null`，让调用方把整件事当成「一轮能做完的目标」，
 *    而不是把 "做一个网站" 拆成一条同名任务自我循环。
 *
 * 上限 `MAX_GOAL_TASKS` 是防跑飞的：模型很爱把「读文件」也写进清单，
 * 几十条任务意味着几十轮 goose 会话，预算瞬间见底。
 */

import type { GoalTask } from '@cogito/agent-protocol/goal'

/** 一次目标最多接受多少条任务（超出部分直接丢弃，不做二次规划） */
const MAX_GOAL_TASKS = 12

interface ParsedPlan {
  tasks: GoalTask[]
  source: 'json' | 'list'
}

/** 从一段文本里解析任务清单；解析不出任何任务时返回 `null` */
function parseGoalPlan(text: string): ParsedPlan | null {
  const trimmed = typeof text === 'string' ? text.trim() : ''
  if (!trimmed) return null
  const fromJSON = parseJSONPlan(trimmed)
  if (fromJSON) return { tasks: fromJSON, source: 'json' }
  const fromList = parseListPlan(trimmed)
  if (fromList.length > 0) return { tasks: fromList, source: 'list' }
  return null
}

/**
 * 取最后一个能解析出任务清单的 fenced 代码块。
 *
 * 取最后一个不是随意的：模型通常在开头复述计划、结尾才给出「最终清单」，
 * 而 `session/update` 聚合出来的正文是**全量**文本（含中间草稿）。
 */
function parseJSONPlan(text: string): GoalTask[] | null {
  const blocks = text.matchAll(/```(?:json)?\s*\n([\s\S]*?)```/g)
  let found: GoalTask[] | null = null
  for (const block of blocks) {
    const parsed = toReadTaskArray(block[1] ?? '')
    if (parsed && parsed.length > 0) found = parsed
  }
  if (found) return found
  // 没写围栏的裸 JSON 也认：模型偶尔直接吐 `{"tasks": [...]}`
  const bare = text.match(/\{[\s\S]*"tasks"[\s\S]*\}/)
  if (bare) return toReadTaskArray(bare[0])
  return null
}

function toReadTaskArray(source: string): GoalTask[] | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(source.trim())
  } catch {
    return null
  }
  const raw = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object'
      ? (parsed as { tasks?: unknown }).tasks
      : null
  if (!Array.isArray(raw)) return null
  const tasks: GoalTask[] = []
  for (const item of raw.slice(0, MAX_GOAL_TASKS)) {
    const task = toReadTask(item, tasks.length + 1)
    if (task) tasks.push(task)
  }
  return toDedupe(tasks)
}

function toReadTask(item: unknown, ordinal: number): GoalTask | null {
  if (typeof item === 'string') {
    const title = item.trim()
    return title ? { id: `t${ordinal}`, title, status: 'pending' } : null
  }
  if (!item || typeof item !== 'object' || Array.isArray(item)) return null
  const record = item as Record<string, unknown>
  const title = typeof record.title === 'string' ? record.title.trim() : ''
  if (!title) return null
  const rawID = typeof record.id === 'string' ? record.id.trim() : ''
  const task: GoalTask = {
    id: toReadTaskID(rawID, ordinal),
    title,
    status: 'pending'
  }
  if (typeof record.prompt === 'string' && record.prompt.trim()) task.prompt = record.prompt.trim()
  const dependsOn = toReadIDList(record.dependsOn ?? record.depends_on)
  if (dependsOn.length > 0) task.dependsOn = dependsOn
  if (record.parallelizable === true) task.parallelizable = true
  return task
}

/**
 * id 只保留 `[a-z0-9._-]`：它会进 SQLite 主键与前端 key，不允许带空格与冒号。
 * 统统转小写是为了让 `T1` / `t1` 指向同一个任务 —— 模型两种写法都会用。
 */
function toReadTaskID(raw: string, ordinal: number): string {
  const cleaned = raw.toLowerCase().replace(/[^a-z0-9._-]/g, '').slice(0, 40)
  return cleaned || `t${ordinal}`
}

function toReadIDList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const out: string[] = []
  for (const item of value) {
    if (typeof item !== 'string' || !item.trim()) continue
    const id = toReadTaskID(item.trim(), 0)
    if (!out.includes(id)) out.push(id)
  }
  return out
}

/** 重名 id 会让 `setTaskStatus` 一次改多行，这里按出现顺序改名 */
function toDedupe(tasks: GoalTask[]): GoalTask[] {
  const seen = new Set<string>()
  return tasks.map(function (task, index) {
    let id = task.id
    if (seen.has(id)) id = `${id}-${index + 1}`
    seen.add(id)
    return { ...task, id }
  })
}

/**
 * 兜底解析：markdown 有序 / 无序清单，忽略 `[x]`（模型可能把它当进度回显）。
 * 只认「同一段连续清单」中最长的那一段 —— 短句列表多半是解释而不是计划。
 */
function parseListPlan(text: string): GoalTask[] {
  const lines = text.split(/\r?\n/)
  const runs: string[][] = []
  let current: string[] = []
  for (const line of lines) {
    const match = line.match(/^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s*)?(.+)$/)
    if (match) {
      const title = (match[1] ?? '').trim()
      if (title) current.push(title)
      continue
    }
    if (current.length > 0) {
      runs.push(current)
      current = []
    }
  }
  if (current.length > 0) runs.push(current)
  const best = runs.reduce<string[]>(
    function (acc, run) {
      return run.length > acc.length ? run : acc
    },
    []
  )
  return best.slice(0, MAX_GOAL_TASKS).map(function (title, index) {
    return { id: `t${index + 1}`, title: title.slice(0, 200), status: 'pending' }
  })
}

interface TaskSelection {
  /** 下一个可以跑的任务（依赖全部完成） */
  ready: GoalTask | null
  /** 依赖永远不会满足的任务（依赖 id 不在清单里 / 依赖本身已 blocked） */
  deadlocked: GoalTask[]
}

/**
 * 选下一个任务。**串行**推进：agentd 只有一个 goose 会话，并行会撞 `-32602`。
 *
 * `deferred` 视为「本次不做」：既不阻塞后续任务，也不算未完成 ——
 * 只排除了它自己的依赖者（依赖一个被推迟的任务仍然会 deadlock）。
 */
function selectNextTask(tasks: readonly GoalTask[]): TaskSelection {
  const byID = new Map<string, GoalTask>()
  for (const task of tasks) byID.set(task.id, task)
  const done = function (id: string): boolean {
    return byID.get(id)?.status === 'completed'
  }
  const deadlocked: GoalTask[] = []
  let ready: GoalTask | null = null
  for (const task of tasks) {
    if (task.status !== 'pending') continue
    const dependsOn = task.dependsOn ?? []
    const missing = dependsOn.filter(function (id) {
      const dependency = byID.get(id)
      return !dependency || dependency.status === 'blocked'
    })
    if (missing.length > 0) {
      deadlocked.push(task)
      continue
    }
    if (!ready && dependsOn.every(done)) ready = task
  }
  return { ready, deadlocked }
}

/** 是否还有「值得再跑一轮」的任务（completed / deferred 都不算） */
function hasOpenTasks(tasks: readonly GoalTask[]): boolean {
  return tasks.some(function (task) {
    return task.status !== 'completed' && task.status !== 'deferred'
  })
}

export {
  MAX_GOAL_TASKS,
  hasOpenTasks,
  parseGoalPlan,
  selectNextTask
}
export type { ParsedPlan, TaskSelection }
