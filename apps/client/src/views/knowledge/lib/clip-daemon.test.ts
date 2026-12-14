/**
 * Clip 健康检查地址必须跟着真实端口走：正式包 19828、隔离 dev 19829。
 * 锁住这条是因为旧实现取到了 Rust 返回的 port 却仍用常量拼 URL。
 */
import { describe, expect, it } from 'vitest'

import { toReadClipHealthURLs } from '@/views/knowledge/lib/clip-daemon.ts'

describe('toReadClipHealthURLs', function () {
  it('用传入的真实端口（隔离 dev 是 19829）', function () {
    expect(toReadClipHealthURLs(19829)).toEqual({
      clip: 'http://127.0.0.1:19829/health',
      api: 'http://127.0.0.1:19829/api/v1/health'
    })
  })

  it('拿不到合法端口时回落到正式包端口', function () {
    expect(toReadClipHealthURLs(0).clip).toBe('http://127.0.0.1:19828/health')
    expect(toReadClipHealthURLs(Number.NaN).api).toBe(
      'http://127.0.0.1:19828/api/v1/health'
    )
    expect(toReadClipHealthURLs(70_000).clip).toBe('http://127.0.0.1:19828/health')
  })
})
