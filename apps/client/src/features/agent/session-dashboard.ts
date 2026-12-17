/**
 * 右栏「详情」的纯数据：命令、摘要、计划进度、git 探测、用量文案。
 * 组件只负责把这些字段画出来。
 */
import { formatGooseUsage, type GooseUsage } from '@/features/agent/backends/local/goose-usage'

interface DashboardPart {
  type: string
  text?: string
}

interface DashboardMessage {
  role: string
  createdAt?: Date | string | number | null
  content: readonly DashboardPart[]
}

interface PlanProgress {
  done: number
  total: number
}

interface GitProbe {
  isRepo: boolean
  branch: string | null
}

interface SessionDashboard<TCommand> {
  summary: string
  updatedLabel: string | null
  toolCount: number
  runningCommand: TCommand | null
  usageLabel: string | null
  /** `已完成/总数`；没有计划条目时为 null */
  planSummary: string | null
  probe: GitProbe | null
  gitLabel: string | null
}

function findMessageSummary(messages: readonly DashboardMessage[]): string {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message.role !== 'user') continue
    const text = message.content
      .filter(function (part) {
        return part.type === 'text'
      })
      .map(function (part) {
        return part.type === 'text' ? (part.text ?? '') : ''
      })
      .join('')
      .trim()
    if (text) return text.length > 120 ? `${text.slice(0, 120)}…` : text
  }
  return '进行中'
}

function findUpdatedLabel(messages: readonly DashboardMessage[]): string | null {
  const last = messages[messages.length - 1]
  const createdAt = last?.createdAt
  if (!createdAt) return null
  const date = createdAt instanceof Date ? createdAt : new Date(createdAt)
  if (Number.isNaN(date.getTime())) return null
  return date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
}

function countToolCalls(messages: readonly DashboardMessage[]): number {
  let count = 0
  for (const message of messages) {
    for (const part of message.content) {
      if (part.type === 'tool-call') count += 1
    }
  }
  return count
}

function findRunningCommand<TCommand extends { status: string }>(
  commands: readonly TCommand[]
): TCommand | null {
  return (
    commands.find(function (command) {
      return command.status === 'running'
    }) ?? null
  )
}

function findPlanSummary(plan: PlanProgress | null): string | null {
  if (!plan || plan.total <= 0) return null
  return `${plan.done}/${plan.total}`
}

function findGitLabel(probe: GitProbe | null): string | null {
  if (!probe) return null
  if (!probe.isRepo) return '不是 git 仓库'
  return probe.branch ? probe.branch : 'git 仓库'
}

function buildSessionDashboard<TCommand extends { status: string }>(input: {
  messages: readonly DashboardMessage[]
  commands: readonly TCommand[]
  usage: GooseUsage | null
  plan: PlanProgress | null
  probe: GitProbe | null
}): SessionDashboard<TCommand> {
  return {
    summary: findMessageSummary(input.messages),
    updatedLabel: findUpdatedLabel(input.messages),
    toolCount: countToolCalls(input.messages),
    runningCommand: findRunningCommand(input.commands),
    usageLabel: formatGooseUsage(input.usage),
    planSummary: findPlanSummary(input.plan),
    probe: input.probe,
    gitLabel: findGitLabel(input.probe)
  }
}

export { buildSessionDashboard, findGitLabel, findPlanSummary, findRunningCommand }
export type { DashboardMessage, GitProbe, PlanProgress, SessionDashboard }
