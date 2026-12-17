/**
 * goose `permission.yaml` 的重置（备份后删除，goose 会按空表重建）。
 *
 * 唯一写口在 agentd：Rust 只调用内部 API，不再直接删/写这个文件。
 * 重置后由调用方（`main.ts`）重启内层 goose —— `PermissionManager` 在进程内缓存整张表，
 * 删文件对已跑起来的进程无效；重启后会话 id 失效，下一轮重开会重新同步 hard-deny。
 */

import { existsSync, renameSync } from 'node:fs'
import path from 'node:path'

const PERMISSION_FILE = 'permission.yaml'

/** 备份并删除 `permission.yaml`；文件不存在或未配置根时返回 `null`。 */
function resetPermissionsFile(goosePathRoot: string | null, nowMs = Date.now()): string | null {
  if (!goosePathRoot) return null
  const file = path.join(goosePathRoot, 'config', PERMISSION_FILE)
  if (!existsSync(file)) return null
  const backup = path.join(path.dirname(file), `${PERMISSION_FILE}.bak-${Math.floor(nowMs / 1000)}`)
  renameSync(file, backup)
  return backup
}

export { PERMISSION_FILE, resetPermissionsFile }
