/**
 * 目标模式的提示词（agentd 侧生成，随每轮 turn 的 `systemText` 下发）。
 *
 * 三条设计约束，都是从竞品源码里对出来的：
 * 1. **完成由工具信号决定**（Copilot `manage_todo_list` / Codex `update_plan`），
 *    停止由宿主的 stop hook 之外再补一次审计轮问「真的成了吗」；
 * 2. **目标原文每轮都重述**：长上下文里模型会把「顺手做点别的」当成目标（漂移）；
 * 3. **计划和执行分开问**：同一个 turn 里既规划又动手，模型往往跳过取证。
 */

import type { GoalSpec, GoalTask } from '@cogito/agent-protocol/goal'

/** 每轮都挂的系统提示：它比用户消息更难被后续上下文冲掉 */
function buildGoalSystemText(spec: GoalSpec): string {
  return [
    '## 目标模式（Cogito）',
    '',
    '你在**无人值守**地推进一个目标。用户可能不在场，所以：',
    '',
    `目标（唯一终态，不许改写）：${spec.objective}`,
    '',
    '### 硬性规则',
    '- 进度只有一个真源：先 `cogito_goal_get` 读当前目标与任务清单，再 `cogito_goal_update` 写状态。',
    '- **只有拿到证据**（命令输出、文件内容、测试/构建结果）证明目标达成，才调用',
    '  `cogito_goal_update({ status: "complete", summary: "..." })`；summary 写「怎么证明的」。',
    '- 自己解决不了的阻塞（缺凭据、需求自相矛盾、权限被拒、环境不可用）→',
    '  `cogito_goal_update({ status: "blocked", summary: "..." })`，summary 必须写「用户要做什么」。',
    '- 需要用户拍板、但可以先做别的 → `cogito_goal_update({ status: "paused", summary: "..." })`。',
    '- 不要口头宣布「已完成 / 全部搞定」；**没有工具调用就等于没有完成**，宿主会继续推。',
    '- 不要重复已完成的步骤；每轮只推进当前那一个任务，做完立刻回报，别攒到最后。',
    '- 改动落在工作区里，别把成果只写在聊天里；验证输出要贴关键行，不要只写「测试通过」。'
  ].join('\n')
}

/** 第一阶段：让 planner 产出可执行的清单（结构化，便于解析） */
function buildPlanPrompt(spec: GoalSpec): string {
  return [
    '先规划，不要动手。',
    '',
    `目标：${spec.objective}`,
    '',
    '请先在工作区里做**只读取证**（读文件 / 搜符号 / 看目录结构，必要时读构建脚本），',
    '然后把目标拆成 3–8 个**可独立验证**的任务，按依赖顺序排列。',
    '',
    '输出要求：只给一个 ```json 代码块，形如',
    '```json',
    '{"tasks":[{"id":"t1","title":"...","prompt":"这一步具体要做什么、怎么验证","dependsOn":[]}]}',
    '```',
    '- `id` 用 `t1`、`t2`……；`dependsOn` 只能引用本清单里的 id；',
    '- `title` 一句话（不超过 40 字），`prompt` 写清「做什么 + 怎么验证」；',
    '- 最后一个任务必须是「验证目标达成」类任务（跑构建/测试/实际使用一遍）；',
    '- 除这个 json 块以外不要输出别的内容。',
    '下一轮会按清单逐条把任务交回给你执行。'
  ].join('\n')
}

interface TaskPromptInput {
  spec: GoalSpec
  task: GoalTask
  /** 第几条（从 1 开始）与被跳过的任务数，用来给模型一个位置感 */
  index: number
  total: number
  done: readonly string[]
}

/** 执行阶段：一次只问一个任务 */
function buildTaskPrompt(input: TaskPromptInput): string {
  const { spec, task, index, total, done } = input
  const lines = [
    `继续推进目标：${spec.objective}`,
    '',
    `当前任务（${index}/${total}）：${task.title}`
  ]
  if (task.prompt) lines.push('', `具体要求：${task.prompt}`)
  if (done.length > 0) {
    lines.push('', `已完成：${done.join('、')}`)
  }
  lines.push(
    '',
    '只做这一件事，做完用一两句话说明「改了什么 + 怎么验证的」。',
    '如果这一步就能让整个目标达成，直接调用 `cogito_goal_update({ status: "complete" })`；',
    '如果它被证明做不到，调用 `cogito_goal_update({ status: "blocked" })` 说明原因。'
  )
  return lines.join('\n')
}

/**
 * 收尾审计：对齐 Codex 的 stop hook —— 模型说「好了」不等于真的好了。
 * 只有一轮，且只问「证据」，不再拆新任务（否则会无限扩活）。
 */
function buildAuditPrompt(spec: GoalSpec, tasks: readonly GoalTask[]): string {
  const lines = [
    '清单上的任务都已处理完。现在做**收尾审计**，不要开新任务。',
    '',
    `目标：${spec.objective}`,
    ''
  ]
  if (tasks.length > 0) {
    lines.push('任务清单：')
    for (const task of tasks) lines.push(`- [${task.status}] ${task.title}`)
    lines.push('')
  }
  lines.push(
    '请逐条核对目标里要求的每一件事，用只读工具取证（读文件 / 跑测试 / 跑构建），然后：',
    '- 全部达成 → `cogito_goal_update({ status: "complete", summary: "证据：..." })`；',
    '- 还有缺口 → 直接补完缺口（允许改动），补完再判断；',
    '- 有做不到的部分 → `cogito_goal_update({ status: "blocked", summary: "缺什么/需要用户做什么" })`。'
  )
  return lines.join('\n')
}

export { buildAuditPrompt, buildGoalSystemText, buildPlanPrompt, buildTaskPrompt }
export type { TaskPromptInput }
