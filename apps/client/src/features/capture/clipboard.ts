import { writeImage, writeText } from '@tauri-apps/plugin-clipboard-manager'

import { POST_ASSETS } from '@/apis/album'
import { POST_CAPTURE_PIN_TEXTURE, POST_CAPTURE_SAVE_PNG } from '@/apis/capture'

/** 将文本写入系统剪贴板 */
export async function copyText(text: string): Promise<void> {
  await writeText(text)
}

/** 将 data URL 图片写入系统剪贴板（PNG） */
export async function copyImage(dataUrl: string): Promise<void> {
  const bytes = dataUrlToBytes(dataUrl)
  await writeImage(bytes)
}

/**
 * 把截图保存为 textures 目录下的 PNG 并注册到 asset 表，
 * 返回 { filePath, w, h } 供磁贴消费。
 * w/h 使用逻辑像素（natural / dpr），与屏幕 1:1，避免强行压到 480 后再放大发糊。
 *
 * 落盘改由 Rust（`capture:pinTexture`）执行：收 `fs:scope` 之后渲染进程不该再有
 * 任意路径写盘能力，AppLocalData/textures 也不例外。
 */
export async function pinTexture(
  dataUrl: string
): Promise<{ filePath: string; w: number; h: number; assetID: string | null }> {
  const naturalSize = await new Promise<{ w: number; h: number }>(function (resolve, reject) {
    const img = new Image()
    img.onload = function () {
      resolve({ w: img.naturalWidth, h: img.naturalHeight })
    }
    img.onerror = reject
    img.src = dataUrl
  })

  const dpr = Math.max(1, window.devicePixelRatio || 1)
  // 显示尺寸 = 截图像素 / DPR，与桌面同逻辑分辨率；PNG 本身保持全分辨率
  const w = Math.max(48, Math.round(naturalSize.w / dpr))
  const h = Math.max(48, Math.round(naturalSize.h / dpr))

  const filePath = await POST_CAPTURE_PIN_TEXTURE(dataUrl)
  const fileName = filePath.replace(/\\/g, '/').split('/').pop() || filePath

  const inserted = await POST_ASSETS<{ id: string }[]>({
      filePath,
      fileName,
      mime: 'image/png',
      kind: 'image',
      hash: null,
      sha: null,
      size: null,
      index: null,
      extension: '',
      metadata: null,
      status: null,
      deviceID: null,
      archivedAt: null,
      tenantID: null
    })
  // 拿到 assetID 后贴图才能走 thumb 原图协议（分块 + 解码限流）
  const assetID = inserted?.[0]?.id ?? null

  return { filePath, w, h, assetID }
}

/* ─── internal helpers ─── */

/** 弹出系统保存对话框，将裁剪+标注后的 PNG 写入用户选择的路径（Rust 侧落盘） */
export async function POST_CAPTURE_PNG(dataUrl: string): Promise<string | null> {
  return POST_CAPTURE_SAVE_PNG(dataUrl, `screenshot-${formatTimestamp(new Date())}.png`)
}

function dataUrlToBytes(dataUrl: string): Uint8Array {
  const base64 = dataUrl.replace(/^data:image\/\w+;base64,/, '')
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

function formatTimestamp(d: Date): string {
  const pad = function (n: number) {
    return String(n).padStart(2, '0')
  }
  return (
    `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}` +
    `-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
  )
}
