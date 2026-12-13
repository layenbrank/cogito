/**
 * 子 agent（S10）：Rust 只做调度，真正跑一轮的在这里。
 *
 * 分工是刻意的：
 * - Rust 的任务板（`cogito_core::tools::agents`）负责**限流与边界** —— 同时最多 2 个、
 *   深度 ≤ 2、摘要 ≤ 2KB，模型改不了这些数；
 * - 渲染进程负责**跑**：ACP 连接在渲染侧，只有这儿能起会话、发 prompt、收流式更新。
 *
 * 收到 `agent://subagent-spawn` 之后做三件事：
 * 1) 用**父会话**的 provider / workspace 开一个**子会话**（`origin: 'subagent'` + `parentID`）：
 *    它有独立 transcript、能从父对话的子任务卡片点进去看，但**不进会话列表** ——
 *    它只是一次派生的内部工作区，不是用户开的会话（对齐 VS Code / Codex / Claude Code / Cursor）；
 * 2) 走后台回合泵跑一轮，工具审批**一律拒绝** —— 子任务不提权（没人盯着它点「同意」）；
 * 3) 把摘要回填给任务板（Rust 再截 2KB，这里不重复截）。
 *
 * 失败一律回填 `ok: false` + 原因：宁可让父 agent 看到「子任务失败」，
 * 也不要让一个任务永远停在 `queued` 让父 agent 干等。
 */
import { listen, type UnlistenFn } from '@tauri-apps/api/event'
import { v4 as UUIDV4 } from 'uuid'
import { z } from 'zod'

import {
  POST_AGENT_SUBAGENT_APPROVAL,
  POST_AGENT_SUBAGENT_RESULT,
  POST_AGENT_SUBAGENT_STARTED
} from '@/apis/agent-runtime'
import {
  abortBackgroundTurn,
  ensureBackgroundTurn,
  followBackgroundTurn
} from '@/features/agent/acp/background-turn'
import {
  respondToApproval,
  respondToElicitation,
  runThreadPrompt
} from '@/features/agent/port/session'
import { parseAcpStreamEvent, type AcpStreamContext } from '@/features/agent/acp/stream'
import { isWriteTool } from '@/features/agent/approval'
import { findEffectiveApprovalMode } from '@/features/agent/approval'
import { readGoalRun } from '@/features/agent/goal-run'
import {
  clearSubagentApprovals,
  waitForSubagentApproval
} from '@/features/agent/approval'
import { buildPromptContext } from '@/features/agent/context/prompt-context'
import { buildSystemPrompt } from '@/features/agent/model/prompt-project'
import { EVENTS } from '@/shared/ipc/channels'
import { useAgentStore } from '@/features/agent/history'
import { useProviderStore } from '@/stores/provider'

/** 与 Rust `agents::MAX_DEPTH` 对齐：渲染侧再挡一次（第二道闸）。 */
export const MAX_DEPTH = 2

/**
 * 子会话把审批提升给用户后最多等多久。
 *
 * 5 分钟：够用户回来看一眼，又不至于让一个卡住的子任务把槽位（最多 2 个）长期占着。
 * 超时按拒约收尾 —— 父 agent 那边会把「工具被拒绝」写进子任务的摘要里。
 */
const SUBAGENT_APPROVAL_TIMEOUT_MS = 5 * 60_000

export const SubagentSpawnSchema = z.object({
  jobID: z.string().min(1),
  depth: z.number().int().nonnegative(),
  title: z.string(),
  prompt: z.string().min(1),
  cwd: z.string().nullish(),
  parentSession: z.string().nullish(),
  /** 可选覆盖：默认继承父会话（仅用于调试/复现，不改变工具权限） */
  provider: z.string().nullish(),
  model: z.string().nullish()
})

export type SubagentSpawn = z.infer<typeof SubagentSpawnSchema>

/** 父会话取消子任务的事件载荷（Rust 侧台账已钉成 `cancelled`）。 */
export const SubagentCancelSchema = z.object({
  jobID: z.string().min(1),
  sessionID: z.string().min(1).nullable().optional()
})

export type SubagentCancel = z.infer<typeof SubagentCancelSchema>

export interface SubagentReport {
  jobId: string
  ok: boolean
  summary?: string
  error?: string
  sessionId?: string
  cancelled?: boolean
}

/**
 * 三个外部依赖：测试里换掉就能验「成功 / 失败 / 越界」三条路，
 * 不用把 zustand store 和 ACP 连接一起拖进来。
 */
export interface SubagentPorts {
  createSession: (job: SubagentSpawn) => Promise<string>
  runTurn: (input: { threadID: string; job: SubagentSpawn }) => Promise<string>
  report: (report: SubagentReport) => Promise<void>
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 本地 provider 行 id → goose 认的 kind。解析不到时返回 null（沿用 goose 自己的
 * `active_provider`），**不再抛错**。
 *
 * 之前这里直接 `throw`，表现是「父会话能跑、goose 原生 delegate 能跑，只有
 * `cogito_agent_spawn` 起不来」：会话里存的可能是 goose kind（或本地行已被删），
 * `find(id)` 落空就把整个子任务判死。父会话能跑本身就说明 goose 的配置有效，
 * 此时「不传 provider」比「报错」更接近正确语义。
 */
function resolveProviderKind(localProviderID: string | null): string | null {
  const store = useProviderStore.getState()
  const providers = store.providers
  if (localProviderID) {
    const row = providers.find(function (item) {
      return item.id === localProviderID
    })
    // 是本地行就换成 kind；不是本地行 id（会话存的就是 kind / 行已删）时原样透传
    return row ? row.kind : localProviderID
  }
  const active =
    providers.find(function (item) {
      return item.id === store.activeProviderID
    }) ?? providers[0]
  return active?.kind ?? null
}

function threadTitle(job: SubagentSpawn): string {
  const title = job.title.trim()
  if (title) return title
  return job.prompt.trim().slice(0, 24) || '子任务'
}

/**
 * 一条工具审批在子会话里怎么被处理。
 *
 * 抽成纯函数是为了能单独测：真实链路（ACP → 审批票据 → 回执）太重，而「哪种档位放行、
 * 哪种要问用户」正是这条链路上最容易改错的一段。
 *
 * - `allow`：直接放行（只读工具；父会话已授权无人值守）；
 * - `deny`：直接拒绝且**不打扰用户**（父会话是只读档，用户已经表过态）；
 * - `ask`：提升到父会话 UI，等用户点（询问档的本义）。
 */
export function decideSubagentApproval(input: {
  toolName: string
  unattended: boolean
  parentApproval: 'ask' | 'auto' | 'readonly'
}): 'allow' | 'deny' | 'ask' {  if (!isWriteTool(input.toolName)) return 'allow'
  if (input.unattended) return 'allow'
  if (input.parentApproval === 'readonly') return 'deny'
  return 'ask'
}

/** 子会话挂在父会话的工作区下（归属一致、不单独出现在列表里）；跑完用户能从父卡片点进去看 */
async function createSubagentSession(job: SubagentSpawn): Promise<string> {
  const store = useAgentStore.getState()
  const parent = job.parentSession
    ? store.sessions.find(function (session) {
        return session.id === job.parentSession
      })
    : undefined
  const now = Date.now()
  const id = UUIDV4()
  await store.toWriteSession([
    {
      id,
      title: threadTitle(job),
      pinned: false,
      providerID: parent?.providerID ?? null,
      workspaceID: parent?.workspaceID ?? store.activeWorkspaceID,
      createdAt: now,
      updatedAt: now,
      unread: false,
      // 子会话：有独立 transcript，但不进会话列表 —— 入口是父对话里的子任务卡片
      // （对齐 VS Code / Codex / Claude Code / Cursor，见 docs/decisions/agent-subagent-boundary.md）
      origin: 'subagent',
      parentID: job.parentSession ?? null
    }
  ])
  return id
}

/** 跑一轮子任务：复用后台回合泵（与自动化的无头回合同源） */
async function runSubagentTurn(input: {
  threadID: string
  job: SubagentSpawn
}): Promise<string> {
  const { threadID, job } = input
  const store = useAgentStore.getState()
  const parent = job.parentSession
    ? store.sessions.find(function (session) {
        return session.id === job.parentSession
      })
    : undefined
  const workspaceID = parent?.workspaceID ?? store.activeWorkspaceID
  const cwd = job.cwd ?? null
  // 默认继承父会话；显式 provider/model 只用于调试复现（不改工具面权限）
  const inherited = resolveProviderKind(parent?.providerID ?? null)
  const providerID = job.provider?.trim() || inherited || undefined
  const modelID = job.model?.trim() || undefined
  // 子会话**继承父会话的有效档**：不提权、也不无下限地降级。
  // - 父会话是 `auto` → 放行（否则子任务必然缺一块）；
  // - 父会话被目标推进占着（无人值守）→ 同 auto；
  // - `ask` / `readonly` → 一律拒绝：子会话没人看卡片，挂票据等于让长任务卡死。
  const parentApproval = job.parentSession
    ? findEffectiveApprovalMode(job.parentSession)
    : 'ask'
  const isUnattended =
    parentApproval === 'auto' || (job.parentSession ? readGoalRun(job.parentSession) !== null : false)
  const systemText = await buildSystemPrompt('general', buildPromptContext(), { cwd })
  const streamContext: AcpStreamContext = {
    blockID: function (messageId, kind) {
      return messageId ? `${kind}:${messageId}` : `${kind}:subagent`
    }
  }

  // 子会话的审批分三路（父会话的档位决定它自己在不在场）：
  // - 只读工具：一律放行（子任务的本职工作）；
  // - 父会话是自动审批 / 目标推进：写工具也放行（用户已经授权过无人值守）；
  // - 父会话是只读：拒绝，且**不问**（用户明确说过不要写）；
  // - 父会话是询问：把请求提升到父会话的 UI，由用户在那边点一下（见
  //   `features/agent/subagent-approvals.ts`）。没人答就超时按拒约，不让回合永远挂着。
  async function decideApproval(
    event: { toolName: string; toolCallId: string; input: unknown },
    job: SubagentSpawn,
    threadID: string,
    signal: AbortSignal
  ): Promise<boolean> {
    const verdict = decideSubagentApproval({
      toolName: event.toolName,
      unattended: isUnattended,
      parentApproval
    })
    if (verdict === 'allow') return true
    if (verdict === 'deny' || !event.toolCallId) return false
    // 挂卡期间告诉任务板「它在等审批」：父会话的 wait 只有 30–120 秒，远短于审批
    // 等待（5 分钟），不标出来的话「等审批」与「还在跑」看起来完全一样。
    void POST_AGENT_SUBAGENT_APPROVAL(job.jobID, true).catch(function (error: unknown) {
      console.warn('[agent/subagent] 标记等待审批失败:', job.jobID, error)
    })
    try {
      return await waitForSubagentApproval(
        {
          toolCallID: event.toolCallId,
          threadID,
          jobID: job.jobID,
          jobTitle: job.title.trim() || threadTitle(job),
          toolName: event.toolName,
          input: event.input,
          createdAt: Date.now()
        },
        SUBAGENT_APPROVAL_TIMEOUT_MS,
        signal
      )
    } finally {
      void POST_AGENT_SUBAGENT_APPROVAL(job.jobID, false).catch(function (error: unknown) {
        console.warn('[agent/subagent] 清除等待审批标记失败:', job.jobID, error)
      })
    }
  }

  async function* start(signal: AbortSignal) {
    for await (const item of runThreadPrompt(threadID, {
      text: job.prompt,
      systemText,
      workspaceID,
      cwd,
      providerID,
      modelID,
      signal
    })) {
      if (item.kind === 'update') {
        const event = parseAcpStreamEvent(item.update, streamContext)
        if (event) yield event
        continue
      }
      // 子任务没人盯卡片：按父会话的审批档自动应答，或把请求提升给用户。
      // 追问走 decline（经 `respondToElicitation` 的 cancel 映射），不取消整轮。
      if (item.kind === 'approval') {
        if (item.event.kind === 'tool-approval-request') {
          const approved = await decideApproval(item.event, job, threadID, signal)
          respondToApproval({
            toolCallId: item.event.toolCallId,
            approved
          })
        }
        continue
      }
      if (item.kind === 'elicitation') {
        if (item.event.kind === 'elicitation-request') {
          respondToElicitation({ elicitationId: item.event.elicitationId, action: 'cancel' })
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
  }

  // 有没有真的开跑：收到任何一条非 error 事件就算。用来区分「起不来」和「跑到一半失败」
  let started = false
  try {
    await ensureBackgroundTurn(threadID, start)
    let content = ''
    for await (const event of followBackgroundTurn(threadID, undefined)) {
      if (event.kind === 'error') throw new Error(event.message)
      started = true
      if (event.kind === 'text') content += event.text
    }
    return content
  } catch (error) {
    // 一条事件都没收到 = 这一轮压根没起来（provider 不对 / 起会话失败）：
    // 留着就是个空壳，跑一批子任务就在库里攒一堆无用行。跑到一半失败的保留现场，
    // 点进去能看到它做到哪一步 —— 那是有排查价值的，不能一起删。
    if (!started) await discardEmptySession(threadID)
    throw error
  } finally {
    // 会话收尾：还等在父会话里的审批卡一律收掉（否则它们点下去是死票据）
    clearSubagentApprovals(threadID)
  }
}

/** 起不来的子会话直接回收：它没有任何内容，留着只会攒无用行 */
async function discardEmptySession(threadID: string): Promise<void> {
  try {
    await useAgentStore.getState().toRemoveSession([threadID])
  } catch (error) {
    console.warn('[agent/subagent] 回收空会话失败:', threadID, error)
  }
}

/** 默认依赖：真实会话、真实回合、真实回填 */
export const defaultPorts: SubagentPorts = {
  createSession: createSubagentSession,
  runTurn: runSubagentTurn,
  report: function (report) {
    return POST_AGENT_SUBAGENT_RESULT({
      jobId: report.jobId,
      ok: report.ok,
      summary: report.summary,
      error: report.error,
      sessionId: report.sessionId,
      cancelled: report.cancelled ?? false
    }).then(function () {
      return undefined
    })
  }
}

/**
 * 处理一条派发事件。返回是否有任务被接手（便于测试与日志）。
 *
 * 注意 `report` 自身失败只 warn：任务板那边超时会兜底，这里再抛只会丢掉错误现场。
 */
export async function handleSpawn(
  payload: unknown,
  ports: SubagentPorts = defaultPorts
): Promise<boolean> {
  const parsed = SubagentSpawnSchema.safeParse(payload)
  if (!parsed.success) {
    console.warn('[agent/subagent] 派发事件不合法，忽略:', parsed.error.message)
    return false
  }
  const job = parsed.data
  if (job.depth > MAX_DEPTH) {
    // Rust 已经挡过；这里再挡一次是因为「少一层保护就少一条边界」
    await ports
      .report({
        jobId: job.jobID,
        ok: false,
        error: `子任务最多 ${MAX_DEPTH} 层（收到 depth=${job.depth}）`
      })
      .catch(function (error: unknown) {
        console.warn('[agent/subagent] 回填越界失败:', error)
      })
    return true
  }
  let sessionId: string | undefined
  try {
    sessionId = await ports.createSession(job)
    // 深度必须在**开跑之前**登记：子会话跑的过程中就可能再 spawn 孙任务，
    // 那时还没有 settle，Rust 的 `depth_by_session` 里没有它 —— 孙任务会被算成
    // 第 1 层，嵌套上限等于失效。失败只 warn：注册不上时后果是「层数限制偏松」，
    // 不应该因此把整条子任务判死。
    try {
      await POST_AGENT_SUBAGENT_STARTED(job.jobID, sessionId)
    } catch (error) {
      console.warn('[agent/subagent] 登记子会话深度失败:', job.jobID, error)
    }
    const summary = await ports.runTurn({ threadID: sessionId, job })
    await ports.report({ jobId: job.jobID, ok: true, summary, sessionId })
    return true
  } catch (error) {
    console.warn('[agent/subagent] 子任务失败:', job.jobID, error)
    await ports
      .report({ jobId: job.jobID, ok: false, error: errorMessage(error), sessionId })
      .catch(function (reportError: unknown) {
        console.warn('[agent/subagent] 回填失败:', reportError)
      })
    return true
  }
}

/** 启动时挂上事件监听（幂等：重复调用返回同一个 unlisten 语义）。 */
export async function watchSubagents(
  ports: SubagentPorts = defaultPorts
): Promise<UnlistenFn> {
  const [unlistenSpawn, unlistenCancel] = await Promise.all([
    listen(EVENTS.AGENT_SUBAGENT_SPAWN, function (event) {
      void handleSpawn(event.payload, ports)
    }),
    listen(EVENTS.AGENT_SUBAGENT_CANCEL, function (event) {
      void handleCancel(event.payload)
    })
  ])
  return function () {
    unlistenSpawn()
    unlistenCancel()
  }
}

/**
 * 父会话取消了子任务：把那个子会话的后台回合中止掉。
 *
 * 台账在 Rust 侧已经钉成 `cancelled`，所以这里**只是让活真的停下来**：
 * - 中止后台回合（`abortBackgroundTurn`）→ `runTurn` 收到 abort、抛错、走 catch；
 * - 收掉还挂在父会话里的审批卡（否则是一堆死票据）；
 * - 回填一次 `cancelled` 让任务板与 UI 收尾（Rust 侧对终态是幂等的）。
 *
 * 一起做的原因：只标记不中止，用户会看到「已取消」但机器还在跑；只中止不回填，
 * 下一步就变成等一个永远是 running 的 job。
 */
export function handleCancel(
  payload: unknown,
  ports: SubagentPorts = defaultPorts
): boolean {
  const parsed = SubagentCancelSchema.safeParse(payload)
  if (!parsed.success) {
    console.warn('[agent/subagent] 取消事件不合法，忽略:', parsed.error.message)
    return false
  }
  const { jobID, sessionID } = parsed.data
  if (sessionID) {
    clearSubagentApprovals(sessionID)
    void abortBackgroundTurn(sessionID).catch(function (error: unknown) {
      console.warn('[agent/subagent] 中止子会话失败:', sessionID, error)
    })
  }
  void ports
    .report({
      jobId: jobID,
      ok: false,
      error: '父会话取消了该子任务',
      sessionId: sessionID ?? undefined,
      cancelled: true
    })
    .catch(function (error: unknown) {
      console.warn('[agent/subagent] 回填取消失败:', error)
    })
  return true
}
