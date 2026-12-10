/**
 * 工作区根 + 相对路径。计划文件轮询只需要这一次拼接。
 */
import { join } from '@tauri-apps/api/path'

async function joinWorkspaceFile(root: string, relative: string): Promise<string> {
  return join(root, relative)
}

export { joinWorkspaceFile }
