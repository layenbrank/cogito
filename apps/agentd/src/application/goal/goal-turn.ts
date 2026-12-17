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
 * ## 为什么档位是 `approve`
 *
 * 旧值 `smart_approve` 看着很合适（不问 = 不打扰），但它的判定权在**模型**手里：
 * goose 让模型判「这个调用要不要问」，模型判成不用问就直接执行 —— 目标轮因此能越权写盘。
 * `auto` 更不行（全部直接放行）。
 *
 * 改成 `approve` 后每个工具都先发审批，由前端的 `decideApproval` 按用户档位决定：
 * - `auto` 档 + 目标进行中 → 直接放行（无人值守的本意）；
 * - `ask` 档 → 弹卡；没人应答则票据超时 → 拒绝 → 目标落 `blocked`。
 * 这正是「无人值守 ≠ 无授权」：要真的不打扰，就把档位切到自动审批。
 */

import { randomUUID } from 'node:crypto'

import { BoundedMap } from '@/domain/bounded'
import type { GoalTurnInput, GoalTurnResult } from '@/goal/runner'
import type { RunLease, RunRegistry } from '@/application/runs/run-registry'
import type { RunOutcome } from '@/application/runs/run-service'

/** 只缓存最近正文供目标循环解析计划；完整正文在事件日志里，不写 checkpoint。 */
const MAX_TRACKED_REPLIES = 512

/** 目标循环里的 goose 档位：让 goose 每个工具都问，由前端确定性判定 */
const GOAL_TURN_MODE = 'approve'

/** 目标轮次的写者身份（见文件头） */
const GOAL_TURN_CLIENT = 'goal-runner'

interface GoalTurnDeps {
  registry: RunRegistry
  execute(
    lease: RunLease,
    payload: unknown,
    onChunk?: (mode: string, value: unknown) => void
  ): Promise<RunOutcome>
  /** 生成 runID（测试可替换） */
  newRunID?(): string
}

class GoalTurn {
  private readonly deps: GoalTurnDeps
  private readonly lastReplies = new BoundedMap<string, string>(MAX_TRACKED_REPLIES)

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
    const lastReplies = this.lastReplies
    const result = await deps.execute(
      claimed.lease,
      {
        threadID: input.threadID,
        prompt: input.prompt,
        systemText: input.systemText,
        mode: GOAL_TURN_MODE
      },
      function (mode, value) {
        if (mode !== 'values') return
        if (typeof value !== 'object' || value === null) return
        const reply = (value as { reply?: unknown }).reply
        if (typeof reply === 'string') lastReplies.set(input.threadID, reply)
      }
    )
    return result.status === 'success'
      ? { status: 'success' }
      : { status: 'error', message: result.message ?? '目标轮次失败' }
  }

  /** 读最近一轮的正文（plan 阶段用） */
  async readLastReply(threadID: string): Promise<string> {
    return this.lastReplies.get(threadID) ?? ''
  }
}

export { GOAL_TURN_CLIENT, GOAL_TURN_MODE, GoalTurn }
export type { GoalTurnDeps }
