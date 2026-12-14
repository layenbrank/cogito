/**
 * 日历工具结果 → 时间线事件。
 */

import { toTimelineWhen } from '@cogito/design/assistant/timeline-state'
import type { TimelineEvent } from '@cogito/design/assistant/timeline-state'

import { firstNumber, firstString, toRecord } from './shared'
import { parseEmbeddedJson } from './web'

const CALENDAR_LIST_KEYS = ['events', 'items', 'schedules', 'calendar', 'data', 'results'] as const

export interface CalendarEvent {
  id: string
  title: string
  startAt: number
  endAt: number
  entireDay: boolean
  notes: string
}

function findCalendarList(record: Record<string, unknown>): readonly unknown[] | null {
  for (const key of CALENDAR_LIST_KEYS) {
    const value = record[key]
    if (Array.isArray(value)) return value as readonly unknown[]
    const nested = toRecord(value)
    if (!nested) continue
    for (const inner of CALENDAR_LIST_KEYS) {
      const innerValue = nested[inner]
      if (Array.isArray(innerValue)) return innerValue as readonly unknown[]
    }
  }
  return null
}
/**
 * 日历工具结果 → 日程列表：认 `{events: [...]}` / 直接数组 / 编码过的 JSON 字符串。
 * 没有开始时刻的行整条丢掉（时间轴上没处放）；结束时刻缺省 = 开始时刻（一个瞬时点）。
 */

export function parseCalendarEvents(result: unknown): readonly CalendarEvent[] {
  const direct = Array.isArray(result) ? result : null
  const record = direct
    ? null
    : (toRecord(result) ??
      (typeof result === 'string' ? toRecord(parseEmbeddedJson(result)) : null))
  const list = direct ?? (record ? findCalendarList(record) : null)
  if (!Array.isArray(list) || list.length === 0) return []

  const events: CalendarEvent[] = []
  for (let i = 0; i < list.length; i += 1) {
    const row = toRecord(list[i])
    if (!row) continue
    const startAt = firstNumber(row, [
      'startAt',
      'start_at',
      'start',
      'from',
      'beginAt',
      'begin_at'
    ])
    if (startAt === null) continue
    events.push({
      id: firstString(row, ['id', 'key', 'uid']) ?? 'calendar-' + String(i),
      title: firstString(row, ['title', 'summary', 'name', 'subject']) ?? '',
      startAt,
      endAt: firstNumber(row, ['endAt', 'end_at', 'end', 'to', 'finishAt']) ?? startAt,
      entireDay: row.entireDay === true || row.entire_day === true || row.allDay === true,
      notes: firstString(row, ['notes', 'note', 'description', 'location', 'place']) ?? ''
    })
  }
  return events
}

/** 本地时钟 `09:02`：不用 `toLocaleTimeString`（格式化随环境变，截图和单测都对不上） */

export function toClockLabel(value: number): string {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  const pad = function (part: number): string {
    return part < 10 ? '0' + part : String(part)
  }
  return pad(date.getHours()) + ':' + pad(date.getMinutes())
}

interface TimelineLabels {
  timelineAllDay: string
  timelineUntitled: string
  timelineUntil: (clock: string) => string
}

/**
 * 日程 → 时间轴事件：左列开始时刻，说明里写「至 10:30」与备注，
 * `when` 由当前时刻判定 —— 正在进行的那场安排是唯一加粗的一条。
 */

export function toTimelineEvents(
  events: readonly CalendarEvent[],
  now: number,
  labels: TimelineLabels
): readonly TimelineEvent[] {
  return events.map(function (event, index) {
    const start = toClockLabel(event.startAt)
    const end = event.entireDay ? '' : toClockLabel(event.endAt)
    const parts: string[] = []
    if (end && end !== start) parts.push(labels.timelineUntil(end))
    if (event.notes) parts.push(event.notes)
    return {
      id: event.id || 'calendar-' + String(index),
      when: toTimelineWhen(event.startAt, event.endAt, now),
      time: event.entireDay ? labels.timelineAllDay : start,
      title: event.title || labels.timelineUntitled,
      detail: parts.join(' · ')
    }
  })
}
/** 库内检索的命中列表键名（`{mode, channels, hits: [...]}`） */
