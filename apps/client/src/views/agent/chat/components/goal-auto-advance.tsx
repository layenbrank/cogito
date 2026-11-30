/**
 * 目标自动续跑：一轮结束且模型报告 `GOAL_CONTINUE` 时，自动发下一轮，
 * 直到 `GOAL_DONE`、预算用尽、用户中止，或用户插话 / 正在输入。
 *
 * 挂载点放在聊天布局里（而不是右栏），切到别的页签也照常推进。
 *
 * 「本轮归属」是这里最容易出错的地方：以前只要 `goal` 存在就当成目标轮，
 * 用户中途问一句话也会被当成「本轮未达成」直接把目标停掉。现在必须满足
 * ①这一轮的 user 消息就是我们发的那条续跑指令（或首轮）；②最后一条不是用户插话；
 * ③composer 为空（用户没正在打字）。任一不满足就 `paused`，不自动续跑。
 */
import { useAui, useAuiState } from '@assistant-ui/react'
import { useEffect, useRef } from 'react'
import { toast } from 'sonner'

import {
  advanceGoal,
  findGoalSignal,
  findLastAssistant,
  findLastUserText,
  finishGoalRun,
  isAbortedRun,
  isUserInterjection,
  parseGoalProgress,
  readAssistantText,
  readGoalPrompt,
  readMessageText,
  setGoalProgress,
  useGoalRun
} from '@/features/agent/goal-run'
import { isPlanStale, readPlan } from '@/features/agent/plan-store'
import { startHiddenTurn } from '@/features/agent/hidden-turn'
import { isPlanExecutionActive } from '@/features/agent/plan-execute-session'
import { findActiveScenario } from '@/features/agent/model/active-scenario'
import { useActiveWorkspace } from '@/features/agent/workspace/active'

import { useSessionThreadID } from './use-session-thread-id'

/**
 * 只订阅「最后一条助手消息」的收尾指纹，避免整份 messages 每 token 抬升本组件。
 * 指纹在 running 时为空（等回合结束再处理）。
 */
function findGoalTailDigest(messages: Parameters<typeof findLastAssistant>[0], isRunning: boolean) {
  if (isRunning) return ''
  const last = findLastAssistant(messages)
  if (!last) return ''
  // 指纹只认消息 id：正文不再参与（以前全文进指纹，每 token 都让选择器重算）
  return `${last.id}\0${isAbortedRun(last) ? '1' : '0'}`
}

function normalizePrompt(text: string | null): string {
  return (text ?? '').replace(/\s+/g, ' ').trim()
}

/**
 * 本轮起点：最后一条「我们发出去的那条提示」在消息里的下标；找不到返回 -1。
 *
 * 这是「这一轮是不是目标轮」的**唯一凭据**。`startGoalRun` / `resumeGoalRun` 都在
 * `send()` **之前**就把记录置成 running，那一刻消息里还没有这条 user 消息 —— 找不到
 * 就说明本轮还没真正开始，不能拿上一轮的 assistant 当收尾。
 */
function findTurnStartIndex(
  messages: Parameters<typeof findLastAssistant>[0],
  expected: string
): number {
  if (!expected) return -1
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message.role !== 'user') continue
    if (normalizePrompt(readMessageText(message)) === expected) return index
  }
  return -1
}

function GoalAutoAdvance() {
  const aui = useAui()
  // 目标档案按库内 id 存（`startGoalRun` 在 port 层用的就是 remoteId）
  const threadID = useSessionThreadID()
  const { workspaceID } = useActiveWorkspace()
  const goal = useGoalRun(threadID)
  const tailDigest = useAuiState(function (state) {
    return findGoalTailDigest(state.thread.messages, state.thread.isRunning)
  })
  /** 已处理过的收尾指纹：digest 变化才推进 */
  const handled = useRef<string | null>(null)

  useEffect(
    function () {
      if (!goal || !threadID) return
      // 计划执行（按步队列）自己推进轮次：这里不能再插一手（会双发 / 乱写终态）
      if (isPlanExecutionActive(threadID)) return
      if (!tailDigest || handled.current === tailDigest) return
      handled.current = tailDigest

      const messages = aui.thread.getState().messages
      const expected = normalizePrompt(readGoalPrompt(threadID))
      /** 我们发的那条提示在消息里的位置；`-1` = 本轮还没真正开始 */
      const turnStart = findTurnStartIndex(messages, expected)
      if (expected && turnStart < 0) return

      const lastMessage = messages[messages.length - 1]
      if (!lastMessage) return

      // 最后一条是 user：要么用户插话，要么排队消息刚落库 —— 两种都不能继续自动推进
      if (lastMessage.role === 'user') {
        if (isUserInterjection(messages)) {
          toast.info('检测到你发了新消息，目标推进已暂停')
          advanceGoal(threadID, 'interjection')
        }
        return
      }

      const last = findLastAssistant(messages)
      if (!last || last.id !== lastMessage.id) return
      if (turnStart >= 0 && messages.length - 1 <= turnStart) return

      if (isAbortedRun(last)) {
        // 用户「停止」与「异常中断」不能再混为一谈：前者是预期暂停，后者要说出来
        const reason = last.status?.type === 'incomplete' ? last.status.reason : undefined
        if (reason !== 'cancelled') {
          toast.error('上一轮异常中断，目标推进已暂停；可点「继续」重试')
        }
        advanceGoal(threadID, 'aborted')
        return
      }

      const text = readAssistantText(last)
      if (!text) return

      setGoalProgress(threadID, parseGoalProgress(text))

      const signal = findGoalSignal(text)
      if (signal === 'done') {
        if (advanceGoal(threadID, 'done').kind === 'done') toast.success('目标已完成')
        return
      }
      if (!signal && goal.used > 0) {
        // 模型漏写收尾标记是常态（被 markdown 包住、被截断、只写一段总结）。
        // 直接判停等于让长任务随机夭折，所以按「还需要继续」再跑一轮，由预算兜底：
        // 预算用尽会走下面的 exhausted 分支并提示用户。
        toast.info('本轮未输出 GOAL_CONTINUE / GOAL_DONE，按「继续」再跑一轮')
      }

      /**
       * 本轮归属：用户插话后 user 消息就不再是我们发的 prompt —— 命中即停，
       * 而不是当成「未达成」。首轮没有历史可比时以 `used` 为界。
       */
      const lastUser = normalizePrompt(findLastUserText(messages))
      if (goal.used > 0 && expected && lastUser !== expected) {
        toast.info('检测到你插话了，目标推进已暂停')
        advanceGoal(threadID, 'interjection')
        return
      }

      // composer 里的文字只算「用户在输入」—— 我们自己刚写进去的续跑提示不算
      const composerText = normalizePrompt(aui.composer.getState().text)
      if (composerText && composerText !== expected) {
        toast.info('检测到你在输入，已暂停目标自动推进')
        advanceGoal(threadID, 'typing')
        return
      }

      /**
       * 计划改过就先停车：`revision > executedRevision` 说明这一轮跑的是旧版，
       * 继续自动续跑只会拿旧计划反复烧 token（用户看到的「计划重复执行」）。
       */
      if (isPlanStale(readPlan(threadID))) {
        toast.info('计划已更新，目标推进已暂停：确认后请按新计划重新开始（不会拿旧版继续跑）')
        advanceGoal(threadID, 'plan-stale')
        return
      }

      // 唯一入口：拿到活租约才真的推进；重复 / 迟到的结束回调一律 ignored（单飞）
      const outcome = advanceGoal(threadID, 'continue')
      if (outcome.kind === 'exhausted') {
        toast.warning(
          `已达目标推进上限（${goal.budget} 轮），请检查结果；需要继续可再次点「继续推进」`
        )
        return
      }
      if (outcome.kind !== 'dispatch') return
      // 续跑 prompt 已由 advanceGoal 记进档案（下一轮据此判断「还是不是目标轮」）
      // 隐藏轮：不再往输入框塞一大段「继续推进目标（第 n 轮）」，界面上只看得到助手在干活
      void (async function () {
        const started = await startHiddenTurn({
          threadID,
          text: outcome.prompt,
          agentMode: 'goal',
          workspaceID,
          scenario: findActiveScenario()
        })
        if (!started) {
          finishGoalRun(threadID, 'paused')
          toast.error('目标推进没能开跑（会话未就绪），已暂停；可点「继续推进」重试')
          return
        }
        try {
          await aui.threads.reloadMainThread()
        } catch (error) {
          console.warn('[agent/goal] 接入隐藏续跑轮失败（不影响执行）:', error)
        }
      })()
    },
    [aui, goal, threadID, tailDigest, workspaceID]
  )

  return null
}

export { GoalAutoAdvance }
