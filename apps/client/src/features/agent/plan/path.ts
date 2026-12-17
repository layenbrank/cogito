/**
 * 工作区根 + 相对路径。计划文件轮询只需要这一次拼接。
 */
import { joinAgentPath } from '@/features/agent/transport/tauri'

async function joinWorkspaceFile(root: string, relative: string): Promise<string> {
  return joinAgentPath(root, relative)
}

export { joinWorkspaceFile }
