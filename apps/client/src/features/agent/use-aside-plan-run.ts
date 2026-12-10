/**
 * 右栏「开始执行计划」：切模式、发隐藏轮、推进目标。
 * 编排留在 feature hook，侧栏只负责把按钮接到返回的函数上。
 */
import { useAui, useAuiState } from '@assistant-ui/react'
import { toast } from 'sonner'

import { DEFAULT_BUDGET, finishGoalRun, startGoalRun, stopGoalRun } from '@/features/agent/goal-run'
import { findPanelDraft } from '@/features/agent/plan-draft'
import { isPlanStale, readPlan } from '@/features/agent/plan-store'
import { advancePlanExecution, beginPlanExecution } from '@/features/agent/plan-execute-session'
import { buildPlanExecutePrompt, buildStepPrompt } from '@/features/agent/plan-execute'
import { startHiddenTurn } from '@/features/agent/hidden-turn'
import { findActiveScenario } from '@/features/agent/model/active-scenario'
import { useActiveWorkspace } from '@/features/agent/workspace/active'
import { commitThreadMode } from '@/features/agent/mode'

function useAsidePlanRun() {
  const aui = useAui()
  const threadID = useAuiState(function (state) {
    return state.threads.mainThreadId
  })
  const { workspaceID } = useActiveWorkspace()

  /**
   * 计划确认执行：先切到对应模式再发消息。
   *
   * - `agent`：普通执行，按阶段顺序推进；
   * - `goal`：目标推进——记下预算后由 `GoalAutoAdvance` 在每轮结束时自动续跑。
   *
   * 发的是**计划正文全文**。早期版本只把 `findPanelDraft().steps` 拼成清单发出去，
   * 而清单是从正文抽出来的摘要（一条只剩一行），模型据此只做了象征性实现，
   * 文件级细节与验证步骤全被丢掉 —— 这是「计划执行不完整」的根因。
   *
   * 状态机在 `plan-execute-session`（单飞 + 先发出去才置 running + 记基线尾部）：
   * 重入保护不再靠组件里的 ref —— 组件卸载 / 多处入口都会让 ref 失效（F-017）。
   */
  async function startImplement(target: 'agent' | 'goal', budget?: number) {
    try {
      await runImplement(target, budget)
    } catch (error) {
      // 准备阶段（切模式 / 落盘）或发送阶段抛错时别留一个 unhandled rejection：
      // 状态机已经回滚，这里只负责把原因说给用户
      console.error('[agent/aside] 开始执行计划失败:', error)
      toast.error(error instanceof Error ? error.message : '开始执行失败，请重试')
    }
  }

  /** 真正的执行体（单飞与状态推进在 `beginPlanExecution` 里） */
  async function runImplement(target: 'agent' | 'goal', budget?: number) {
    // 新会话还没有落库 id：连「这一轮聊了什么」都没有，不能执行
    if (!threadID) {
      toast.error('先完成一轮对话再执行计划')
      return
    }
    // 点击时再读：不把整份 messages 常驻在本组件订阅链上。
    // 与右栏「计划」页签用同一个识别口径（按该轮的模式快照判，不看当前档位），
    // 否则会出现「页签里明明有计划，点开始执行却提示没有计划」。
    const draft = findPanelDraft(aui.thread.getState().messages)
    // 有档案就以档案为准（计划可能来自文件、也可能已经被改过），否则退回当轮草稿
    const record = readPlan(threadID)
    const body = record?.body ?? draft?.body ?? ''
    const overview = record?.overview ?? draft?.overview ?? ''
    const steps = record?.steps ?? draft?.steps ?? []
    if (!body.trim() && steps.length === 0) {
      toast.error('还没有可执行的计划：先在计划模式产出一份，或从文件载入')
      return
    }
    // 已归档且没有更新版本可执行：拒绝跑旧版（只读态，保存 / 复制 / 载入仍可用）
    if (record && record.status === 'superseded' && !isPlanStale(record)) {
      toast.error('这份计划已归档：先按新计划执行，或把正文另存为一份新计划')
      return
    }
    // stale 时照跑，但跑的是 record 里**当前**这一版：把版本差说清楚，便于事后核对
    if (record && isPlanStale(record)) {
      const previous =
        record.executedRevision === null ? '旧版' : `r${record.executedRevision}`
      toast.info(`计划已更新到 r${record.revision}（上次执行基于 ${previous}），本次按新版执行`)
    }

    const prompt = buildPlanExecutePrompt({
      body,
      target,
      budget,
      overview,
      filePath: record?.filePath ?? null,
      revision: record?.revision
    })

    /**
     * 实施步骤：≥2 步时改为「一步一轮」（计划模式与目标模式都一样）。
     *
     * 旧模型把整份计划当一条 user 消息发出去，预算只数「消息轮」，与做了多少工作无关；
     * 按步派发之后一轮 = 一个内聚工作单元，进度可核对、失败可续。
     */
    const planSteps = (record?.steps ?? draft?.steps ?? [])
      .map(function (step) {
        return step.trim()
      })
      .filter(function (step) {
        return step.length > 0
      })
      .slice(0, 12)
    const useSteps = planSteps.length > 1

    /** 发第 index 步（`useSteps` 为假时就是整份计划）；发完把 UI 接到后台轮上流式看 */
    async function sendStep(index: number): Promise<boolean> {
      const step = planSteps[index] ?? ''
      if (useSteps && !step) return false
      const text = useSteps
        ? buildStepPrompt({
            body,
            step,
            index,
            total: planSteps.length,
            // 计划全文只在第一步带：同一会话上下文连续，重复贴既烧 token 又容易被当成「已做完」
            includeBody: index === 0,
            objective: overview,
            revision: record?.revision,
            filePath: record?.filePath ?? null
          })
        : prompt
      const started = await startHiddenTurn({
        threadID,
        text,
        agentMode: target,
        workspaceID,
        scenario: findActiveScenario(),
        ...(useSteps
          ? {
              onTerminal: function (kind: 'finish' | 'aborted' | 'error') {
                // 下一步由队列派发（单飞 / 基线 / 幂等都在状态机里）
                void advancePlanExecution(threadID, index, kind)
              }
            }
          : {})
      })
      if (!started) return false
      // `history.load()` 看到后台轮在跑 → `unstable_resume` → 界面上开始流式输出
      try {
        await aui.threads.reloadMainThread()
      } catch (error) {
        console.warn('[agent/aside] 接入隐藏执行轮失败（不影响执行）:', error)
      }
      return true
    }

    // 基线尾部：开始之前最后一条助手消息。观察器只认**之后**出现的，否则会把计划正文
    // 当成「这一轮已经跑完」，一点执行就立刻 done（F-017）。
    const baselineTailID =
      aui.thread.getState().messages.findLast?.(function (message) {
        return message.role === 'assistant'
      })?.id ?? null

    const rounds = budget ?? DEFAULT_BUDGET
    const outcome = await beginPlanExecution({
      threadID,
      target,
      baselineTailID,
      ...(useSteps ? { steps: planSteps, sendStep } : {}),
      /** 队列收口时把 Goal 终态 / 审批档一起收好（只有目标模式建了记录） */
      onSettled: function (settled) {
        if (target !== 'goal') return
        finishGoalRun(threadID, settled === 'done' ? 'done' : 'paused')
      },
      prepare: async function () {
        // 先落模式并等 goose 同步完：只改偏好的话，这一轮仍按计划档的只读发出去
        await commitThreadMode(threadID, target)
        if (target === 'goal') {
          const switched = startGoalRun(
            threadID,
            { summary: overview || steps.join('；') || '按计划推进', detail: body || overview },
            // 预算 = 步骤数（一步一轮）；没有步骤时退回用户选的轮次
            useSteps ? planSteps.length : rounds,
            prompt
          )
          // 无人值守的前提：审批不能挡路。全部目标结束后会自动恢复原档位
          if (switched) {
            toast.info('已把审批切到「自动审批」—— 目标推进中途不停；全部结束后恢复原档位')
          }
        } else {
          // `null` / 空串在 stopGoalRun 里是 no-op（以前这里直接 TypeError）
          stopGoalRun(threadID)
        }
      },
      rollback: function () {
        // 发送没成功：刚建的目标记录必须收掉，否则会留下「目标 running 但没有一轮在跑」
        if (target === 'goal') stopGoalRun(threadID)
      },
      send: function () {
        // 隐藏执行轮：历史里只落一条标记为 hidden 的 prompt，界面上不出现 user 气泡
        return sendStep(0)
      }
    })

    if (outcome.ok) return
    if (outcome.reason === 'busy') {
      toast.info('这份计划已经在执行中，不用重复点')
      return
    }
    // 不再 `composer.setText('')`：执行走隐藏轮，没有往输入框里写过东西 ——
    // 清空会把用户自己正在写的草稿一起抹掉。
    toast.error('执行没能开跑（会话未就绪），请稍后重试')
  }

  return { startImplement }
}

export { useAsidePlanRun }
