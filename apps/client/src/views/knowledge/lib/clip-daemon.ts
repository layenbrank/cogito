/**
 * Clip 守护状态：轮询本机 Wiki HTTP 的 `/health`。
 *
 * 端口不写死：正式包绑 19828、隔离 dev 实例绑 19829，真实值由 Rust
 * `wiki_http_status` 给出。旧实现先取到 port 却仍用常量拼 URL，隔离实例永远显示「未运行」。
 */
import { invoke } from '@tauri-apps/api/core'

import { KNOWLEDGE_CLIP_PORT } from '@/features/knowledge-clip/server.ts'

function toReadClipHealthURLs(port: number): { clip: string; api: string } {
  const safe = Number.isInteger(port) && port > 0 && port <= 65_535 ? port : KNOWLEDGE_CLIP_PORT
  return {
    clip: `http://127.0.0.1:${safe}/health`,
    api: `http://127.0.0.1:${safe}/api/v1/health`
  }
}

interface ClipDaemonStatus {
  running: boolean
  port: number
  clipCount: number
  lastClipAt: number
  apiOk: boolean
  detail?: string
}

async function fetchClipDaemonStatus(): Promise<ClipDaemonStatus> {
  let port = KNOWLEDGE_CLIP_PORT
  try {
    const rust = await invoke<{
      running?: boolean
      port?: number
    }>('wiki_http_status')
    if (typeof rust?.port === 'number') port = rust.port
    if (rust && typeof rust === 'object' && rust.running === false) {
      return {
        running: false,
        port,
        clipCount: 0,
        lastClipAt: 0,
        apiOk: false,
        detail: '本机 HTTP 未绑定'
      }
    }
  } catch (error) {
    console.warn('[clip-daemon] wiki_http_status failed', error)
  }

  const urls = toReadClipHealthURLs(port)
  try {
    const response = await fetch(urls.clip, { method: 'GET' })
    if (!response.ok) {
      return {
        running: false,
        port,
        clipCount: 0,
        lastClipAt: 0,
        apiOk: false,
        detail: `health HTTP ${response.status}`
      }
    }
    const json = (await response.json()) as {
      clipCount?: number
      lastClipAt?: number
      port?: number
    }
    const reportedPort =
      typeof json.port === 'number' && json.port > 0 ? json.port : port
    let apiOk = false
    try {
      const api = await fetch(toReadClipHealthURLs(reportedPort).api)
      apiOk = api.ok
    } catch (apiError) {
      console.warn('[clip-daemon] api health failed', apiError)
    }
    return {
      running: true,
      port: reportedPort,
      clipCount: Number(json.clipCount) || 0,
      lastClipAt: Number(json.lastClipAt) || 0,
      apiOk
    }
  } catch (error) {
    console.warn('[clip-daemon] health failed', error)
    return {
      running: false,
      port,
      clipCount: 0,
      lastClipAt: 0,
      apiOk: false,
      detail: error instanceof Error ? error.message : String(error)
    }
  }
}

export { fetchClipDaemonStatus, toReadClipHealthURLs }
export type { ClipDaemonStatus }
