/**
 * 定时任务的执行侧（前端）：收到 `automation:due` 就起正式会话跑 prompt，跑完回写结果。
 *
 * 为什么执行在前端：会话挂在 WebView 侧的 goose ACP 连接上，Rust 侧拿不到模型通道。
 * 因此 `owner=client` 的语义是「应用开着才执行」，worker 只负责 claim + 通知。
 *
 * 会话会落库（`agent_session` id = `automation-<runId>`），进侧栏「自动化」分组，
 * 跑完保留，可回看；不再「跑完即弃」。
 */
import { listenAgentEvent, type UnlistenFn } from '@/features/agent/transport/tauri'
import { LOCAL_FORMAT } from '@cogito/chat/adapters/thread-history'
import { v4 as UUIDV4 } from 'uuid'

import { ensureBackgroundTurn, abortBackgroundTurn, followBackgroundTurn } from '@/features/agent/run/background-turn'
import {
  closeThreadSession,
  respondToApproval,
  respondToElicitation,
  resumeThreadRun,
  runThreadPrompt
} from '@/features/agent/session/port'
import { markRunFinished, markRunStarted } from '@/features/agent/run/run-state'
import { prepareTarget } from '@/features/agent/backends/local/target-guard'
import { applyTransientApproval, releaseTransientApproval } from '@/features/agent/approval'
import { clearThinkingLevelFor, writeThinkingLevelFor } from '@/features/agent/thinking-level'
import { applyGoalSnapshot, startGoalRun } from '@/features/agent/goal-run'
import { readAgentdGoal, startAgentdGoal, transitionAgentdGoal } from '@/features/agent/goal/port'
import { writeAgentModeFor, readAgentModeFor } from '@/features/agent/mode'
import { notifyAutomationRun } from '@/features/agent/notify'
import { readPlanFile } from '@/features/agent/plan'
import { historyPort } from '@/features/agent/session/instance'
import { buildModelPort } from '@/features/agent/run/model'
import { buildBoundPlanPrompt, findBoundPlanTarget } from '@/features/automation/bound-plan'
import {
  listPickableSessions,
  useAutomationSessionPicker
} from '@/features/automation/session-picker'
import {
  THREAD_PREFIX,
  notifyAutomationSession,
  publishAutomationLife
} from '@/features/automation/events'
import {
  findAutomationSystemPrompt,
  findInitialPhase,
  parseAutomationApproval,
  parseAutomationThinking,
  PLAN_THEN_GOAL_BRIDGE,
  shouldApprove,
  shouldContinueToGoal,
  summarizeRunOutput,
  type AutomationApproval,
  type RunCounters
} from '@/features/automation/run-plan'
import { POST_AUTOMATION_RUN_FINISH, POST_AUTOMATION_RUN_CANCEL, PATCH_AUTOMATION_RUN, PUT_AUTOMATION_RUN_TOUCH, GET_AUTOMATION_CHANGED_FILES } from '@/apis/automation'
import { EVENTS } from '@/shared/ipc/channels'
import {
  AutomationDueSchema,
  type AutomationDue,
  type AutomationMode
} from '@/shared/ipc/specs/automation'
import { decideToolCall } from '@/features/automation/capability'
import {
  classifyRunError,
  findStopReason,
  isRetryableKind,
  RunFailureError,
  throwIfRunStopped,
  toRetryExhausted,
  type RunFailure
} from '@/features/automation/run-outcome'
import { useAgentStore } from '@/features/agent/session/history'
import { useProviderStore } from '@/stores/provider'
import type { ThinkingLevel } from '@/features/persist'
import { reportCaught } from '@/utils/exception-report'

/** 长跑心跳：防止排队/挂死后 30 分钟收尸误伤仍在推进的任务 */
const HEARTBEAT_MS = 5 * 60 * 1000

/** 瞬时错误的重试退避：第 n 次失败后等这么久再试 */
const RETRY_BACKOFF_MS = [1_000, 5_000, 30_000]

/** 任务没配墙钟时的兵底：与 Rust `DEFAULT_MAX_WALL_CLOCK_MS` 一致 */
const DEFAULT_WALL_CLOCK_MS = 30 * 60 * 1000

/**
 * 正在处理（已入队或已开跑）的 runId。
 *
 * worker 是「至少一次投递」：同一记录可能被重投多次。这里按 runId 去掉重复事件，
 * 否则一次重投会变成两次并行执行，两边同时写同一个工作目录。
 */
const active = new Set<string>()

/** 运行中的控制器：任务页的「取消」按 runId 找到它 */
const controllers = new Map<string, AbortController>()

function findThreadID(runId: string): string {
  return `${THREAD_PREFIX}${runId}`
}

/** 任务工作目录绝对路径：显式目录优先，其次工作区里第一个可用目录；都没有则 null */
async function findWorkspacePath(
  workspaceId: string | null,
  workspacePath: string | null
): Promise<string | null> {
  // 一个工作区可以挂多个目录：任务里选了哪个就用哪个，不要退回「第一个可用目录」
  const explicit = workspacePath?.trim()
  if (explicit) return explicit
  if (!workspaceId) return null
  const folders = await useAgentStore.getState().toReadWorkspaceFolders()
  const found = folders.find(function (item) {
    return item.workspaceID === workspaceId && item.path
  })
  return found?.path ?? null
}

/**
 * 确认工作目录可用（fail-closed）；返回绝对路径，无目录时 null。
 *
 * 返回值同时要传给 `runThreadPrompt` 作为会话 cwd：只拿它读计划文件、执行仍按
 * 「工作区第一个目录」起会话的话，用户在表单里选的目录就白选了。
 */
async function requireWorkspace(
  workspaceId: string | null,
  workspacePath: string | null,
  approval: AutomationApproval
): Promise<string | null> {
  if (!workspaceId && !workspacePath?.trim()) {
    if (shouldApprove(approval)) {
      throw new Error('任务没有指定工作目录，不能自动批准执行')
    }
    return null
  }
  const path = await findWorkspacePath(workspaceId, workspacePath)
  if (!path) {
    throw new Error(
      `任务的工作目录已不可用（工作区可能已被删除或未加载，id=${workspaceId}），请到任务表单重新指定`
    )
  }
  return path
}

/** 一次执行落在哪个会话上 */
interface SessionTarget {
  threadID: string
  /** 会话归属工作区（决定 cwd 与侧栏分组） */
  workspaceID: string | null
  /** true = 复用已有对话：不建记录会话、不覆盖会话自己的 cwd */
  bound: boolean
}

/** 读库里那条会话；不存在就报可操作错误（绑定关系已经失效） */
async function findBoundSession(
  sessionId: string | null,
  workspaceId: string | null
): Promise<SessionTarget> {
  const id = sessionId?.trim()
  if (!id) throw new Error('任务绑定了固定对话但没有记录会话 id，请到任务表单重新选择')
  try {
    await useAgentStore.getState().toReadSessions()
  } catch (error) {
    console.warn('[agent.automation] 读取会话列表失败，按当前快照处理:', error)
  }
  const session = useAgentStore.getState().sessions.find(function (item) {
    return item.id === id
  })
  if (!session) {
    throw new Error(`任务绑定的对话已不存在（id=${id}），请到任务表单重新选择`)
  }
  // 跨工作区绑定的对话会按**它自己的**目录跑（cwd 跟着会话走）：用户以为选了项目 A，
  // 实际写进了项目 B。这里 fail-closed，宁可让这次任务报错并指出怎么改：
  // 静默跑错目录比跑失败更难发现。
  if (workspaceId && session.workspaceID !== workspaceId) {
    throw new Error(
      `任务绑定的对话属于另一个工作区（任务=${workspaceId}，对话=${session.workspaceID ?? '未分组'}），` +
        '继续执行会在别的目录里读写。请到任务表单重新选择同一工作区的对话，或改成「每次新建对话」'
    )
  }
  return { threadID: session.id, workspaceID: session.workspaceID ?? null, bound: true }
}

/**
 * 决定这次执行写进哪个会话。
 *
 * - `new`（缺省）：`automation-<runId>`，跑完留在侧栏对应工作区分组里
 * - `fixed`：直接写进绑定的对话（上下文、标题都保持原样）
 * - `ask`：到点先问一句；没人答就按新建，别把这一轮排期卡死
 */
async function resolveSessionTarget(due: AutomationDue): Promise<SessionTarget> {
  const mode = due.sessionMode ?? 'new'
  if (mode === 'fixed') return findBoundSession(due.sessionId ?? null, due.workspaceId ?? null)
  if (mode === 'ask') {
    const choice = await useAutomationSessionPicker.getState().ask({
      taskName: due.name,
      // 只列任务工作区里的对话：跨工作区选择会被 findBoundSession 直接判失效
      sessions: await listPickableSessions(due.workspaceId ?? null)
    })
    if (choice) return findBoundSession(choice, due.workspaceId ?? null)
  }
  return {
    threadID: findThreadID(due.runId),
    workspaceID: due.workspaceId ?? null,
    bound: false
  }
}

/**
 * 读绑定计划并拼执行提示词；文件缺失/路径错直接抛错，让 run finish 失败。
 */
async function fetchBoundPlanPrompt(
  due: AutomationDue,
  budget: number,
  root: string,
  mode: AutomationMode
): Promise<string> {
  const relative = due.planFilePath?.trim()
  if (!relative) throw new Error('任务未绑定计划文件')
  let plan
  try {
    plan = await readPlanFile(root, relative)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new Error(`读取绑定计划失败（${relative}）：${detail}`)
  }
  return buildBoundPlanPrompt({
    body: plan.body,
    overview: plan.overview,
    filePath: plan.filePath,
    note: due.prompt,
    mode,
    budget
  })
}

/** 落库正式会话；已存在则复用（同 runId 重入不应再建） */
async function ensureAutomationSession(
  runId: string,
  name: string,
  workspaceId: string | null,
  providerId: string | null
): Promise<string> {
  const threadID = findThreadID(runId)
  await useAgentStore.getState().toReadSessions()
  const existing = useAgentStore.getState().sessions.find(function (item) {
    return item.id === threadID
  })
  if (existing) {
    notifyAutomationSession(threadID)
    return threadID
  }
  const now = Date.now()
  await useAgentStore.getState().toWriteSession([
    {
      id: threadID,
      title: name,
      pinned: false,
      providerID: providerId,
      workspaceID: workspaceId,
      createdAt: now,
      updatedAt: now,
      // 自动跑出来的会话也先进「已读」：未读由「跑完时用户没看着」补上
      unread: false
    }
  ])
  notifyAutomationSession(threadID)
  return threadID
}

async function appendChatMessage(
  threadID: string,
  role: 'user' | 'assistant',
  text: string
): Promise<void> {
  try {
    const rows = await historyPort.findMessages({ threadID })
    const parentID = rows.length > 0 ? rows[rows.length - 1].id : null
    await historyPort.appendMessage({
      threadID,
      id: UUIDV4(),
      parentID,
      format: LOCAL_FORMAT,
      content: JSON.stringify({
        role,
        content: [{ type: 'text', text }],
        createdAt: new Date().toISOString()
      })
    })
  } catch (error) {
    reportCaught('agent.automation.appendMessage', error, role === 'user' ? 'error' : 'warning')
    // 用户消息落库失败必须 fail-closed：否则会话里看不见指令，却以为「没发给 agent」
    if (role === 'user') {
      throw error instanceof Error ? error : new Error(String(error))
    }
  }
}

/**
 * 本地 provider 行 id → goose 认的 providerId（`kind`）。
 * 与 `port/model.ts` 同口径：会话归属存 id，发起运行再换成 kind。
 */
function findGooseProviderID(localProviderID: string): string {
  const provider = useProviderStore.getState().providers.find(function (item) {
    return item.id === localProviderID
  })
  if (!provider) {
    throw new Error('选中的模型供应商已不存在，请到设置里重新选择')
  }
  return provider.kind
}

/**
 * 助手正文落库：若 UI resume 已写过末条 assistant，跳过，避免双写。
 */
async function appendAssistantUnlessPresent(threadID: string, text: string): Promise<void> {
  if (!text.trim()) return
  try {
    const rows = await historyPort.findMessages({ threadID })
    const last = rows[rows.length - 1]
    if (last?.format === LOCAL_FORMAT) {
      try {
        const payload = JSON.parse(last.content) as { role?: string }
        if (payload.role === 'assistant') return
      } catch (error) {
        console.warn('[agent.automation] 解码末条历史失败:', error)
      }
    }
  } catch (error) {
    reportCaught('agent.automation.findMessages', error, 'warning')
  }
  await appendChatMessage(threadID, 'assistant', text)
}

interface PromptTarget {
  providerID: string
  model: string
  /**
   * 这一轮按哪个思考强度跑。
   *
   * 跟 provider / model 放一起，是因为三者都是「本轮跑在哪」的任务级配置：
   * 任务在表单里钉了强度（默认「标准」），执行侧就照它下发，**不读也不改**用户
   * 自己在 composer / 右栏给这个模型选的档位。
   */
  thinking: ThinkingLevel
}

interface RunPromptInput {
  threadID: string
  text: string
  systemText: string
  workspaceID: string | null
  /** 本次运行的 cwd（任务里选的目录）；null = 按工作区默认目录 */
  cwd: string | null
  /**
   * 目录边界：本轮允许读写的根。自动批准档下，落到它外面（或说不清在哪）的工具调用会被
   * 直接拒绝 —— 不给模型「先改完再解释」的机会。null = 没有可用目录，不拦。
   */
  workdir: string | null
  target: PromptTarget
  approval: AutomationApproval
  counters: RunCounters
}

interface PromptStreamHost {
  automationId: string
  runId: string
  phase: AutomationMode
}

/**
 * 跑一轮 ACP prompt，攒正文；审批按档位自动应答。
 *
 * 走后台回合泵（与普通聊天同源）：`ensureBackgroundTurn` 后 UI 才能
 * `hasRunningBackgroundTurn` → resume 流式。直接 `runThreadPrompt` 只会在
 * 跑完落库，打开会话只能看到用户消息。
 */
async function runOnePrompt(
  input: RunPromptInput,
  streamHost: PromptStreamHost | null,
  signal: AbortSignal,
  allowShell: boolean
): Promise<string> {
  let content = ''

  async function* start(cancelSignal: AbortSignal) {
    // goose setConfigOption 认 kind；prepareTarget / agent_session 仍用本地行 id
    const gooseProviderID = findGooseProviderID(input.target.providerID)
    try {
      for await (const item of runThreadPrompt(input.threadID, {
        text: input.text,
        systemText: input.systemText,
        workspaceID: input.workspaceID,
        cwd: input.cwd,
        providerID: gooseProviderID,
        modelID: input.target.model,
        // 只读档：写工具根本不进 `tools/list`。审批层的拒绝是第二道，
        // 只靠它会让模型收到「用户拒绝」而放弃取证。
        readOnlyTools: input.approval !== 'auto',
        constraint: {
          workdir: input.workdir,
          allowShell: input.approval === 'auto' && allowShell
        },
        signal: cancelSignal
      })) {
        if (item.kind === 'event') {
          yield item.event
          continue
        }
        if (item.kind === 'update' || item.kind === 'replay') continue
        if (item.kind === 'approval') {
          if (item.event.kind === 'tool-approval-request') {
            // 自动批准不等于「爱改哪儿改哪儿」：越出任务目录 / 未授权命令一律打回给模型，
            // 既不执行也不继续往下试（否则它会在别的项目里翻一轮，白烧 token）。
            const decision = decideToolCall({
              approval: input.approval,
              allowShell,
              root: input.workdir,
              toolName: item.event.toolName,
              input: item.event.input,
              locations: item.event.locations
            })
            if (decision.allow) {
              input.counters.granted += 1
              respondToApproval({
                toolCallId: item.event.toolCallId,
                approved: true
              })
            } else {
              if (decision.block === 'outside') {
                input.counters.blocked += 1
                console.warn(
                  '[agent.automation] 工具调用越出任务目录，已拒绝:',
                  item.event.toolName,
                  decision.reason
                )
              } else {
                input.counters.denied += 1
              }
              respondToApproval({
                toolCallId: item.event.toolCallId,
                approved: false
              })
            }
          }
          continue
        }
        if (item.kind === 'elicitation') {
          if (item.event.kind === 'elicitation-request') {
            respondToElicitation({
              elicitationId: item.event.elicitationId,
              action: 'cancel'
            })
          }
          continue
        }
        if (item.kind === 'stop') {
          yield item.stopReason === 'cancelled'
            ? { kind: 'aborted' as const, usage: {} }
            : { kind: 'finish' as const, finishReason: item.stopReason, usage: {} }
          return
        }
      }
    } catch (error) {
      reportCaught('agent.automation.prompt', error)
      yield {
        kind: 'error' as const,
        message: error instanceof Error ? error.message : String(error),
        usage: {}
      }
    }
  }

  await ensureBackgroundTurn(input.threadID, start)
  if (streamHost) {
    publishAutomationLife({
      kind: 'stream',
      automationId: streamHost.automationId,
      runId: streamHost.runId,
      sessionId: input.threadID,
      phase: streamHost.phase
    })
  }

  // 外部停止（超时 / 用户取消）必须落到泵上：只 abort 本生成器不会让 goose 停下。
  // `followBackgroundTurn` 的 uiSignal 仅在「用户停止」那一种 reason 下才转发，
  // 我们带的是自定义 reason，所以这里显式关一次泵。
  function onAbort(): void {
    void abortBackgroundTurn(input.threadID).catch(function (error: unknown) {
      reportCaught('agent.automation.abortTurn', error, 'warning')
    })
  }
  if (signal.aborted) onAbort()
  else signal.addEventListener('abort', onAbort, { once: true })

  let sawTerminal = false
  try {
    for await (const event of followBackgroundTurn(input.threadID, signal)) {
      if (event.kind === 'text') {
        content += event.text
        continue
      }
      if (event.kind === 'error') {
        sawTerminal = true
        throw new Error(event.message)
      }
      if (event.kind === 'aborted') {
        sawTerminal = true
        const stop = findStopReason(signal)
        if (stop?.kind === 'timeout') {
          throw new RunFailureError('timeout', 'deadline', stop.message)
        }
        throw new RunFailureError(
          'cancelled',
          stop ? 'cancelled' : 'aborted',
          stop?.message ?? '模型侧已中止本轮'
        )
      }
      if (event.kind === 'finish') sawTerminal = true
    }
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
  if (!sawTerminal) {
    // 既没 finish 也没 aborted：泵异常退出（连接断了 / 回合被顶掉）。
    // 这时 content 可能只有半截，绝不能当成功。
    throw new RunFailureError('failed', 'lost', '本轮没有收到终态（连接中断或会话被顶替）')
  }
  return content
}

async function runAgentOrPlanPhase(input: {
  threadID: string
  prompt: string
  phase: 'agent' | 'plan'
  approval: AutomationApproval
  workspaceId: string | null
  /** 显式目录（任务里选的）；null = 按工作区默认目录 */
  cwd: string | null
  target: PromptTarget
  counters: RunCounters
  /** 目录边界（= 本轮工作目录）；null = 不拦 */
  workdir: string | null
  streamHost: PromptStreamHost
  /** 本次运行的停止信号（取消 / 超时） */
  signal: AbortSignal
  /** 任务是否允许 shell */
  allowShell: boolean
}): Promise<string> {
  throwIfRunStopped(input.signal)
  // 计划阶段强制只读：流水线第一段不该动手改文件
  const effectiveApproval: AutomationApproval = input.phase === 'plan' ? 'readonly' : input.approval
  // 任务档只放运行期：写进 `agent.json` 会覆写用户给这个会话选过的档位（跑完再清掉就永久丢了）
  applyTransientApproval(input.threadID, effectiveApproval)
  await writeAgentModeFor(input.threadID, input.phase)
  await appendChatMessage(input.threadID, 'user', input.prompt)
  const content = await runOnePrompt(
    {
      threadID: input.threadID,
      text: input.prompt,
      systemText: findAutomationSystemPrompt(effectiveApproval, input.phase, input.workdir),
      workspaceID: input.workspaceId,
      cwd: input.cwd,
      workdir: input.workdir,
      target: input.target,
      approval: effectiveApproval,
      counters: input.counters
    },
    { ...input.streamHost, phase: input.phase },
    input.signal,
    input.allowShell
  )
  await appendAssistantUnlessPresent(input.threadID, content)
  return content
}

async function runGoalPhase(input: {
  threadID: string
  prompt: string
  budget: number
  approval: AutomationApproval
  workspaceId: string | null
  /** 显式目录（任务里选的）；null = 按工作区默认目录 */
  cwd: string | null
  target: PromptTarget
  counters: RunCounters
  /** 目录边界（= 本轮工作目录）；null = 不拦 */
  workdir: string | null
  streamHost: PromptStreamHost
  /** 本次运行的停止信号（取消 / 超时） */
  signal: AbortSignal
  /** 任务是否允许 shell */
  allowShell: boolean
}): Promise<string> {
  throwIfRunStopped(input.signal)
  // 同 agent 阶段：运行期覆盖，不碰用户的会话偏好
  applyTransientApproval(input.threadID, input.approval)
  // **先记再切**：以前是先 `writeAgentModeFor(goal)` 再 `startGoalRun`，
  // 于是 `startGoalRun` 读到的 `modeBefore` 已经是 `goal`，收尾时永远不还原。
  const modeBefore = readAgentModeFor(input.threadID)
  const summary = input.prompt.slice(0, 120)
  startGoalRun(input.threadID, { summary, detail: input.prompt }, input.budget, input.prompt)
  await writeAgentModeFor(input.threadID, 'goal')
  const instructions = findAutomationSystemPrompt(input.approval, 'goal', input.workdir)
  let hostStarted = false
  const pauseHostGoal = function (): void {
    void abortBackgroundTurn(input.threadID).catch(function (error: unknown) {
      reportCaught('agent.automation.abortTurn', error, 'warning')
    })
    if (!hostStarted) return
    void transitionAgentdGoal(input.threadID, 'paused', 'automation_stop').catch(function (error: unknown) {
      reportCaught('agent.automation.goalPause', error, 'warning')
    })
  }
  input.signal.addEventListener('abort', pauseHostGoal, { once: true })
  try {
    await appendChatMessage(input.threadID, 'user', input.prompt)
    // 首轮仍由前台发出：建立 goose 会话 / MCP / 目录指纹，并把本轮 policy+约束交给宿主。
    // 之后的目标规划、逐任务推进与审计全部由 agentd goal loop 驱动。
    let lastContent = await runOnePrompt(
      {
        threadID: input.threadID,
        text: input.prompt,
        systemText: instructions,
        workspaceID: input.workspaceId,
        cwd: input.cwd,
        workdir: input.workdir,
        target: input.target,
        approval: input.approval,
        counters: input.counters
      },
      { ...input.streamHost, phase: 'goal' },
      input.signal,
      input.allowShell
    )
    await appendAssistantUnlessPresent(input.threadID, lastContent)
    throwIfRunStopped(input.signal)
    hostStarted = true
    await startAgentdGoal(input.threadID, {
      objective: input.prompt,
      turnBudget: input.budget,
      instructions
    })
    const first = await readAgentdGoal(input.threadID)
    applyGoalSnapshot(input.threadID, first)
    while (!input.signal.aborted) {
      const snapshot = await readAgentdGoal(input.threadID)
      applyGoalSnapshot(input.threadID, snapshot)
      if (!snapshot.goal || snapshot.goal.status !== 'active') break
      await ensureBackgroundTurn(input.threadID, function (cancelSignal) {
        return resumeThreadRun(input.threadID, cancelSignal)
      })
      let segment = ''
      let abortedByHost = false
      for await (const event of followBackgroundTurn(input.threadID, input.signal)) {
        if (input.signal.aborted) break
        if (event.kind === 'text') {
          segment += event.text
          continue
        }
        if (event.kind === 'elicitation-request') {
          respondToElicitation({ elicitationId: event.elicitationId, action: 'cancel' })
          continue
        }
        if (event.kind === 'tool-approval-request') {
          respondToApproval({ toolCallId: event.toolCallId, approved: false })
          continue
        }
        if (event.kind === 'error') {
          throw new Error(event.message)
        }
        if (event.kind === 'aborted') {
          abortedByHost = true
          break
        }
        if (event.kind === 'finish') break
      }
      if (input.signal.aborted) throwIfRunStopped(input.signal)
      if (abortedByHost) throw new RunFailureError('failed', 'aborted', '模型侧已中止本轮')
      if (segment.trim()) {
        lastContent = segment
        await appendAssistantUnlessPresent(input.threadID, lastContent)
      }
      await sleep(400, input.signal)
    }
    throwIfRunStopped(input.signal)
    return lastContent
  } finally {
    input.signal.removeEventListener('abort', pauseHostGoal)
    if (hostStarted) {
      const final = await readAgentdGoal(input.threadID).catch(function () {
        return null
      })
      if (final) applyGoalSnapshot(input.threadID, final)
      if (final?.goal?.status === 'active') {
        void transitionAgentdGoal(input.threadID, 'paused', 'automation_stopped').catch(function (error: unknown) {
          reportCaught('agent.automation.goalPause', error, 'warning')
        })
      }
    }
    // 只在仍停在 goal 时还原：用户中途自己切走就以他的为准
    if (readAgentModeFor(input.threadID) === 'goal') {
      await writeAgentModeFor(input.threadID, modeBefore).catch(function (error: unknown) {
        reportCaught('agent.automation.restoreMode', error, 'warning')
      })
    }
  }
}

async function resolveTarget(due: AutomationDue): Promise<PromptTarget> {
  // 定时执行没有「先打开聊天页 / 任务面板」这一步：provider 快照只由 UI 挂载时 hydrate，
  // 应用刚启动就补跑到期任务会读到空列表，把「供应商已不存在」当失败写进记录（手动执行
  // 因为面板已 hydrate 才没事）。查 provider 之前先自己把快照补上。
  await useProviderStore.getState().toEnsureProviders()
  const thinking = parseAutomationThinking(due.thinking)
  if (due.providerId && due.modelId) {
    return { providerID: due.providerId, model: due.modelId, thinking }
  }
  const target = await buildModelPort().findTarget()
  if (!target) throw new Error('还没有可用的模型，请先到设置里选择供应商与模型')
  return { providerID: target.providerID, model: target.model, thinking }
}

/** 停止信号 → 带终态语义的错误（超时与用户取消分开落库） */
function toStopError(signal: AbortSignal): RunFailureError {
  const stop = findStopReason(signal)
  if (stop?.kind === 'timeout') return new RunFailureError('timeout', 'deadline', stop.message)
  return new RunFailureError(
    'cancelled',
    stop?.kind === 'cancelled' ? 'cancelled' : 'aborted',
    stop?.message ?? '执行已中止'
  )
}

/** 可被停止信号打断的等待：重试退避期间用户点取消要立刻生效 */
function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>(function (resolve, reject) {
    if (signal.aborted) {
      reject(toStopError(signal))
      return
    }
    const timer = setTimeout(function () {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    function onAbort(): void {
      clearTimeout(timer)
      reject(toStopError(signal))
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

async function execute(due: AutomationDue): Promise<void> {
  // 本次运行的停止通道：墙钟到点与用户点击都走它，执行侧只认 signal
  const controller = new AbortController()
  const signal = controller.signal
  const deadline = due.deadlineAt ?? Date.now() + DEFAULT_WALL_CLOCK_MS
  const timeoutTimer = setTimeout(
    function () {
      if (signal.aborted) return
      const minutes = Math.max(1, Math.round((deadline - Date.now() + 60_000) / 60_000))
      controller.abort({
        kind: 'timeout',
        message: `超过单次最长用时（约 ${minutes} 分钟），已中止`
      })
    },
    Math.max(0, deadline - Date.now())
  )
  controllers.set(due.runId, controller)

  // 绑定会话时 threadID 由任务决定（「执行前选择」还要先问人），先留兜底值给报错路径
  let threadID = findThreadID(due.runId)
  const approval = parseAutomationApproval(due.approval)
  const allowShell = Boolean(due.allowShell) && approval === 'auto'
  const counters: RunCounters = { denied: 0, granted: 0, blocked: 0 }
  const hasBoundPlan = Boolean(due.planFilePath?.trim())
  // 绑定计划与现场「计划后执行」互斥：有绑定时一律跳过流水线
  const planThenGoal = hasBoundPlan ? false : Boolean(due.planThenGoal)
  const configured = due.mode ?? 'agent'
  const mode: AutomationMode = hasBoundPlan ? findBoundPlanTarget(configured) : configured
  const budget = due.goalBudget === 3 || due.goalBudget === 12 ? due.goalBudget : 6
  let phase = findInitialPhase(planThenGoal, mode)
  let heartbeat: ReturnType<typeof setInterval> | null = null
  let attemptsUsed = 1
  const chunks: string[] = []

  try {
    // 排队期间可能已经被取消（上一次点击 / 重投前的意图落库）：先看停止信号再说
    throwIfRunStopped(signal)
    // 1) 先定会话：固定对话直接用；「执行前选择」在这里问一次（超时 / 关掉都按新建）
    const session = await resolveSessionTarget(due)
    threadID = session.threadID
    publishAutomationLife({
      kind: 'start',
      automationId: due.automationId,
      runId: due.runId,
      sessionId: threadID,
      phase
    })
    markRunStarted(threadID)

    // 2) 只有新建会话才按任务的工作区 / 目录起 cwd；绑定的对话沿用会话自己的目录
    const cwd = session.bound
      ? null
      : await requireWorkspace(due.workspaceId ?? null, due.workspacePath ?? null, approval)
    // 目录边界：新建会话就是任务选的目录；绑定对话时用会话所属工作区的默认目录
    const scopeRoot = cwd ?? (await findWorkspacePath(session.workspaceID, null))
    if (!scopeRoot) {
      console.warn('[agent.automation] 没有可用工作目录，本轮不做目录边界拦截:', due.automationId)
    }
    await PUT_AUTOMATION_RUN_TOUCH(due.runId)
    heartbeat = setInterval(function () {
      void PUT_AUTOMATION_RUN_TOUCH(due.runId).catch(function (error) {
        reportCaught('agent.automation.heartbeat', error, 'warning')
      })
    }, HEARTBEAT_MS)

    const target = await resolveTarget(due)
    await prepareTarget(target.providerID, target.model, 'agent.automation')
    // 任务钉的思考强度：写成 thread 覆盖，开会话时按它下发（不动用户对该模型的偏好）
    writeThinkingLevelFor(threadID, target.thinking)

    // 绑定已有对话时不建记录会话：那条会话本来就在侧栏里，标题也不该被任务改名
    if (!session.bound) {
      await ensureAutomationSession(due.runId, due.name, session.workspaceID, target.providerID)
    }
    await PATCH_AUTOMATION_RUN({ runId: due.runId, sessionId: threadID, phase })

    async function runPhase(current: AutomationMode, prompt: string): Promise<string> {
      phase = current
      await PATCH_AUTOMATION_RUN({ runId: due.runId, phase: current })
      publishAutomationLife({
        kind: 'phase',
        automationId: due.automationId,
        runId: due.runId,
        sessionId: threadID,
        phase: current
      })
      const streamHost: PromptStreamHost = {
        automationId: due.automationId,
        runId: due.runId,
        phase: current
      }
      if (current === 'goal') {
        return runGoalPhase({
          threadID,
          prompt,
          budget,
          approval,
          workspaceId: session.workspaceID,
          cwd,
          workdir: scopeRoot,
          target,
          counters,
          streamHost,
          signal,
          allowShell
        })
      }
      return runAgentOrPlanPhase({
        threadID,
        prompt,
        phase: current === 'plan' ? 'plan' : 'agent',
        approval,
        workspaceId: session.workspaceID,
        cwd,
        workdir: scopeRoot,
        target,
        counters,
        streamHost,
        signal,
        allowShell
      })
    }

    // 首轮带重试：只对瞬时错误（供应商未就绪 / 回合丢失），且只重试这一段。
    // goal 多轮与 plan→goal 衔接不重试 —— 工具副作用不可幂等，重跑等于写两遍。
    async function runFirstPhase(current: AutomationMode, prompt: string): Promise<string> {
      const maxAttempts = Math.min(5, Math.max(1, Math.trunc(due.maxAttempts ?? 1)))
      let last: RunFailure | null = null
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        throwIfRunStopped(signal)
        attemptsUsed = attempt
        try {
          return await runPhase(current, prompt)
        } catch (error) {
          const failure = classifyRunError(error)
          // 取消 / 超时 / 非瞬时错误：立刻结束，不用重试把「用户已经停下的事」再做一遍
          if (!isRetryableKind(failure.errorKind)) throw error
          last = failure
          if (attempt === maxAttempts) break
          const wait = RETRY_BACKOFF_MS[Math.min(attempt - 1, RETRY_BACKOFF_MS.length - 1)]
          console.warn(
            `[agent.automation] 第 ${attempt} 次尝试失败（${failure.message}），${wait}ms 后重试`
          )
          await sleep(wait, signal)
        }
      }
      throw new RunFailureError(
        'failed',
        'retry_exhausted',
        last ? toRetryExhausted(last, maxAttempts).message : `连续 ${maxAttempts} 次尝试都没跑完`
      )
    }

    let promptText = due.prompt
    if (hasBoundPlan) {
      if (!cwd) {
        throw new Error('绑定计划需要有效工作目录，请到任务表单重新指定')
      }
      promptText = await fetchBoundPlanPrompt(due, budget, cwd, mode)
    }
    const first = await runFirstPhase(phase, promptText)
    chunks.push(first)

    if (shouldContinueToGoal(planThenGoal, phase)) {
      // 衔接段不重试，但必须先看停止信号：不然点完停止还会再跑一整段 goal
      throwIfRunStopped(signal)
      const bridge = [
        PLAN_THEN_GOAL_BRIDGE,
        '',
        '## 计划',
        first.trim() || '（计划阶段没有产出正文，请根据原始指令推进）',
        '',
        '## 原始指令',
        due.prompt
      ].join('\n')
      const second = await runPhase('goal', bridge)
      chunks.push(second)
    }

    const output = summarizeRunOutput(
      chunks.filter(Boolean).join('\n\n---\n\n'),
      counters,
      approval
    )
    // 产物：auto 档真的可能落盘，记下改了哪些文件，记录页才能回答「为什么算成功」。
    // 只读档不扫（不会变），没有目录也不扫；扫不到就当没有，不影响结论。
    const changed =
      approval === 'auto' && scopeRoot
        ? await GET_AUTOMATION_CHANGED_FILES(scopeRoot)
        : []
    await POST_AUTOMATION_RUN_FINISH({
      runId: due.runId,
      status: 'succeeded',
      output,
      attempt: attemptsUsed,
      changedFiles: changed.length > 0 ? JSON.stringify(changed) : null
    })
    await notifyAutomationRun(due.name, true, null)
    publishAutomationLife({
      kind: 'finish',
      automationId: due.automationId,
      runId: due.runId,
      sessionId: threadID,
      ok: true
    })
  } catch (error) {
    reportCaught('agent.automation.run', error)
    const failure = classifyRunError(error)
    try {
      await POST_AUTOMATION_RUN_FINISH({
        runId: due.runId,
        status: failure.status,
        error: failure.message,
        errorKind: failure.errorKind,
        attempt: attemptsUsed
      })
    } catch (inner) {
      reportCaught('agent.automation.finish', inner)
    }
    // 用户主动取消不用再催他一次；超时 / 失败才需要通知
    if (failure.status !== 'cancelled') {
      await notifyAutomationRun(due.name, false, failure.message)
    }
    publishAutomationLife({
      kind: 'finish',
      automationId: due.automationId,
      runId: due.runId,
      sessionId: threadID,
      ok: false,
      error: failure.message
    })
  } finally {
    clearTimeout(timeoutTimer)
    controllers.delete(due.runId)
    if (heartbeat) clearInterval(heartbeat)
    // 只撤运行期覆盖：用户给这个会话选的审批档一个字不动
    releaseTransientApproval(threadID)
    clearThinkingLevelFor(threadID)
    markRunFinished(threadID)
    // 保留 agent_session + 消息；只释放 ACP 租约。
    // closeThreadSession 内部若仍有 run 会自行跳过；这里不再抢关后台泵未收尾的会话。
    try {
      closeThreadSession(threadID)
    } catch (error) {
      reportCaught('agent.automation.closeSession', error, 'warning')
    }
  }
}

/** 串行队列：同时拉起多个会话既抢模型配额，也让日志无法对应 */
let chain: Promise<void> = Promise.resolve()

/**
 * 跑一次（定时触发与「立即执行」共用）：排队后再执行，避免两个会话抢配额。
 *
 * `active` 记的是「已验收的事件」：worker 是至少一次投递，同一 runId 可能被重投多次。
 */
function runDue(due: AutomationDue): Promise<void> {
  if (active.has(due.runId)) {
    console.info('[agent.automation] 同一个执行已在处理中，忽略重复事件:', due.runId)
    return Promise.resolve()
  }
  active.add(due.runId)
  const next = chain.then(function () {
    return execute(due)
  })
  chain = next.catch(function () {
    return undefined
  })
  return next.finally(function () {
    active.delete(due.runId)
  })
}

function enqueue(due: AutomationDue): void {
  void runDue(due)
}

/**
 * 停止一次执行（任务页的「取消」）。
 *
 * 两件事一起做：先落库（跨重启可见，重投看到 `cancelRequestedAt` 就不会再拉起它），
 * 再对内存里的运行发停止信号（真正让 goose 停下）。只做第一件会让当前这一轮继续跑完。
 */
async function cancelAutomationRun(runId: string, reason?: string): Promise<void> {
  const message = reason?.trim() || '用户取消了这次执行'
  try {
    await POST_AUTOMATION_RUN_CANCEL(runId, message)
  } catch (error) {
    reportCaught('agent.automation.cancel', error, 'warning')
  }
  const controller = controllers.get(runId)
  if (controller && !controller.signal.aborted) {
    controller.abort({ kind: 'cancelled', message })
  }
}

/**
 * 安装事件监听。返回取消监听的函数（组件卸载时调用）。
 */
async function installAutomationRunner(): Promise<UnlistenFn> {
  return listenAgentEvent(EVENTS.AUTOMATION_DUE, function (payload) {
    const parsed = AutomationDueSchema.safeParse(payload)
    if (!parsed.success) {
      reportCaught('agent.automation.payload', parsed.error, 'warning')
      return
    }
    enqueue(parsed.data)
  })
}

export { cancelAutomationRun, findThreadID, installAutomationRunner, runDue }
