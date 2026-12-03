/**
 * `POST /threads/:threadId/goal` 的请求形状。
 *
 * 为什么按 `action` 做判别联合：旧实现是一个 `if (action === ...)` 长链，每支各自
 * `toReadBodyString(body.x)`，于是「start 带了 taskID」「transition 少 status」这类错配
 * 只能靠运行期逐支判断。判别联合让**每支只允许自己的字段**，错配在边界就被拒。
 *
 * 注意分工：这里只管**形状**（类型、非空、长度、枚举）。语义 —— 预算取整、非法任务丢弃、
 * 「旧轮不能改写新目标」—— 仍由 `toReadGoalSpec` / `GoalStore` 负责，不在这里复制。
 */

import { GOAL_STATUSES, GOAL_TASK_STATUSES } from '@cogito/agent-protocol/goal'
import { z } from 'zod'

/** 用户可见的说明文本上限：与 `validation.ts` 的字符串上限同量级 */
const MAX_REASON_LENGTH = 8192

const RUN_ID = z.string().trim().min(1)
/** 工具调用不知道 runID：缺省时 agentd 回退到当前目标的 runID */
const OPTIONAL_RUN_ID = z.string().trim().min(1).optional()
const TASK_ID = z.string().trim().min(1).max(200)
const DECISION_ID = z.string().trim().min(1).max(200)

const START_GOAL = z.strictObject({
  action: z.literal('start'),
  runID: RUN_ID,
  /** 语义解析交给 `toReadGoalSpec`（它已实现「丢弃非法任务」等策略） */
  spec: z.unknown()
})

const TRANSITION_GOAL = z.strictObject({
  action: z.literal('transition'),
  runID: OPTIONAL_RUN_ID,
  status: z.enum(GOAL_STATUSES),
  reason: z.string().max(MAX_REASON_LENGTH).optional()
})

const TASK_GOAL = z.strictObject({
  action: z.literal('task'),
  runID: OPTIONAL_RUN_ID,
  taskID: TASK_ID,
  status: z.enum(GOAL_TASK_STATUSES)
})

const DECISION_GOAL = z.strictObject({
  action: z.literal('decision'),
  runID: OPTIONAL_RUN_ID,
  decisionID: DECISION_ID
})

const CLEAR_GOAL = z.strictObject({
  action: z.literal('clear')
})

const GOAL_BODY = z.discriminatedUnion('action', [
  START_GOAL,
  TRANSITION_GOAL,
  TASK_GOAL,
  DECISION_GOAL,
  CLEAR_GOAL
])

type GoalBody = z.infer<typeof GOAL_BODY>

export { GOAL_BODY }
export type { GoalBody }
