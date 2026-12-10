/**
 * 活动分区：覆盖 `ThreadComponents.ToolGroup`。
 *
 * 一轮里**连续的工具调用**会作为一个 group 交给宿主（>1 才分组）。这里把这段按语义
 * 再切成「探索 / 编辑 / 运行 / 检索 / 子任务」若干段，每段一个分区头（名称 / 步数 / 聚合统计），
 * 下面按原顺序排活动行。
 *
 * 为什么用 `children` 切片：库给的子节点已经按 `group.indices` 顺序渲染好了，语义切段只需要
 * 按「每段含有几个下标」把这段节点依次切开，不必自己重建 part（也不会绕过审批等行为）。
 */
import { useAuiState } from '@assistant-ui/react'
import { ActivitySection } from '@cogito/design/assistant/activity-section'
import type { ThreadGroupPart } from '@cogito/design/assistant/thread.aui'
import { Children, useMemo, type PropsWithChildren } from 'react'

import { splitToolSections } from '@/views/agent/chat/components/activity/model'

interface ActivityGroupProps {
  group: ThreadGroupPart
}

function ActivityGroup(props: PropsWithChildren<ActivityGroupProps>) {
  const parts = useAuiState(function (state) {
    return state.message.parts
  })
  const slices = useMemo(
    function () {
      return splitToolSections(parts, props.group.indices)
    },
    [parts, props.group.indices]
  )
  const nodes = Children.toArray(props.children)

  let cursor = 0
  return (
    <div className="my-0.5 flex min-w-0 flex-col gap-2">
      {slices.map(function (slice) {
        const items = nodes.slice(cursor, cursor + slice.indices.length)
        cursor += slice.indices.length
        return (
          <ActivitySection
            key={slice.key}
            icon={slice.icon}
            label={slice.label}
            meta={slice.meta}
            stats={slice.stats}>
            {items}
          </ActivitySection>
        )
      })}
    </div>
  )
}

export { ActivityGroup }
