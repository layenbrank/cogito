import { v4 as UUID } from 'uuid'
import { useState } from 'react'

import { POST_CAPTURE_OCR, type OcrBlock } from '@/apis/capture'
import type { GraphicsProps } from '@/features/capture/components/graphics'
import { reportCaught } from '@/utils/exception-report'

function joinBlocks(blocks: OcrBlock[]): string {
  return blocks
    .map(function (block) {
      return block.text
    })
    .filter(Boolean)
    .join('\n')
}

function useCaptureOcr(input: {
  sourcePath: string | null
  sourceImage: HTMLImageElement | null
  selection: { x: number; y: number; w: number; h: number } | null
  color: string
  thickness: number
  fontSize: number
  filled: boolean
  opacity: number
  annotations: GraphicsProps[]
  language: string
  onUpdateAnnotations: (next: GraphicsProps[]) => void
  commitHistory: (next: GraphicsProps[]) => void
}) {
  const [ocrText, onUpdateOcrText] = useState<string | null>(null)
  const [ocrBlocks, onUpdateOcrBlocks] = useState<OcrBlock[]>([])
  const [ocrSelected, onUpdateOcrSelected] = useState<Set<number>>(new Set())
  const [ocrBusy, onUpdateOcrBusy] = useState(false)

  async function runOcr() {
    if (!input.sourcePath || !input.sourceImage || ocrBusy) return
    onUpdateOcrBusy(true)
    onUpdateOcrText('')
    onUpdateOcrBlocks([])
    onUpdateOcrSelected(new Set())
    try {
      const scale = input.sourceImage.naturalWidth / Math.max(window.innerWidth, 1)
      const crop = input.selection
        ? {
            x: Math.round(input.selection.x * scale),
            y: Math.round(input.selection.y * scale),
            width: Math.round(input.selection.w * scale),
            height: Math.round(input.selection.h * scale)
          }
        : null
      const language = input.language && input.language !== 'auto' ? input.language : null
      const { text, blocks } = await POST_CAPTURE_OCR({ path: input.sourcePath, crop, language })
      onUpdateOcrText(text.trim() || '没有识别到文字')
      onUpdateOcrBlocks(Array.isArray(blocks) ? blocks : [])
    } catch (err) {
      reportCaught('capture.ocr', err)
      onUpdateOcrText(`取字失败：${String(err)}`)
    } finally {
      onUpdateOcrBusy(false)
    }
  }

  function toggleBlock(index: number) {
    onUpdateOcrSelected(function (prev) {
      const next = new Set(prev)
      if (next.has(index)) {
        next.delete(index)
      } else {
        next.add(index)
      }
      return next
    })
  }

  function copySelectedText(): string {
    return joinBlocks(
      ocrBlocks.filter(function (_block, index) {
        return ocrSelected.has(index)
      })
    )
  }

  function copyAllText(): string {
    return joinBlocks(ocrBlocks)
  }

  function closeOcr() {
    onUpdateOcrText(null)
    onUpdateOcrBlocks([])
    onUpdateOcrSelected(new Set())
  }

  function insertOcrText() {
    const chosen = ocrBlocks.filter(function (_block, index) {
      return ocrSelected.has(index)
    })
    const text = joinBlocks(chosen.length > 0 ? chosen : ocrBlocks).trim()
    if (!text || !input.selection) return
    const id = UUID()
    const next = input.annotations.concat([
      {
        id,
        type: 'text',
        color: input.color,
        thickness: input.thickness,
        fontSize: input.fontSize,
        filled: input.filled,
        opacity: input.opacity,
        text,
        points: [{ x: input.selection.x + 8, y: input.selection.y + 8 }]
      }
    ])
    input.onUpdateAnnotations(next)
    input.commitHistory(next)
    closeOcr()
  }

  return {
    ocrText,
    ocrBlocks,
    ocrSelected,
    ocrBusy,
    onUpdateOcrText,
    runOcr,
    toggleBlock,
    copySelectedText,
    copyAllText,
    insertOcrText,
    closeOcr
  }
}

export { useCaptureOcr }
