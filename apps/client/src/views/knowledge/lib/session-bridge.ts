interface KnowledgeSessionBridge {
  flush: () => Promise<boolean>
  open: (path: string) => Promise<boolean>
}

let bridge: KnowledgeSessionBridge | null = null

function rememberSessionBridge(next: KnowledgeSessionBridge | null): void {
  bridge = next
}

/** 供不能静态依赖 editor/session 的 store 使用：先落盘当前笔记 */
async function flushActiveDocument(): Promise<boolean> {
  if (!bridge) return true
  try {
    return await bridge.flush()
  } catch (error) {
    console.warn('[knowledge] flush before switch failed', error)
    return false
  }
}

/** 供空间切换恢复上次文档使用 */
async function openKnowledgePath(path: string): Promise<boolean> {
  if (!bridge) return false
  try {
    return await bridge.open(path)
  } catch (error) {
    console.warn('[knowledge] open path bridge failed', error)
    return false
  }
}

export { flushActiveDocument, openKnowledgePath, rememberSessionBridge }
export type { KnowledgeSessionBridge }
