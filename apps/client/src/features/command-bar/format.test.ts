import { describe, expect, it } from 'vitest'

import { formatFileMeta, formatModifiedAt, formatSize } from '@/features/command-bar/format'

describe('command bar format', function () {
  it('文件大小按 1024 进制，<10 保留一位小数', function () {
    expect(formatSize(0)).toBe('0 B')
    expect(formatSize(512)).toBe('512 B')
    expect(formatSize(1536)).toBe('1.5 KB')
    expect(formatSize(1024 * 12)).toBe('12 KB')
    expect(formatSize(1024 * 1024 * 3.4)).toBe('3.4 MB')
  })

  it('修改时间按远近换刻度', function () {
    const now = new Date(2026, 11, 5, 14, 30, 0).getTime()

    expect(formatModifiedAt(now - 20_000, now)).toBe('刚刚')
    expect(formatModifiedAt(now - 8 * 60_000, now)).toBe('8 分钟前')
    expect(formatModifiedAt(new Date(2026, 11, 5, 9, 5).getTime(), now)).toBe('今天 09:05')
    expect(formatModifiedAt(new Date(2026, 11, 4, 22, 0).getTime(), now)).toBe('昨天 22:00')
    expect(formatModifiedAt(new Date(2026, 10, 20, 8, 0).getTime(), now)).toBe('11-20')
    expect(formatModifiedAt(new Date(2024, 2, 1, 8, 0).getTime(), now)).toBe('2024-03-01')
  })

  it('文件给「大小 · 时间」，文件夹只给时间', function () {
    const now = new Date(2026, 11, 5, 14, 30, 0).getTime()
    const modifiedAt = new Date(2026, 11, 5, 13, 0).getTime()

    expect(formatFileMeta({ isDir: false, size: 2048, modifiedAt }, now)).toBe('2 KB · 今天 13:00')
    expect(formatFileMeta({ isDir: true, size: 0, modifiedAt }, now)).toBe('今天 13:00')
    expect(formatFileMeta({ isDir: false, size: 0, modifiedAt: 0 }, now)).toBe('0 B')
  })
})
