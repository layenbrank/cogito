/**
 * 壳模式与启动观测。
 *
 * 日志桥与异常上报都要走 Tauri 命令（`diagnostics:append` / `plugin:http|fetch`），
 * 右栏自载的嵌套壳没有任何 IPC，装了只会整片撞 ACL —— 所以先认壳，再决定装不装。
 */
import { labelChips } from '@/features/browser/chip-labels'
import { adoptShellMode, isEmbeddedShell } from '@/features/window/shell-mode'
import { bridgeLogs } from '@/lib/diagnostics/log-bridge.ts'
import { watchLongTasks } from '@/lib/perf/longtask.ts'
import { watchExceptions } from '@/utils/exception-report.ts'

import type { Plugin } from './plugin.ts'

/** 认壳模式（幂等）：渲染分支与后续插件都据此决定，必须最早调用 */
function prepareShell(): { embedded: boolean } {
  adoptShellMode()
  return { embedded: isEmbeddedShell() }
}

const diagPlugin: Plugin = {
  name: 'diag',
  blocking: true,
  setup() {
    // 顺序要紧：先把 console/onerror 送进 Rust 日志，再装异常上报 ——
    // 这样上报自身打的 warn 也会落在 logs/cogito.log 里。
    if (!isEmbeddedShell()) {
      bridgeLogs()
      watchExceptions()
    }
    labelChips()
    // 长任务观测：dev 打 warn、生产只计数（window.__cogitoPerf），必须在首屏之前装
    watchLongTasks()
  }
}

export { diagPlugin, prepareShell }
