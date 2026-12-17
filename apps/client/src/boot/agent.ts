/**
 * Agent 运行时接线：终端生命周期、ACP 会话绑定、子任务运行器。
 *
 * 都是「装一次、活到进程结束」的订阅；失败只影响对应功能，不挡启动
 * （由 `runPlugins` 统一兜错）。
 */
import { GET_ACP_BINDINGS } from '@/features/agent/backends/local/session-binding'
import { watchSubagents } from '@/features/agent/subagent'
import { ensureToolEffects } from '@/features/agent/agent-tool-effects'
import { initializeSessionPort } from '@/features/agent/session/port'
import { syncTerminals, watchAgentTerm, watchIdleExit } from '@/features/terminal/agent-tabs.ts'

import type { Plugin } from './plugin.ts'

/** 终端：agent 跑命令时自动开面板；会话被回收时标已退出；刷新后灌回存活会话 */
const termPlugin: Plugin = {
  name: 'term',
  setup() {
    watchAgentTerm()
    watchIdleExit()
    void syncTerminals()
  }
}

const agentPlugin: Plugin = {
  name: 'agent',
  // 续流注入必须在任何 goal 挂载之前完成，因此作为阻塞插件同步执行。
  blocking: true,
  setup() {
    initializeSessionPort()
    // 会话 ↔ ACP 绑定：一次性把库里的绑定灌进内存缓存。恢复进行中回合走的是同步
    // `recallBinding`，所以要赶在用户点进会话之前完成；失败只让「刷新后恢复」失效。
    void GET_ACP_BINDINGS().then(function (count) {
      if (count > 0) console.info('[boot] ACP 绑定预载', count)
    })
    // 子任务：Rust 任务板派下来的活在这里跑（子会话、审批一律拒绝）
    void watchSubagents().catch(function (error: unknown) {
      console.warn('[boot] 子任务运行器安装失败', error)
    })
    // 工具效果目录：审批判定要同步查「这工具是不是只读」，所以提前预热
    void ensureToolEffects()
  }
}

export { agentPlugin, termPlugin }
