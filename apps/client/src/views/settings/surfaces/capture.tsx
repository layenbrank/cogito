import { Switch } from '@cogito/design/components/switch'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@cogito/design/components/select'
import { useEffect, useMemo } from 'react'
import { toast } from 'sonner'

import {
  buildCaptureByteSeries,
  buildUsageShare,
  findCaptureUsage
} from '@/features/capture/model/usage'
import { UsageMeter } from '@/features/capture/model/usage-meter'
import { DETECT_ELEMENT, DETECT_OFF, DETECT_WINDOW, useSettingsStore } from '@/stores/setting'
import type { Setting } from '@/stores/setting'
import { useGalleryStore } from '@/stores/gallery'
import { CaptureUsageCharts } from '@/views/settings/surfaces/capture-usage-charts.tsx'
import {
  SURFACE_STACK,
  SettingsRow,
  SettingsSection
} from '@/views/settings/surfaces/section.tsx'
import { findCaptureHistory } from '@/views/gallery/model/media'

const FIELD =
  'h-7 w-16 rounded-md border border-input bg-background px-2 text-center text-xs tabular-nums shadow-xs'

const OCR_LANGUAGE_OPTIONS = [
  { label: '自动', value: 'auto' },
  { label: '简体中文', value: 'chi_sim' },
  { label: '英文', value: 'eng' }
]

function parsePositiveInt(raw: string, fallback: number): number {
  const next = Number.parseInt(raw, 10)
  if (!Number.isFinite(next) || next < 0) return fallback
  return next
}

function CompactNumber(props: {
  value: number
  ariaLabel: string
  onCommit: (raw: string) => void
  suffix?: string
}) {
  return (
    <div className="flex items-center gap-1.5">
      <input
        className={FIELD}
        type="text"
        inputMode="numeric"
        defaultValue={String(props.value)}
        key={`${props.ariaLabel}-${props.value}`}
        aria-label={props.ariaLabel}
        onBlur={function (event) {
          if (event.target.value === String(props.value)) return
          props.onCommit(event.target.value)
        }}
        onKeyDown={function (event) {
          if (event.key !== 'Enter') return
          ;(event.target as HTMLInputElement).blur()
        }}
      />
      {props.suffix ? (
        <span className="text-xs text-muted-foreground">{props.suffix}</span>
      ) : null}
    </div>
  )
}

function CaptureSurface() {
  const capture = useSettingsStore(function (state) {
    return state.settings.capture
  })
  const toUpdate = useSettingsStore(function (state) {
    return state.toUpdate
  })
  const medias = useGalleryStore(function (state) {
    return state.medias
  })
  const toReadMedias = useGalleryStore(function (state) {
    return state.toReadMedias
  })

  useEffect(function () {
    void toReadMedias({ skipHydrate: true })
  }, [toReadMedias])

  const history = useMemo(
    function () {
      return findCaptureHistory(medias)
    },
    [medias]
  )

  const usage = useMemo(
    function () {
      return findCaptureUsage(history)
    },
    [history]
  )

  const screenshotTrend = useMemo(
    function () {
      return buildCaptureByteSeries(history, 'screenshot')
    },
    [history]
  )

  const recordingTrend = useMemo(
    function () {
      return buildCaptureByteSeries(history, 'recording')
    },
    [history]
  )

  const screenshotShare = useMemo(
    function () {
      return buildUsageShare(usage.screenshot.bytes, capture.retention.screenshot.maxBytes)
    },
    [usage.screenshot.bytes, capture.retention.screenshot.maxBytes]
  )

  const recordingShare = useMemo(
    function () {
      return buildUsageShare(usage.recording.bytes, capture.retention.recording.maxBytes)
    },
    [usage.recording.bytes, capture.retention.recording.maxBytes]
  )

  async function onDetectChange(next: Setting.CaptureDetect) {
    try {
      await toUpdate('capture', { detect: next })
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error)
      toast.error(`窗口检测设置失败：${text}`)
    }
  }

  async function onRetentionEnabled(checked: boolean) {
    try {
      await toUpdate('capture', { isRetentionEnabled: checked })
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error)
      toast.error(`自动清理设置失败：${text}`)
    }
  }

  async function onOcrLanguageChange(value: string | null) {
    if (!value) return
    try {
      await toUpdate('capture', { ocrLanguage: value })
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error)
      toast.error(`取字语言设置失败：${text}`)
    }
  }

  async function onPolicyChange(
    kind: 'screenshot' | 'recording',
    field: 'days' | 'count' | 'maxBytes',
    raw: string,
    unit: 'raw' | 'mb' | 'gb' = 'raw'
  ) {
    const current = capture.retention[kind]
    let nextValue = current[field]
    if (field === 'maxBytes') {
      const amount = parsePositiveInt(
        raw,
        unit === 'gb'
          ? Math.round(current.maxBytes / (1024 * 1024 * 1024))
          : Math.round(current.maxBytes / (1024 * 1024))
      )
      nextValue =
        unit === 'gb' ? amount * 1024 * 1024 * 1024 : amount * 1024 * 1024
    } else {
      nextValue = parsePositiveInt(raw, current[field])
    }
    try {
      await toUpdate('capture', {
        retention: {
          ...capture.retention,
          [kind]: { ...current, [field]: nextValue }
        }
      })
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error)
      toast.error(`保留策略保存失败：${text}`)
    }
  }

  const screenshot = capture.retention.screenshot
  const recording = capture.retention.recording
  const screenshotMb = Math.round(screenshot.maxBytes / (1024 * 1024))
  const recordingGb = Math.round(recording.maxBytes / (1024 * 1024 * 1024))

  return (
    <div className={SURFACE_STACK}>
      <SettingsSection title="截屏检测">
        <SettingsRow
          label="窗口检测"
          hint="悬停吸附窗口">
          <Switch
            checked={capture.detect !== DETECT_OFF}
            onCheckedChange={function (checked) {
              void onDetectChange(checked ? DETECT_WINDOW : DETECT_OFF)
            }}
          />
        </SettingsRow>
        <SettingsRow
          label="元素检测"
          hint="吸附界面元素">
          <Switch
            checked={capture.detect === DETECT_ELEMENT}
            disabled={capture.detect === DETECT_OFF}
            onCheckedChange={function (checked) {
              void onDetectChange(checked ? DETECT_ELEMENT : DETECT_WINDOW)
            }}
          />
        </SettingsRow>
      </SettingsSection>

      <SettingsSection title="取字（OCR）">
        <SettingsRow
          label="识别语言"
          hint="自动由引擎判断">
          <Select
            items={OCR_LANGUAGE_OPTIONS}
            value={capture.ocrLanguage}
            onValueChange={function (value) {
              void onOcrLanguageChange(value)
            }}>
            <SelectTrigger
              className="w-40"
              aria-label="取字识别语言">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {OCR_LANGUAGE_OPTIONS.map(function (option) {
                return (
                  <SelectItem
                    key={option.value}
                    value={option.value}>
                    {option.label}
                  </SelectItem>
                )
              })}
            </SelectContent>
          </Select>
        </SettingsRow>
      </SettingsSection>

      <SettingsSection title="自动清理">
        <SettingsRow
          label="启用清理"
          hint="只清未保存项">
          <Switch
            checked={capture.isRetentionEnabled}
            onCheckedChange={function (checked) {
              void onRetentionEnabled(checked)
            }}
          />
        </SettingsRow>
        <div className="grid gap-2 py-1 sm:grid-cols-2">
          <UsageMeter
            label="截屏占用"
            used={usage.screenshot.bytes}
            max={screenshot.maxBytes}
            count={usage.screenshot.count}
            maxCount={screenshot.count}
            unitLabel="张"
            points={screenshotTrend}
          />
          <UsageMeter
            label="录屏占用"
            used={usage.recording.bytes}
            max={recording.maxBytes}
            count={usage.recording.count}
            maxCount={recording.count}
            unitLabel="个"
            points={recordingTrend}
          />
        </div>
        <CaptureUsageCharts
          screenshotTrend={screenshotTrend}
          recordingTrend={recordingTrend}
          screenshotShare={screenshotShare}
          recordingShare={recordingShare}
          isEmptyScreenshot={usage.screenshot.bytes === 0}
          isEmptyRecording={usage.recording.bytes === 0}
        />
      </SettingsSection>

      <SettingsSection title="截屏保留">
        <SettingsRow label="天数">
          <CompactNumber
            value={screenshot.days}
            ariaLabel="截屏保留天数"
            onCommit={function (raw) {
              void onPolicyChange('screenshot', 'days', raw)
            }}
          />
        </SettingsRow>
        <SettingsRow label="数量">
          <CompactNumber
            value={screenshot.count}
            ariaLabel="截屏保留数量"
            onCommit={function (raw) {
              void onPolicyChange('screenshot', 'count', raw)
            }}
          />
        </SettingsRow>
        <SettingsRow label="容量">
          <CompactNumber
            value={screenshotMb}
            ariaLabel="截屏保留容量（MB）"
            suffix="MB"
            onCommit={function (raw) {
              void onPolicyChange('screenshot', 'maxBytes', raw, 'mb')
            }}
          />
        </SettingsRow>
      </SettingsSection>

      <SettingsSection title="录屏保留">
        <SettingsRow label="天数">
          <CompactNumber
            value={recording.days}
            ariaLabel="录屏保留天数"
            onCommit={function (raw) {
              void onPolicyChange('recording', 'days', raw)
            }}
          />
        </SettingsRow>
        <SettingsRow label="数量">
          <CompactNumber
            value={recording.count}
            ariaLabel="录屏保留数量"
            onCommit={function (raw) {
              void onPolicyChange('recording', 'count', raw)
            }}
          />
        </SettingsRow>
        <SettingsRow label="容量">
          <CompactNumber
            value={recordingGb}
            ariaLabel="录屏保留容量（GB）"
            suffix="GB"
            onCommit={function (raw) {
              void onPolicyChange('recording', 'maxBytes', raw, 'gb')
            }}
          />
        </SettingsRow>
      </SettingsSection>
    </div>
  )
}

export default CaptureSurface
