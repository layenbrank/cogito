/**
 * 工具卡用到的 Tauri 命令。视图只调这里，不直接 `invoke`。
 */
import { invoke } from '@tauri-apps/api/core'

import { CHANNELS } from '@/shared/ipc/channels'

async function fetchLineDiff<T>(oldText: string, newText: string): Promise<T> {
  return invoke<T>(CHANNELS.AGENT_TOOL.LINE_DIFF, {
    params: { oldText, newText }
  })
}

export { fetchLineDiff }
