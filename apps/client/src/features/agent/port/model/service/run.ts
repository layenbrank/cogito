/**
 * 一轮模型运行：把共享层的输入交给会话端口，再把 ACP 通知译成共享事件。
 * 路由、提示词、收尾副作用在旁边的 service 里。凭据不进渲染进程。
 */
import type { ChatRunInput, ChatStreamEvent, ChatTarget } from '@cogito/chat/ports'

import { consumeBackgroundTurn } from '@/features/agent/acp/background-turn'
import { ensureCogitoProvider, isCogitoSoftFailure } from '@/features/agent/acp/cogito-provider'
import { parseAcpStreamEvent, type AcpStreamContext } from '@/features/agent/acp/stream'
import {
  beginGoalTurn,
  readGoalRun,
  readNextGoalBudget,
  renewGoalTurn
} from '@/features/agent/goal-run'
import { isLocalKind, noteRunFailure, readRouteTier } from '@/features/agent/model/route'
import { notifyApproval } from '@/features/agent/notify'
import { GOAL_LEASE_RENEW_MS, RUN_USAGE } from '@/features/agent/port/model/constant'
import { assembleRunPrompt } from '@/features/agent/port/model/service/prompt'
import { findProviderByID } from '@/features/agent/port/model/service/route'
import {
  finishScenarioRun,
  handoffRunGoal,
  openRunGoal
} from '@/features/agent/port/model/service/side-effects'
import type { AgentRunHost, ModelPortOverrides } from '@/features/agent/port/model/schema'
import { runThreadPrompt } from '@/features/agent/port/session'
import { findSendBlocker, isGatewayTarget } from '@/features/quota/gate'
import { reportCaught } from '@/utils/exception-report'

function findHost(input: ChatRunInput): AgentRunHost {
  const host = input.host as Partial<AgentRunHost> | undefined
  const threadID = typeof host?.threadID === 'string' ? host.threadID : ''
  if (!threadID) {
    // 没有会话 id 的运行是**有害的成功**：历史写不回去、审批也无从定位到票据
    throw new Error('[agent/port] 会话身份未就绪，已拒绝发起运行')
  }
  return { threadID, workspaceID: typeof host?.workspaceID === 'string' ? host.workspaceID : null }
}

/**
 * 块归组：同一个 `messageId` 的增量归一段；没有 `messageId` 时全轮共用一段 —— ACP 只在
 * 换 `messageId` 时才表示「新的一段」，凭空断开会让一段话被拆成好几块。
 */
function makeBlockIDFinder(): AcpStreamContext['blockID'] {
  return function (messageId, kind) {
    return messageId ? `${kind}:${messageId}` : `${kind}:run`
  }
}

/** DEV 下的事件摘要（只影响控制台噪音，不进生产包） */
function describeStreamEvent(event: ChatStreamEvent): string {
  if (event.kind === 'text' || event.kind === 'reasoning') {
    return `${event.kind}(+${event.text.length})`
  }
  if (event.kind === 'tool-call') return `tool-call:${event.toolName}`
  if (event.kind === 'tool-result') return `tool-result:${event.toolCallId}`
  return event.kind
}

/** 判别联合穷尽性检查：ACP 新增 item 类型时这里编译报错，而不是静默丢弃 */
function assertNeverRunItem(item: never): never {
  throw new Error(`[agent/port] 未处理的 RunItem 类型: ${JSON.stringify(item)}`)
}

async function* runModelTurn(
  input: ChatRunInput & ChatTarget,
  signal: AbortSignal,
  overrides: ModelPortOverrides = {}
): AsyncGenerator<ChatStreamEvent, void, unknown> {
  // 首帧之前**不抛错**：抛出去时适配器只拿到一个失败的 Promise，界面会永远转圈（F-011）。
  // 已知原因的早退一律先给一条可见的错误事件。
  let host: AgentRunHost
  try {
    host = findHost(input)
  } catch (error) {
    reportCaught('agent.port.run.host', error, 'warning')
    yield {
      kind: 'error',
      message: error instanceof Error ? error.message : String(error),
      usage: RUN_USAGE
    }
    return
  }
  const provider = findProviderByID(input.providerID)
  if (!provider) {
    yield {
      kind: 'error',
      message: '选中的 provider 已不存在，请在设置里重新选择',
      usage: RUN_USAGE
    }
    return
  }
  if (!provider.enabled) {
    yield {
      kind: 'error',
      message: '选中的 provider 已被停用，请在设置里启用',
      usage: RUN_USAGE
    }
    return
  }

  const assembled = await assembleRunPrompt(input, host, overrides)
  if ('error' in assembled) {
    yield { kind: 'error', message: assembled.error, usage: RUN_USAGE }
    return
  }
  const { text, systemText, runMode, scenario, isPlanModeRun } = assembled

  // 平台网关发送前查一次配额（BYOK 直接放行）；拦到就当成一次「失败」发给 UI，
  // 用户点下发送就能看到原因，不用等半截运行失败。判定失败一律放行 —— 守门的是服务端。
  const isGateway = isGatewayTarget(provider.kind)
  const blocker = await findSendBlocker({
    isGateway,
    modelID: input.model
  })
  if (blocker) {
    yield { kind: 'error', message: blocker, usage: RUN_USAGE }
    return
  }

  // 平台网关走 goose 的自定义 provider：发送前幂等注册；失败则中止并进事件流（不 Uncaught）
  if (isGateway) {
    try {
      await ensureCogitoProvider()
    } catch (error) {
      if (!isCogitoSoftFailure(error)) {
        reportCaught('agent.port.ensureCogitoProvider', error, 'warning')
      }
      // Tauri invoke 常 reject string，不能只认 Error
      const message =
        error instanceof Error
          ? error.message
          : typeof error === 'string' && error.trim()
            ? error
            : '组织模型未就绪，请稍后重试或改用个人模型'
      yield { kind: 'error', message, usage: RUN_USAGE }
      return
    }
  }

  const context: AcpStreamContext = { blockID: makeBlockIDFinder() }
  // 目标推进要在后台起后续轮次：把本轮用的 provider / 模型 / 工作区 / 场景记下来。
  // 场景必须一起记 —— 后台线程不在前台，读全局 `findActiveScenario()` 会拿到别的场景。
  let capturedText = ''
  /**
   * 目标模式：这一轮由前台跑（用户消息就是 objective），跑完再把后续交给 agentd。
   * 一开目标就交给 agentd，它的规划轮会和这一轮抢同一个 goose 会话（撞 -32602，
   * 而且 `isStaleSession` 会把会话重开成另一条，checkpoint 上的 sessionId 就接不上了）。
   */
  let goalHandoff: { objective: string; budget: number } | null = null
  // 首轮是否正常收尾（取消 / 出错都不交接：用户刚停下的目标不能被拉起来）
  let settledNormally = false
  // 目标模式发送即建 GoalRun（侧栏「目标推进」可带自定义 budget 覆盖）
  if (runMode === 'goal' && !readGoalRun(host.threadID)) {
    const goalBudget = readNextGoalBudget()
    openRunGoal(host.threadID, text, goalBudget)
    goalHandoff = { objective: text, budget: goalBudget }
  }
  // 每轮都拿一次租约：它是「这一轮归谁推进」的唯一凭据（收尾单飞 + 崩溃自愈都据它判断）
  const goalLease =
    runMode === 'goal' && readGoalRun(host.threadID) ? beginGoalTurn(host.threadID) : null
  // 租约 TTL 只有 10 分钟，而长任务经常跑更久：不续租的话任何一次 `hydrate()` 都会把
  // 记录打成 `interrupted`（推进链断在半路）。
  let leaseTimer: number | null = null
  if (goalLease) {
    leaseTimer = window.setInterval(function () {
      if (renewGoalTurn(host.threadID, goalLease)) return
      if (leaseTimer !== null) window.clearInterval(leaseTimer)
      leaseTimer = null
    }, GOAL_LEASE_RENEW_MS)
  }

  try {
    // 后台回合：UI detach 不取消 goose；只有用户「停止」才走 cancel signal
    yield* consumeBackgroundTurn(host.threadID, signal, async function* (cancelSignal) {
      try {
        for await (const item of runThreadPrompt(host.threadID, {
          text,
          systemText,
          // cwd 认**本会话**的工作区：后台会话不能跟着全局指针漂
          workspaceID: host.workspaceID,
          // goose 的会话配置项认 providerId（行里的 `kind`），不是本地行 id
          providerID: provider.kind,
          modelID: input.model,
          // 提示词、goose 会话档、审批策略必须认**同一个**模式（本轮快照）
          agentMode: runMode,
          signal: cancelSignal
        })) {
          switch (item.kind) {
            case 'update': {
              const event = parseAcpStreamEvent(item.update, context)
              if (event) {
                if (event.kind === 'text') capturedText += event.text
                if (import.meta.env.DEV) {
                  console.debug('[agent/stream]', describeStreamEvent(event))
                }
                yield event
              }
              break
            }
            case 'replay': {
              // 补历史：正文是这条消息的完整文本 → 覆盖语义；且不计入 `capturedText`
              // （它不是本轮新产出的内容，拼进场景收尾会把整段历史当成结论）
              const event = parseAcpStreamEvent(item.update, { ...context, replace: true })
              if (event) yield event
              break
            }
            case 'approval':
            case 'elicitation':
              // 停下来等人：事件交给 UI，回执走 `respondToApproval` / `respondToElicitation`
              void notifyApproval(host.threadID)
              if (isPlanModeRun) {
                yield {
                  kind: 'text',
                  blockID: 'plan-mode-hint',
                  // 只读工具现在由工具目录声明自动放行；会走到卡片的是命令/未知工具，
                  // 别再让模型以为「计划模式什么都做不了」而放弃取证。
                  text: '\n\n（计划模式不落盘：这条命令/工具需要你确认才会执行；写计划本身不需要它的话可以直接跳过。）\n'
                }
              }
              yield item.event
              break
            case 'event':
              // 会话层已经解析好的事件（目前只有 `tool-approval-settled`）
              yield item.event
              break
            case 'stop':
              // 每轮**只发一个终态**：取消不是错误（但也不是「说完」），其余按正常收尾
              settledNormally = item.stopReason !== 'cancelled'
              if (item.stopReason !== 'cancelled' && capturedText.trim()) {
                if (overrides.onFinish) {
                  overrides.onFinish(capturedText, host)
                } else if (scenario) {
                  finishScenarioRun(scenario, capturedText, host)
                }
              }
              yield item.stopReason === 'cancelled'
                ? { kind: 'aborted', usage: RUN_USAGE }
                : { kind: 'finish', finishReason: item.stopReason, usage: RUN_USAGE }
              return
            default:
              assertNeverRunItem(item)
          }
        }
      } catch (error) {
        // 异常也要走事件流（适配器要先交一份快照再抛，否则界面只剩 status 变了）；
        // 事件流之外再留一条带堆栈的控制台记录 —— 界面只拿得到一句话，排查得靠它
        reportCaught('agent.port.run', error)
        const message = error instanceof Error ? error.message : String(error)
        // 分层路由（S11）：只有本地 provider 的**可判定失败**才降级，且不阻塞收尾
        if (isLocalKind(provider.kind)) {
          void noteRunFailure({
            from: readRouteTier(),
            message,
            sessionID: host.threadID
          })
        }
        yield { kind: 'error', message, usage: RUN_USAGE }
      }
    })
  } catch (error) {
    reportCaught('agent.port.run.background', error)
    const message = error instanceof Error ? error.message : String(error)
    if (isLocalKind(provider.kind)) {
      void noteRunFailure({
        from: readRouteTier(),
        message,
        sessionID: host.threadID
      })
    }
    yield { kind: 'error', message, usage: RUN_USAGE }
  } finally {
    if (leaseTimer !== null) window.clearInterval(leaseTimer)
    // 首轮正常跑完才把后续交给 agentd；取消 / 出错都不交接
    if (goalHandoff && settledNormally) {
      handoffRunGoal(host.threadID, goalHandoff.objective, goalHandoff.budget)
    }
  }
}

export { runModelTurn }
