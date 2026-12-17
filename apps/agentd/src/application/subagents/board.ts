/**
 * 子代理任务板：限额（并发 / 深度）、台账与结果截断统一由宿主持有。
 *
 * 渲染进程只负责跑子会话并回填结果；父会话的工具调用通过 HTTP 读同一份台账。
 */
import { randomUUID } from 'node:crypto'

export const MAX_SUBAGENT_CONCURRENT = 2
export const MAX_SUBAGENT_DEPTH = 2
export const SUMMARY_LIMIT = 2048
const PROMPT_PREVIEW = 120

export type SubagentStatus = 'queued' | 'running' | 'done' | 'failed' | 'cancelled'

export interface SubagentJob {
  id: string
  status: SubagentStatus
  depth: number
  title: string
  promptPreview: string
  cwd?: string
  parentSession?: string
  provider?: string
  model?: string
  sessionID?: string
  summary?: string
  summaryTruncated: boolean
  error?: string
  awaitingApproval: boolean
  createdAt: number
  updatedAt: number
}

export interface SubagentSpawnRequest {
  prompt: string
  cwd?: string | null
  title?: string | null
  parentSession?: string | null
  provider?: string | null
  model?: string | null
}

export interface SubagentReport {
  ok?: boolean
  summary?: string | null
  error?: string | null
  sessionID?: string | null
  cancelled?: boolean
}

export type SpawnOutcome = { ok: true; job: SubagentJob } | { ok: false; message: string }

function truncate(text: string, limit: number): string {
  const chars = [...text]
  if (chars.length <= limit) return text
  if (limit <= 1) return ''
  return `${chars.slice(0, limit - 1).join('')}…`
}

function normalizeOptional(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim()
  return trimmed ? trimmed : undefined
}

class SubagentBoard {
  private readonly jobs = new Map<string, SubagentJob>()
  private readonly order: string[] = []
  private readonly depthBySession = new Map<string, number>()

  spawn(request: SubagentSpawnRequest): SpawnOutcome {
    const prompt = request.prompt.trim()
    if (!prompt) return { ok: false, message: 'spawn: prompt 不能为空' }
    const parentSession = normalizeOptional(request.parentSession)
    const parentDepth = parentSession ? (this.depthBySession.get(parentSession) ?? 0) : 0
    const depth = parentDepth + 1
    if (depth > MAX_SUBAGENT_DEPTH) {
      return {
        ok: false,
        message: `spawn: 子任务最多 ${MAX_SUBAGENT_DEPTH} 层（当前已在第 ${parentDepth} 层），这一层不能再开子任务；请自己继续做`
      }
    }
    const active = [...this.jobs.values()].filter(function (job) {
      return job.status === 'queued' || job.status === 'running'
    }).length
    if (active >= MAX_SUBAGENT_CONCURRENT) {
      return {
        ok: false,
        message: `spawn: 已有 ${active} 个子任务在跑（上限 ${MAX_SUBAGENT_CONCURRENT}），先 wait 一个或自己继续`
      }
    }
    const promptPreview = truncate(prompt, PROMPT_PREVIEW)
    const now = Date.now()
    const job: SubagentJob = {
      id: randomUUID(),
      status: 'queued',
      depth,
      title: normalizeOptional(request.title) ?? promptPreview,
      promptPreview,
      cwd: normalizeOptional(request.cwd),
      parentSession,
      provider: normalizeOptional(request.provider),
      model: normalizeOptional(request.model),
      summaryTruncated: false,
      awaitingApproval: false,
      createdAt: now,
      updatedAt: now
    }
    this.jobs.set(job.id, job)
    this.order.push(job.id)
    return { ok: true, job }
  }

  view(jobID: string): SubagentJob | null {
    return this.jobs.get(jobID.trim()) ?? null
  }

  list(): SubagentJob[] {
    return this.order
      .map((id) => this.jobs.get(id))
      .filter((job): job is SubagentJob => job !== undefined)
  }

  attachSession(jobID: string, sessionID: string): SubagentJob | null {
    const job = this.jobs.get(jobID.trim())
    const session = sessionID.trim()
    if (!job || !session) return null
    if (!job.sessionID) job.sessionID = session
    job.updatedAt = Date.now()
    this.depthBySession.set(session, job.depth)
    return { ...job }
  }

  setAwaitingApproval(jobID: string, awaiting: boolean): SubagentJob | null {
    const job = this.jobs.get(jobID.trim())
    if (!job) return null
    if (job.status === 'queued' || job.status === 'running') {
      job.awaitingApproval = awaiting
      job.updatedAt = Date.now()
    }
    return { ...job }
  }

  settle(jobID: string, report: SubagentReport): SubagentJob | null {
    const job = this.jobs.get(jobID.trim())
    if (!job) return null
    if (job.status !== 'queued' && job.status !== 'running') return { ...job }
    const now = Date.now()
    const summarySource = normalizeOptional(report.summary)
    const summaryTruncated = summarySource !== undefined && summarySource.length > SUMMARY_LIMIT
    job.status = report.cancelled ? 'cancelled' : report.ok ? 'done' : 'failed'
    job.summary = summarySource ? truncate(summarySource, SUMMARY_LIMIT) : undefined
    job.summaryTruncated = summaryTruncated
    job.error = normalizeOptional(report.error)
    if (report.sessionID?.trim()) job.sessionID = report.sessionID.trim()
    job.awaitingApproval = false
    job.updatedAt = now
    if (job.sessionID) this.depthBySession.set(job.sessionID, job.depth)
    return { ...job }
  }

  cancel(jobID: string, reason?: string | null): SubagentJob | null {
    const job = this.jobs.get(jobID.trim())
    if (!job) return null
    if (job.status !== 'queued' && job.status !== 'running') return { ...job }
    const reasonText = normalizeOptional(reason)
    job.status = 'cancelled'
    job.summary = undefined
    job.error = reasonText ? truncate(reasonText, SUMMARY_LIMIT) : '父会话取消了该子任务'
    job.awaitingApproval = false
    job.updatedAt = Date.now()
    return { ...job }
  }
}

export { SubagentBoard, truncate }
