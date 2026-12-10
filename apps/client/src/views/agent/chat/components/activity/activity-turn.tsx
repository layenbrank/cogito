/**
 * 整轮过程外壳（覆盖 `ThreadComponents.ProcessGroup`）。
 *
 * 行为完全复用 design 的 `DefaultProcessGroup`（跑时展开 / 结算收起 / 用户点过以用户为准、
 * 逐块折叠、滚动钉住），只在**结算后收起**的那一行多给一句构成：
 * `探索 8 · 编辑 3 (+120 −30) · 运行 4 · 1 失败`。
 *
 * 为什么只在「结算 + 收起」时写：跑的时候那一行要显示**当前这一步**（`summary.detail`
 * 由库算好，是用户此刻最需要的信息）；结算并收起后，用户要的是「这一轮回到底做了什么」。
 */
import { useAuiState } from '@assistant-ui/react'
import { DefaultProcessGroup } from '@cogito/design/assistant/thread.aui'
import { useMemo, type ComponentProps } from 'react'

import {
  toToolActivity,
  toTurnDetail,
  type ToolActivityMeta
} from '@/views/agent/chat/components/activity/model'

type ProcessGroupProps = ComponentProps<typeof DefaultProcessGroup>

function AgentActivityTurn(props: ProcessGroupProps) {
  const parts = useAuiState(function (state) {
    return state.message.parts
  })
  const metas = useMemo(
    function () {
      const rows: ToolActivityMeta[] = []
      for (const index of props.group.indices) {
        const part = parts[index]
        if (part?.type !== 'tool-call') continue
        rows.push(
          toToolActivity({
            toolName: part.toolName,
            args: part.args,
            result: part.result,
            isError: part.isError
          })
        )
      }
      return rows
    },
    [parts, props.group.indices]
  )
  const detail = useMemo(
    function () {
      return toTurnDetail(metas)
    },
    [metas]
  )

  const summary = useMemo(
    function () {
      // 跑的时候保留库给的「当前这一步」；没有构成可写时也不动
      if (props.running || !detail) return props.summary
      return {
        detail: [props.summary?.detail, detail].filter(Boolean).join(' · '),
        lines: props.summary?.lines ?? [],
        hidden: props.summary?.hidden ?? 0
      }
    },
    [detail, props.running, props.summary]
  )

  return (
    <DefaultProcessGroup
      {...props}
      summary={summary}
    />
  )
}

export { AgentActivityTurn }
