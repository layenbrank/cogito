/**
 * 一次定时任务的**终态词汇表**：取消、超时、失败各有自己的名字。
 *
 * 为什么单独成文件：`runner.ts` 一上来就要 Tauri 事件与 ACP 连接，在 vitest 里跑不起来；
 * 而「哪种错误该重试」「哪种错误该落 cancelled 而不是 failed」恰恰是最该被测的分支。
 *
 * 与 Rust `automation_run_status::CANCELLED / TIMEOUT / SKIPPED` 和
 * `run_error_kind::*` 逐字对齐（见 `docs/decisions/automation-hardening.md`）。
 */

/** 落库的终态。`succeeded` 之外的四个都是「没跑完」，绝不允许混进成功。 */
type RunTerminalStatus = 'succeeded' | 'failed' | 'cancelled' | 'timeout' | 'skipped'

/** 非成功终态的细分原因；与 Rust `run_error_kind` 同拼写 */
type RunErrorKind =
  | 'aborted'
  | 'cancelled'
  | 'deadline'
  | 'provider'
  | 'workspace'
  | 'tool_denied'
  | 'lost'
  | 'retry_exhausted'

/** 一次运行被要求停止：`cancelled` 是用户点的，`timeout` 是墙钟到点 */
interface RunStopReason {
  kind: 'cancelled' | 'timeout'
  message: string
}

/**
 * 带终态语义的运行错误。
 *
 * 普通 `Error` 只能表达「失败了」；而我们至少要区分「用户停了」「跑太久」「供应商没就绪」，
 * 因为三者在记录页、是否重试、是否通知上完全不同。
 */
class RunFailureError extends Error {
  readonly status: Exclude<RunTerminalStatus, 'succeeded'>
  readonly errorKind: RunErrorKind | null

  constructor(
    status: Exclude<RunTerminalStatus, 'succeeded'>,
    errorKind: RunErrorKind | null,
    message: string
  ) {
    super(message)
    this.name = 'RunFailureError'
    this.status = status
    this.errorKind = errorKind
  }
}

/** 只对瞬时错误重试：工具副作用不可幂等，goal 多轮重试等于把写操作做两遍 */
const RETRYABLE_KINDS: readonly RunErrorKind[] = ['provider', 'lost']

function isRetryableKind(kind: RunErrorKind | null): boolean {
  return kind !== null && RETRYABLE_KINDS.includes(kind)
}

function findStopReason(signal: AbortSignal): RunStopReason | null {
  if (!signal.aborted) return null
  const reason: unknown = signal.reason
  if (reason && typeof reason === 'object' && 'kind' in reason) {
    const candidate = reason as { kind?: unknown; message?: unknown }
    if (candidate.kind === 'timeout') {
      return {
        kind: 'timeout',
        message:
          typeof candidate.message === 'string' && candidate.message
            ? candidate.message
            : '执行超过最长用时，已中止'
      }
    }
    if (candidate.kind === 'cancelled') {
      return {
        kind: 'cancelled',
        message:
          typeof candidate.message === 'string' && candidate.message
            ? candidate.message
            : '已被用户取消'
      }
    }
  }
  // 没有结构化 reason（比如页面卸载时的 bare abort）：按取消处理，但别丢掉「停过」这件事
  return { kind: 'cancelled', message: '执行已中止' }
}

/** 信号已停止就抛；阶段之间、goal 每轮开头都要调 */
function throwIfRunStopped(signal: AbortSignal): void {
  const stop = findStopReason(signal)
  if (!stop) return
  throw new RunFailureError(stop.kind, stop.kind === 'timeout' ? 'deadline' : 'cancelled', stop.message)
}

interface RunFailure {
  status: Exclude<RunTerminalStatus, 'succeeded'>
  errorKind: RunErrorKind | null
  message: string
}

/** 任何异常 → 可落库的终态。未识别的错误归 failed 且不编造 errorKind */
function classifyRunError(error: unknown): RunFailure {
  if (error instanceof RunFailureError) {
    return { status: error.status, errorKind: error.errorKind, message: error.message }
  }
  const message = error instanceof Error ? error.message : String(error)
  return { status: 'failed', errorKind: null, message }
}

/** 重试耗尽：把最后一次的真实原因带上，而不是只说「重试失败」 */
function toRetryExhausted(last: RunFailure, attempts: number): RunFailure {
  return {
    status: last.status === 'cancelled' || last.status === 'timeout' ? last.status : 'failed',
    errorKind: last.status === 'failed' ? 'retry_exhausted' : last.errorKind,
    message: `连续 ${attempts} 次尝试都没跑完：${last.message}`
  }
}

export {
  RETRYABLE_KINDS,
  RunFailureError,
  classifyRunError,
  findStopReason,
  isRetryableKind,
  throwIfRunStopped,
  toRetryExhausted
}
export type { RunErrorKind, RunFailure, RunStopReason, RunTerminalStatus }
