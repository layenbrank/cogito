/**
 * agent 域对 Tauri 的唯一依赖面：IPC 调用、事件订阅、路径与 asset URL。
 *
 * 视图 / 业务模块只经由这里，不直接 import `@tauri-apps/api/*`。
 */
import { convertFileSrc, invoke } from '@tauri-apps/api/core'
import { listen, type UnlistenFn } from '@tauri-apps/api/event'
import { homeDir, join } from '@tauri-apps/api/path'

function toAssetSrc(absolutePath: string): string {
  return convertFileSrc(absolutePath)
}

function invokeAgentCommand<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  return invoke<T>(command, args)
}

function listenAgentEvent<T>(
  channel: string,
  handler: (payload: T) => void
): Promise<UnlistenFn> {
  return listen<T>(channel, function (event) {
    handler(event.payload)
  })
}

function joinAgentPath(...parts: string[]): Promise<string> {
  return join(...parts)
}

function agentHomeDir(): Promise<string> {
  return homeDir()
}

export {
  agentHomeDir,
  invokeAgentCommand,
  joinAgentPath,
  listenAgentEvent,
  toAssetSrc
}
export type { UnlistenFn }
