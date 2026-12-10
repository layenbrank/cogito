/**
 * 本地绝对路径 → webview 可加载的 asset URL。
 */
import { convertFileSrc } from '@tauri-apps/api/core'

function toAssetSrc(absolutePath: string): string {
  return convertFileSrc(absolutePath)
}

export { toAssetSrc }
