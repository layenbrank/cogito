/**
 * 锁住 `inFrame` 的核心拼接规则：
 *
 * `frame.evaluate(函数字面量字符串, arg)` 在 Playwright 里走「表达式模式」，arg 不会
 * 传进去、函数也不会被调用 —— 这正是 read 全线静默返回空的根因。改成
 * `(fn)(JSON.stringify(arg))` 的立即调用表达式后必须保持这个形态。
 */

import { describe, expect, it } from 'vitest'

import { buildImmediateCallExpression, toFrameArg } from '@/browser/page-tools'

describe('toFrameArg', function () {
  it("原样识别 'all'", function () {
    expect(toFrameArg('all')).toBe('all')
  })

  it('数字与数字字符串都收成整数', function () {
    expect(toFrameArg(3)).toBe(3)
    expect(toFrameArg('2')).toBe(2)
    expect(toFrameArg(2.9)).toBe(2)
  })

  it('省略 / 空串 / 非法值都当作「没指定」', function () {
    expect(toFrameArg(undefined)).toBeUndefined()
    expect(toFrameArg(null)).toBeUndefined()
    expect(toFrameArg('')).toBeUndefined()
    expect(toFrameArg('  ')).toBeUndefined()
    expect(toFrameArg('frame-1')).toBeUndefined()
  })
})

describe('buildImmediateCallExpression', function () {
  it('函数字面量与参数拼成「立即调用」形态', function () {
    expect(buildImmediateCallExpression('(x) => x + 1', 41)).toBe('((x) => x + 1)(41)')
  })

  it('参数走 JSON 转义：选择器里的引号/方括号/井号原样保留', function () {
    const selector = 'input[name="q"] #x'
    expect(buildImmediateCallExpression('(s) => s', selector)).toBe(
      `((s) => s)(${JSON.stringify(selector)})`
    )
  })

  it('undefined 参数落成 null（保证可 JSON 序列化）', function () {
    expect(buildImmediateCallExpression('() => 1', undefined)).toBe('(() => 1)(null)')
  })
})
