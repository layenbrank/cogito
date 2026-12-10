/**
 * goose 进程的生命周期（内层）：spawn → initialize → ready，失败进 failed。
 *
 * 分层约定（与 ADR D3/D8 一致）：
 * - **外层**（Tauri 的 `utils/agentd.rs`）负责「agentd 崩了重启 agentd」；
 * - **内层**（这里）负责「goose 崩了 / 需要重启时重启 goose」，由 `/admin/goose/restart` 驱动。
 * 两层不互相猜测对方的状态，各自只报自己的快照。
 */

import { spawnGooseAcp } from '@/goose/client'
import type { GooseAcpClient, InitializeResult } from '@/goose/client'

type GooseState = 'disabled' | 'starting' | 'ready' | 'failed'

interface GooseSupervisorOptions {
  /** 空表示**不托管 goose**（比如 CI / 只跑单测时） */
  binary: string | null
  pathRoot: string | null
  cwd?: string
  baseEnv?: NodeJS.ProcessEnv
  onStderr?: (text: string) => void
  /** 内层进程退出（含 spawn 失败）：宿主据此结掉待审批/待追问 */
  onExit?: (info: { code: number | null; reason?: string }) => void
}

interface GooseSnapshot {
  state: GooseState
  restarts: number
  pid?: number
  agentInfo?: string
  error?: string
}

function readGooseEnv(pathRoot: string, baseEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return {
    ...baseEnv,
    GOOSE_PATH_ROOT: pathRoot,
    // 与 Rust `with_cli_envs` 对齐：Cursor CLI 的 PATH/KEY 由 Tauri 注入，这里只保证不被清掉
    NO_COLOR: '1'
  }
}

/**
 * goose ACP 子进程的宿主：启动 / 停止 / 重启。
 *
 * 三个动作必须**串行**（`queue`）：`/admin/goose/restart` 连点两下时，
 * 并发执行会互相 `dispose()` 掉对方刚建好的 client。
 */
class GooseSupervisor {
  private readonly options: GooseSupervisorOptions
  private activeClient: GooseAcpClient | null = null
  private state: GooseState
  private restarts = 0
  private lastError: string | undefined
  private agentInfo: string | undefined
  private queue: Promise<void> = Promise.resolve()

  constructor(options: GooseSupervisorOptions) {
    this.options = options
    this.state = options.binary && options.pathRoot ? 'starting' : 'disabled'
  }

  start(): Promise<void> {
    return this.enqueue(this.startInner.bind(this))
  }

  stop(): Promise<void> {
    return this.enqueue(
      async function (this: GooseSupervisor) {
        this.dispose()
        if (this.state !== 'disabled') this.state = 'failed'
      }.bind(this)
    )
  }

  restart(): Promise<void> {
    return this.enqueue(
      async function (this: GooseSupervisor) {
        this.restarts += 1
        await this.startInner()
      }.bind(this)
    )
  }

  client(): GooseAcpClient | null {
    return this.activeClient
  }

  snapshot(): GooseSnapshot {
    const value: GooseSnapshot = { state: this.state, restarts: this.restarts }
    if (this.lastError) value.error = this.lastError
    if (this.agentInfo) value.agentInfo = this.agentInfo
    if (this.activeClient?.pid !== undefined) value.pid = this.activeClient.pid
    return value
  }

  private enqueue(task: () => Promise<void>): Promise<void> {
    const next = this.queue.then(task, task)
    this.queue = next.catch(function () {
      // 队列不因单次失败而断掉；失败已由 state/lastError 记录
    })
    return next
  }

  private dispose(): void {
    if (!this.activeClient) return
    try {
      this.activeClient.close()
    } catch {
      // 进程已经没了
    }
    this.activeClient = null
  }

  private async startInner(): Promise<void> {
    const options = this.options
    if (!options.binary || !options.pathRoot) {
      this.state = 'disabled'
      return
    }
    this.dispose()
    this.state = 'starting'
    this.lastError = undefined
    this.agentInfo = undefined

    const next = spawnGooseAcp({
      binary: options.binary,
      cwd: options.cwd,
      env: readGooseEnv(options.pathRoot, options.baseEnv ?? process.env),
      onStderr: options.onStderr,
      onExit: function (this: GooseSupervisor, code: number | null, reason?: string) {
        // 非主动停止时进 failed；state 已 ready 说明是运行中崩了
        if (this.state === 'ready' || this.state === 'starting') {
          this.state = 'failed'
          this.lastError = reason ?? `goose acp 退出（code=${code ?? 'null'}）`
        }
        options.onExit?.({ code, ...(reason ? { reason } : {}) })
      }.bind(this)
    })
    this.activeClient = next

    try {
      const info: InitializeResult = await next.initialize()
      this.agentInfo = info.agentInfo
        ? `${info.agentInfo.name ?? 'goose'} ${info.agentInfo.version ?? ''}`.trim()
        : undefined
      this.state = 'ready'
    } catch (error) {
      this.state = 'failed'
      this.lastError = error instanceof Error ? error.message : String(error)
      this.dispose()
    }
  }
}

export { GooseSupervisor, readGooseEnv }
export type { GooseSnapshot, GooseState, GooseSupervisorOptions }
