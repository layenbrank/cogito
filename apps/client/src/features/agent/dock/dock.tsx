/**
 * 磁贴内对话坞：右侧可折叠面板，全程不跳页。
 *
 * 设计取舍（与聊天页一致、与弹窗相反）：
 * - **一次点击就开跑**：动作按钮直接发一句话（带当前文档/选区），不需要用户先填提示词；
 * - **先建议后应用**：结果留在对话里，落到文档/草稿由消息上的按钮完成；
 * - **折叠不卸载**：会话与消息都留在 local runtime 里，收起只是变窄。
 */
import { useAuiState } from '@assistant-ui/react'
import { Icon } from '@iconify/react/offline'
import { Button } from '@cogito/design/components/button'
import { Thread } from '@cogito/design/assistant/thread.aui'
import { clsx } from 'clsx'
import { useState } from 'react'

import { ActivityGroup } from '@/features/agent/present/activity-group'
import { ActivityStep } from '@/features/agent/present/activity-step'
import { AgentActivityTurn } from '@/features/agent/present/activity-turn'
import { AgentRunSummary } from '@/features/agent/present/agent-run-summary'
import { AgentProcessGroup } from '@/features/agent/present/process-group'

import { toFullChat } from './handoff'
import { DockRuntime } from './runtime'
import { useDockStore } from './store'
import type { DockAction, DockScope } from './types'

/** 把最后一条助手回复写回宿主（知识库 = 插入/替换选区）。没有落点的域不渲染 */
function DockWrite({ scope }: { scope: DockScope }) {
  const lastAssistant = useAuiState(function (state) {
    const messages = state.thread.messages
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index]
      if (message.role !== 'assistant') continue
      const text = message.content
        .map(function (part) {
          return part.type === 'text' ? part.text : ''
        })
        .join('')
        .trim()
      if (text) return text
    }
    return ''
  })
  const isRunning = useAuiState(function (state) {
    return state.thread.isRunning
  })

  if (!scope.toWrite) return null

  return (
    <Button
      type="button"
      size="sm"
      variant="secondary"
      disabled={!lastAssistant || isRunning}
      title="把上一条回复写进编辑器（一次操作，可撤销）"
      onClick={function () {
        scope.toWrite?.(lastAssistant)
      }}>
      <Icon
        icon="lucide:corner-down-left"
        className="size-3.5"
      />
      应用到文档
    </Button>
  )
}

/** 把这一轮最新的用户消息带到完整会话（dock → 聊天页的唯一交接口） */
function DockEscalate(props: { scenario: 'knowledge' | 'general' }) {
  const lastUser = useAuiState(function (state) {
    const messages = state.thread.messages
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index]
      if (message.role !== 'user') continue
      const text = message.content
        .map(function (part) {
          return part.type === 'text' ? part.text : ''
        })
        .join('')
        .trim()
      if (text) return text
    }
    return ''
  })
  const [isBusy, toSetBusy] = useState(false)

  return (
    <Button
      type="button"
      size="sm"
      variant="ghost"
      disabled={!lastUser || isBusy}
      onClick={function () {
        toSetBusy(true)
        toFullChat(lastUser, props.scenario)
      }}>
      <Icon
        icon="lucide:external-link"
        className="size-3.5"
      />
      完整会话
    </Button>
  )
}
function DockWelcome({ scope }: { scope: DockScope }) {
  return (
    <div
      className="text-muted-foreground flex flex-col items-center gap-1.5 py-6 text-center"
      title={scope.hint}>
      <Icon
        icon="lucide:sparkles"
        className="size-5"
      />
      <p className="text-muted-foreground/80 max-w-56 truncate px-3 text-xs">{scope.title}</p>
    </div>
  )
}

function DockActionBar({ scope }: { scope: DockScope }) {
  const toOpen = useDockStore(function (state) {
    return state.toOpen
  })

  return (
    <div className="flex flex-wrap gap-1.5 border-b border-border px-3 py-2">
      {scope.actions.map(function (action: DockAction) {
        // buildPrompt 是纯读取：返回 null 表示当前上下文用不了（没有选区等）
        const isAvailable = action.buildPrompt() !== null
        return (
          <Button
            key={action.id}
            type="button"
            size="sm"
            variant="outline"
            disabled={!isAvailable}
            className="h-7 gap-1 px-2 text-xs font-normal"
            onClick={function () {
              toOpen(action.id)
            }}>
            {action.icon ? (
              <Icon
                icon={action.icon}
                className="size-3.5"
              />
            ) : null}
            {action.label}
          </Button>
        )
      })}
    </div>
  )
}

function AgentDock(props: { className?: string; /** 嵌在右栏 tabs 内：占满父级，开合由父级管 */ embedded?: boolean }) {
  const scope = useDockStore(function (state) {
    return state.scope
  })
  const isOpen = useDockStore(function (state) {
    return state.isOpen
  })
  const resetKey = useDockStore(function (state) {
    return state.resetKey
  })
  const toClose = useDockStore(function (state) {
    return state.toClose
  })
  const toReset = useDockStore(function (state) {
    return state.toReset
  })

  if (!scope) return null

  const isEmbedded = props.embedded === true
  const showsChrome = isEmbedded || isOpen

  return (
    <aside
      aria-hidden={!showsChrome}
      className={clsx(
        'flex h-full min-h-0 flex-col border-border bg-background',
        isEmbedded
          ? 'w-full'
          : isOpen
            ? 'w-80 border-l'
            : 'pointer-events-none w-0 overflow-hidden opacity-0',
        props.className
      )}>
      <header className="flex items-center gap-1 border-b border-border px-2 py-1.5">
        <Icon
          icon="lucide:sparkles"
          className="ml-1 size-3.5 text-muted-foreground"
        />
        <span
          className="min-w-0 flex-1 truncate text-xs font-medium"
          title={scope.hint}>
          {scope.title}
        </span>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          title="新对话"
          onClick={toReset}>
          <Icon
            icon="lucide:rotate-ccw"
            className="size-3.5"
          />
        </Button>
        {isEmbedded ? null : (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            title="收起"
            onClick={toClose}>
            <Icon
              icon="lucide:panel-right-close"
              className="size-3.5"
            />
          </Button>
        )}
      </header>
      <div
        className="flex min-h-0 flex-1 flex-col"
        style={{ ['--thread-max-width' as string]: '100%' }}>
        <DockRuntime
          key={`${scope.key}:${resetKey}`}
          scope={scope}>
          <DockActionBar scope={scope} />
          <div className="min-h-0 flex-1">
            <Thread
              components={{
                Welcome: function DockWelcomeSlot() {
                  return <DockWelcome scope={scope} />
                },
                ToolFallback: ActivityStep,
                ToolGroup: ActivityGroup,
                ProcessGroup: AgentActivityTurn,
                // 思考与回合小结跟聊天页同一套：dock 里也会跑工具，
                // 只挂过程外壳的话，思考块会退回库默认样式、改动文件树则完全不出现。
                ReasoningGroup: AgentProcessGroup,
                RunSummary: AgentRunSummary
              }}
            />
          </div>
          <div className="flex items-center justify-between gap-1 border-t border-border px-2 py-1">
            <DockWrite scope={scope} />
            <DockEscalate scenario={scope.key === 'knowledge' ? 'knowledge' : 'general'} />
          </div>
        </DockRuntime>
      </div>
    </aside>
  )
}

export { AgentDock }
