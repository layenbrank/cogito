/**
 * 命中行的次级文案（大小 / 修改时间）。
 *
 * 只服务展示：文件给「大小 · 时间」；文件夹没有有意义的 size（索引里恒为 0），只给时间。
 * 抽成纯函数是为了能按固定 `now` 写断言 —— 相对时间在测试里不能读真实时钟。
 */

const MINUTE = 60_000
const HOUR = 60 * MINUTE

const SIZE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB'] as const

/** 1024 进制（与 Everything 的 KB/MB 一致），<10 时保留一位小数 */
function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < SIZE_UNITS.length - 1) {
    value /= 1024
    unit += 1
  }
  const digits = unit === 0 || value >= 10 ? 0 : 1
  // 整数不带「.0」：2048 → 2 KB，不写成 2.0 KB
  const text = value.toFixed(digits).replace(/\.0$/, '')
  return `${text} ${SIZE_UNITS[unit]}`
}

function pad(value: number): string {
  return value < 10 ? `0${value}` : String(value)
}

function isSameDay(left: Date, right: Date): boolean {
  return (
    left.getFullYear() === right.getFullYear() &&
    left.getMonth() === right.getMonth() &&
    left.getDate() === right.getDate()
  )
}

/**
 * 相对时间：一小时以内给「刚刚 / N 分钟前」，当天「今天 HH:mm」，昨天「昨天 HH:mm」，
 * 同年只给 MM-DD，跨年才带年份 —— 一行里塞得下，也不至于盯着一串时间戳。
 */
function formatModifiedAt(ms: number, now: number): string {
  const date = new Date(ms)
  const current = new Date(now)
  const diff = now - ms

  if (diff >= 0 && diff < MINUTE) return '刚刚'
  if (diff >= 0 && diff < HOUR) return `${Math.floor(diff / MINUTE)} 分钟前`

  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`
  if (isSameDay(date, current)) return `今天 ${time}`

  const yesterday = new Date(current.getFullYear(), current.getMonth(), current.getDate() - 1)
  if (isSameDay(date, yesterday)) return `昨天 ${time}`

  if (date.getFullYear() === current.getFullYear()) {
    return `${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
  }
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/** 行尾次要信息；两边都拿不到就返回空串（调用方据此不渲染） */
function formatFileMeta(
  input: { isDir: boolean; size: number; modifiedAt: number },
  now: number = Date.now()
): string {
  const size = input.isDir ? '' : formatSize(input.size)
  const when = input.modifiedAt > 0 ? formatModifiedAt(input.modifiedAt, now) : ''
  return [size, when].filter(Boolean).join(' · ')
}

export { formatFileMeta, formatModifiedAt, formatSize }
