/**
 * 目标循环的「一轮」。
 *
 * ## 为什么它必须走和用户手发一轮**完全同一条路径**
 *
 * 目标模式不该有第二套执行链路：写者租约、事件流（`status` / `update`）、审批闸门、
 * 会话复用全部复用 `runService.execute`。历史上这里另起过一条链路，结果是
 * 「目标轮与用户轮并行写同一份 checkpoint」。
 *
 * ## 为什么用专用写者身份
 *
 * `GOAL_TURN_CLIENT` 让目标轮**顶不掉**用户的在飞轮次（不同 clientID → busy），
 * 也不会被当成「老客户端没带身份」而放行 —— 那正是并行写入的入口。
 *
 * 拿不到租约时返回的错误文案必须命中 `classifyRunFailure` 的**取消**分支：
 * 这是「等一下」，目标侧会落 `paused` 等用户轮结束后再拉起，而不是判成阻塞。
 *
 * ## 为什么档位是 `smart_approve`
 *
 * 不用 `auto`：无人值守时 `auto` 把所有写操作直接放行，一次误判就改了工作区；
 * 也不用 `approve`：目标模式每步都等审批等于没人推进。
 */

import { randomUUID } from 'node:crypto'

import type { GoalTurnInput, GoalTurnResult } from '../../goal/runner'
import type { RunLease, RunRegistry } from '../runs/run-registry'
import type { RunOutcome } from '../runs/run-service'

/** 目标循环里的 goose 档位 */
const GOAL_TURN_MODE = 'smart_approve'

/** 目标轮次的写者身份（见文件头） */
const GOAL_TURN_CLIENT = 'goal-runner'

interface GoalTurnDeps {
  registry: RunRegistry
  execute(lease: RunLease, payload: unknown): Promise<RunOutcome>
  /** 读图状态的 `values`（plan 阶段要从中解析任务清单） */
  readValues(threadID: string): Promise<Record<string, unknown>>
  /** 生成 runID（测试可替换） */
  newRunID?(): string
}

class GoalTurn {
  private readonly deps: GoalTurnDeps

  constructor(deps: GoalTurnDeps) {
    this.deps = deps
  }

  /** 跑一轮：拿租约 → 组 payload → 交给 `runService.execute` */
  async run(input: GoalTurnInput): Promise<GoalTurnResult> {
    const deps = this.deps
    const runID = deps.newRunID ? deps.newRunID() : randomUUID()
    const claimed = deps.registry.claim({
      threadID: input.threadID,
      runID,
      revision: deps.registry.nextRevision(input.threadID),
      controller: new AbortController(),
      clientID: GOAL_TURN_CLIENT
    })
    if (!claimed.ok) {
      // 文案必须命中 `classifyRunFailure` 的取消分支（见文件头）
      return { status: 'error', message: 'run aborted：目标轮次等待会话空闲' }
    }
    const result = await deps.execute(claimed.lease, {
      input: {
        threadID: input.threadID,
        prompt: input.prompt,
        systemText: input.systemText,
        mode: GOAL_TURN_MODE
      }
    })
    return result.status === 'success'
      ? { status: 'success' }
      : { status: 'error', message: result.message ?? '目标轮次失败' }
  }

  /** 读最近一轮的正文（plan 阶段用） */
  async readLastReply(threadID: string): Promise<string> {
    const values = await this.deps.readValues(threadID)
    const reply = values.reply
    return typeof reply === 'string' ? reply : ''
  }
}

export { GOAL_TURN_CLIENT, GOAL_TURN_MODE, GoalTurn }
export type { GoalTurnDeps }
