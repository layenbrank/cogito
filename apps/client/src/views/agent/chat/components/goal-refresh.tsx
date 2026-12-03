/**
 * 目标轮的「显示跟进」：agentd 跑完一轮后，把当前会话的消息重新读一遍。
 *
 * 为什么需要组件而不是纯 TS：刷新走 assistant-ui 的 `reloadMainThread()`，
 * 那是 React 上下文里的东西；泵只能发信号（见 `goal/refresh.ts`）。
 *
 * 只看**当前会话**的刷新请求：别的会话的目标轮在后台跑，切过去时
 * `thread-history.load()` 自己会补齐，不需要在这里刷。
 */
import { useAui } from '@assistant-ui/react'
import { useEffect } from 'react'

import { subscribeGoalRefresh } from '@/features/agent/goal/refresh'

import { useSessionThreadID } from './use-session-thread-id'

function GoalRefresh() {
  const aui = useAui()
  const threadID = useSessionThreadID()

  useEffect(
    function () {
      if (!threadID) return
      return subscribeGoalRefresh(function (changed) {
        if (changed !== threadID) return
        void Promise.resolve(aui.threads.reloadMainThread()).catch(function (error: unknown) {
          console.warn('[agent/goal] 刷新目标轮次失败（不影响执行）:', error)
        })
      })
    },
    [aui, threadID]
  )

  return null
}

export { GoalRefresh }
