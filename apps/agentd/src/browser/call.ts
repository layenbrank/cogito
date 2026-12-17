/**
 * 浏览器工具在 agentd 侧的执行入口：把 read / act / wait 转给独立 worker。
 *
 * ## 分工（改之前先看）
 *
 * - **宿主侧（Rust）**：建/关标签页、地址栏、设备模拟、截图、网络面板、拦截规则；
 * - **browser-worker（独立 SEA 侧车）**：页面上的读写与等待（read / act / wait），
 *   只有它带 `playwright-core`（穿透 iframe、actionability）；
 * - **agentd（本模块）**：只做 HTTP 到 worker 的 JSON 行 RPC 桥接，不再打包 Playwright。
 *
 * 工具名不变，参数向后兼容，所以模型侧与审批策略都不用动。
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import path from 'node:path'

export const BROWSER_READ = 'cogito_browser_read'
export const BROWSER_ACT = 'cogito_browser_act'
export const BROWSER_WAIT = 'cogito_browser_wait'

const HANDLED_TOOLS: readonly string[] = [BROWSER_READ, BROWSER_ACT, BROWSER_WAIT]
const PORT_ENV = 'COGITO_BROWSE_CDP_PORT'
const WORKER_ENV = 'COGITO_BROWSER_WORKER'
const WORKER_TIMEOUT_MS = 120_000

export function handles(name: string): boolean {
  return HANDLED_TOOLS.includes(name)
}

function readPort(): number | null {
  const raw = (process.env[PORT_ENV] ?? '').trim()
  if (!raw) return null
  const port = Number(raw)
  if (!Number.isInteger(port) || port < 1024) return null
  return port
}

function endpointUrl(): string | null {
  const port = readPort()
  return port === null ? null : `http://127.0.0.1:${port}`
}

interface WorkerCommand {
  command: string
  args: string[]
}

/** 定位 worker：env 覆盖 → SEA 同目录侧车 → dev 工作区构建产物。 */
export function resolveWorkerCommand(env: NodeJS.ProcessEnv = process.env): WorkerCommand {
  const override = (env[WORKER_ENV] ?? '').trim()
  if (override) return { command: override, args: [] }

  const exeSuffix = process.platform === 'win32' ? '.exe' : ''
  const exeDir = path.dirname(process.execPath)
  const siblingNames = [`browser-worker${exeSuffix}`]
  try {
    for (const entry of readdirSync(exeDir)) {
      if (entry.startsWith('browser-worker-') && entry.endsWith(exeSuffix)) {
        siblingNames.push(entry)
      }
    }
  } catch {
    // exeDir 不可读时只试基础名
  }
  for (const name of siblingNames) {
    const sibling = path.join(exeDir, name)
    if (existsSync(sibling)) return { command: sibling, args: [] }
  }

  const cwd = process.cwd()
  const candidates = [
    path.resolve(cwd, 'apps/browser-worker/dist/worker.cjs'),
    path.resolve(cwd, '../browser-worker/dist/worker.cjs'),
    path.resolve(cwd, '../../browser-worker/dist/worker.cjs'),
    path.resolve(cwd, 'browser-worker/dist/worker.cjs')
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) return { command: process.execPath, args: [candidate] }
  }
  throw new Error(
    '找不到 browser-worker：检查安装包是否带 browser-worker 侧车，或先执行 ' +
      '`pnpm --filter @cogito/browser-worker build`（dev 可用 COGITO_BROWSER_WORKER 指定路径）'
  )
}

interface PendingRequest {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
}

export interface WorkerResponse {
  id?: unknown
  ok?: unknown
  result?: unknown
  error?: unknown
}

/** 解析 worker 的一行响应；坏行返回 null（由调用方忽略）。 */
export function parseWorkerResponse(line: string): WorkerResponse | null {
  try {
    const parsed: unknown = JSON.parse(line)
    return typeof parsed === 'object' && parsed !== null ? (parsed as WorkerResponse) : null
  } catch {
    return null
  }
}

class BrowserWorkerClient {
  private child: ChildProcessWithoutNullStreams | null = null
  private pending = new Map<number, PendingRequest>()
  private nextRequestID = 1
  private buffer = ''

  private spawnWorker(): ChildProcessWithoutNullStreams {
    if (this.child && this.child.exitCode === null) return this.child
    const { command, args } = resolveWorkerCommand()
    const child = spawn(command, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    })
    this.child = child
    this.buffer = ''
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      this.onStdout(chunk)
    })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => {
      for (const line of chunk.split(/\r?\n/)) {
        if (line.trim()) console.error(`[browser-worker] ${line}`)
      }
    })
    child.on('error', (error) => {
      if (this.child !== child) return
      this.failAll(new Error(`browser-worker 启动失败：${error.message}`))
    })
    child.on('exit', (code, signal) => {
      if (this.child !== child) return
      this.failAll(
        new Error(`browser-worker 已退出（code=${String(code)}, signal=${String(signal)}）`)
      )
    })
    return child
  }

  private onStdout(chunk: string): void {
    this.buffer += chunk
    let index = this.buffer.indexOf('\n')
    while (index >= 0) {
      const line = this.buffer.slice(0, index).trim()
      this.buffer = this.buffer.slice(index + 1)
      if (line) this.onLine(line)
      index = this.buffer.indexOf('\n')
    }
  }

  private onLine(line: string): void {
    const response = parseWorkerResponse(line)
    if (!response) {
      console.error(`[browser-worker] 无法解析响应：${line.slice(0, 200)}`)
      return
    }
    const id = typeof response.id === 'number' ? response.id : null
    if (id === null) return
    const request = this.pending.get(id)
    if (!request) return
    this.pending.delete(id)
    clearTimeout(request.timer)
    if (response.ok === true) {
      request.resolve(response.result)
    } else {
      request.reject(
        new Error(typeof response.error === 'string' ? response.error : 'browser-worker 调用失败')
      )
    }
  }

  private failAll(error: Error): void {
    if (this.child) {
      this.child = null
    }
    for (const request of this.pending.values()) {
      clearTimeout(request.timer)
      request.reject(error)
    }
    this.pending.clear()
  }

  request(method: string, args: unknown): Promise<unknown> {
    const child = this.spawnWorker()
    const id = this.nextRequestID
    this.nextRequestID += 1
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`browser-worker 调用超时（${method}，${WORKER_TIMEOUT_MS}ms）`))
      }, WORKER_TIMEOUT_MS)
      this.pending.set(id, { resolve, reject, timer })
      child.stdin.write(`${JSON.stringify({ id, method, args })}\n`, (error) => {
        if (!error) return
        const request = this.pending.get(id)
        if (!request) return
        this.pending.delete(id)
        clearTimeout(request.timer)
        reject(new Error(`写入 browser-worker 失败：${error.message}`))
      })
    })
  }
}

const worker = new BrowserWorkerClient()

/** 执行一个浏览器工具；失败一律 throw，由路由转成 `{ok:false,error}` */
export async function callBrowserTool(name: string, rawArgs: unknown): Promise<unknown> {
  if (!handles(name)) {
    throw new Error(`${name} 不由 agentd 执行（宿主侧负责）`)
  }
  return worker.request(name, rawArgs)
}

export interface BrowserStatus {
  enabled: boolean
  port: number | null
  httpUrl: string | null
  connected: boolean
  pages: { label: string; url: string; title: string }[]
  error?: string
}

/**
 * 诊断面：端点是否启用、连上没有、能看到哪些 tab。
 *
 * 端点未启用时不必拉起 worker（与迁移前行为一致）。
 */
export async function browserStatus(): Promise<BrowserStatus> {
  const port = readPort()
  const httpUrl = endpointUrl()
  if (port === null || httpUrl === null) {
    return { enabled: false, port: null, httpUrl: null, connected: false, pages: [] }
  }
  try {
    return (await worker.request('status', {})) as BrowserStatus
  } catch (error) {
    return {
      enabled: true,
      port,
      httpUrl,
      connected: false,
      pages: [],
      error: error instanceof Error ? error.message : String(error)
    }
  }
}
