import { describe, expect, it } from 'vitest'

import { classifyUpstreamText, FAILURE_COPY, RUN_FAILURE_CODES, isRunFailureCode } from './index'

describe('失败归因词表', function () {
  it('取消不是失败', function () {
    expect(classifyUpstreamText('run aborted')).toBe('cancelled')
    expect(classifyUpstreamText('用户已停止这一轮')).toBe('cancelled')
  })

  it('ACP 空闲超时优先于连接中断', function () {
    expect(classifyUpstreamText('ACP session/prompt 超时')).toBe('timeout')
    expect(classifyUpstreamText('ACP session/prompt timed out')).toBe('timeout')
  })

  it('连接 / 侧车问题', function () {
    for (const message of [
      'Active session disposed',
      'Connection closed',
      'connect ECONNREFUSED 127.0.0.1:51562',
      'goose 未就绪（/health 的 goose 字段可查状态）'
    ]) {
      expect(classifyUpstreamText(message)).toBe('connection')
    }
  })

  it('文件系统错误码算工具错误，不算授权拒绝', function () {
    expect(classifyUpstreamText('EACCES: permission denied, open D:/x')).toBe('tool')
    expect(classifyUpstreamText('tool execution failed: ENOTDIR')).toBe('tool')
  })

  it('授权拒绝', function () {
    expect(classifyUpstreamText('tool is not allowed by policy (never_allow)')).toBe('permission')
    expect(classifyUpstreamText('用户拒绝了这次工具调用')).toBe('permission')
  })

  it('模型 / 网关错误优先于 tool 字样', function () {
    expect(classifyUpstreamText('provider 未配置')).toBe('provider')
    expect(classifyUpstreamText('Upstream 429 rate limit exceeded')).toBe('provider')
    expect(classifyUpstreamText('context length exceeded')).toBe('provider')
  })

  it('认不出来就说不知道', function () {
    expect(classifyUpstreamText('')).toBe('unknown')
    expect(classifyUpstreamText(undefined)).toBe('unknown')
    expect(classifyUpstreamText('某种本地化过的说法')).toBe('unknown')
  })

  it('每个可归因 code 都有文案', function () {
    for (const code of RUN_FAILURE_CODES) {
      expect(FAILURE_COPY[code].label.length).toBeGreaterThan(0)
      expect(FAILURE_COPY[code].hint.length).toBeGreaterThan(0)
      expect(isRunFailureCode(code)).toBe(true)
    }
  })
})
