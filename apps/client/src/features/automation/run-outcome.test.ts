import { describe, expect, it } from 'vitest'

import {
  RunFailureError,
  classifyRunError,
  findStopReason,
  isRetryableKind,
  throwIfRunStopped,
  toRetryExhausted
} from '@/features/automation/run-outcome'

function abortedWith(reason: unknown): AbortSignal {
  const controller = new AbortController()
  controller.abort(reason)
  return controller.signal
}

describe('run-outcome', () => {
  it('保留结构化终态，而不是一律 failed', () => {
    const failure = classifyRunError(new RunFailureError('timeout', 'deadline', '超时'))
    expect(failure.status).toBe('timeout')
    expect(failure.errorKind).toBe('deadline')
    expect(failure.message).toBe('超时')
  })

  it('未识别的异常只落 failed，不编造原因', () => {
    const failure = classifyRunError(new Error('boom'))
    expect(failure.status).toBe('failed')
    expect(failure.errorKind).toBeNull()
    expect(failure.message).toBe('boom')
  })

  it('只对瞬时错误重试', () => {
    expect(isRetryableKind('provider')).toBe(true)
    expect(isRetryableKind('lost')).toBe(true)
    // 取消 / 超时 / 越界都不能靠重试「再来一遍」：前者是用户的决定，后者会重复副作用
    expect(isRetryableKind('cancelled')).toBe(false)
    expect(isRetryableKind('deadline')).toBe(false)
    expect(isRetryableKind('tool_denied')).toBe(false)
    expect(isRetryableKind(null)).toBe(false)
  })

  it('读取停止原因：超时与取消分开', () => {
    expect(findStopReason(abortedWith({ kind: 'timeout', message: '到点' }))).toEqual({
      kind: 'timeout',
      message: '到点'
    })
    expect(findStopReason(abortedWith({ kind: 'cancelled' }))).toEqual({
      kind: 'cancelled',
      message: '已被用户取消'
    })
  })

  it('没有结构化 reason 的 bare abort 也按「停过」处理', () => {
    const stop = findStopReason(abortedWith(undefined))
    expect(stop?.kind).toBe('cancelled')
  })

  it('未停止时 throwIfRunStopped 不抛', () => {
    const controller = new AbortController()
    expect(function () {
      throwIfRunStopped(controller.signal)
    }).not.toThrow()
  })

  it('停止后抛出带终态的错误', () => {
    const signal = abortedWith({ kind: 'timeout', message: '到点' })
    expect(function () {
      throwIfRunStopped(signal)
    }).toThrowError(RunFailureError)
  })
  it('重试耗尽保留真实原因，且不改取消/超时的终态', () => {
    const exhausted = toRetryExhausted(
      { status: 'failed', errorKind: 'provider', message: '供应商没就绪' },
      3
    )
    expect(exhausted.status).toBe('failed')
    expect(exhausted.errorKind).toBe('retry_exhausted')
    expect(exhausted.message).toContain('供应商没就绪')

    const cancelled = toRetryExhausted(
      { status: 'cancelled', errorKind: 'cancelled', message: '用户停了' },
      2
    )
    expect(cancelled.status).toBe('cancelled')
    expect(cancelled.errorKind).toBe('cancelled')
  })
})
