import { useState } from 'react'
import { invoke } from '@tauri-apps/api/core'

import { CHANNELS } from '@/shared/ipc/channels'
import { fetchImageFromPath } from '@/apis/capture'
import { POST_CAPTURE_PNG, copyImage, pinTexture } from '@/features/capture/clipboard'
import { reportCaught } from '@/utils/exception-report'

type LongState = 'idle' | 'collecting' | 'stitching' | 'done'

/** 转 data URL 时画布的最大像素数（~40MP）：超出按比例降采样，避免超大长图 OOM */
const MAX_CANVAS_PIXELS = 40_000_000

/** 磁盘 PNG → data URL（按需降采样重绘，防超大长图内存爆炸） */
async function fileToDataUrl(path: string): Promise<string> {
  const img = await fetchImageFromPath(path)
  const pixels = img.naturalWidth * img.naturalHeight
  const ratio = pixels > MAX_CANVAS_PIXELS ? Math.sqrt(MAX_CANVAS_PIXELS / pixels) : 1
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(img.naturalWidth * ratio))
  canvas.height = Math.max(1, Math.round(img.naturalHeight * ratio))
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('canvas 2d 上下文不可用')
  ctx.imageSmoothingEnabled = true
  ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height)
  return canvas.toDataURL('image/png')
}

function useCaptureLong(input: {
  selection: { x: number; y: number; w: number; h: number } | null
  sourceImage: HTMLImageElement | null
  onTexture?: (input: { src: string; w: number; h: number }) => void
  onExit?: () => void
}) {
  const [state, setState] = useState<LongState>('idle')
  const [frames, setFrames] = useState<string[]>([])
  const [error, setError] = useState<string | null>(null)
  const [result, setResult] = useState<{ path: string; dataUrl: string } | null>(null)

  function toPhysicalRect() {
    if (!input.selection || !input.sourceImage) return null
    const scale = input.sourceImage.naturalWidth / Math.max(window.innerWidth, 1)
    return {
      x: Math.round(input.selection.x * scale),
      y: Math.round(input.selection.y * scale),
      width: Math.round(input.selection.w * scale),
      height: Math.round(input.selection.h * scale)
    }
  }

  async function start() {
    const rect = toPhysicalRect()
    if (!rect) return
    setFrames([])
    setResult(null)
    setError(null)
    setState('collecting')
    try {
      await invoke(CHANNELS.CAPTURE.LONG_COLLECT)
      const shot = await invoke<{ path: string }>(CHANNELS.CAPTURE.LONG_FRAME, {
        params: { rect }
      })
      setFrames([shot.path])
    } catch (err) {
      reportCaught('capture.long.start', err)
      setError(String(err))
      await cancel()
    }
  }

  async function grabFrame() {
    const rect = toPhysicalRect()
    if (!rect) return
    try {
      const shot = await invoke<{ path: string }>(CHANNELS.CAPTURE.LONG_FRAME, {
        params: { rect }
      })
      setFrames(function (prev) {
        return prev.concat([shot.path])
      })
    } catch (err) {
      reportCaught('capture.long.frame', err)
      setError(String(err))
    }
  }

  async function finish() {
    if (frames.length < 2) return
    setState('stitching')
    try {
      const shot = await invoke<{ path: string }>(CHANNELS.CAPTURE.STITCH, {
        params: { frames }
      })
      await invoke(CHANNELS.CAPTURE.LONG_FINISH)
      const dataUrl = await fileToDataUrl(shot.path)
      setResult({ path: shot.path, dataUrl })
      setState('done')
    } catch (err) {
      reportCaught('capture.long.finish', err)
      setError(String(err))
      await invoke(CHANNELS.CAPTURE.LONG_FINISH).catch(function () {})
      setState('collecting')
    }
  }

  async function cancel() {
    await invoke(CHANNELS.CAPTURE.LONG_FINISH).catch(function () {})
    setState('idle')
    setFrames([])
    setResult(null)
    setError(null)
  }

  async function copyResult() {
    if (!result) return
    await copyImage(result.dataUrl)
  }

  async function saveResult() {
    if (!result) return
    const path = await POST_CAPTURE_PNG(result.dataUrl)
    if (path) input.onExit?.()
  }

  async function pinResult() {
    if (!result) return
    const pinned = await pinTexture(result.dataUrl)
    input.onTexture?.({ src: pinned.filePath, w: pinned.w, h: pinned.h })
    input.onExit?.()
  }

  return {
    state,
    frames,
    error,
    result,
    start,
    grabFrame,
    finish,
    cancel,
    copyResult,
    saveResult,
    pinResult
  }
}

export { useCaptureLong }
export type { LongState }
