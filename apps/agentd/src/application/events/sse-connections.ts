/**
 * 长驻 SSE 连接的登记。
 *
 * ## 为什么必须有
 *
 * `/threads/:id/events` 是**不结束**的响应：`server.close()` 会等所有连接结束才回调，
 * 不主动断开的话 agentd 关不掉（Tauri 侧只能杀进程，留下 -wal 文件）。
 *
 * ## 为什么单独一层
 *
 * 关停顺序（先断 SSE → 再停目标循环 → 再中止图）属于生命周期，跟 HTTP 路由无关；
 * Phase 3 的 `bootstrap/lifecycle` 要按顺序登记资源，这里提供一个可独立测试的单元。
 */

import type { Response } from 'express'

class SSEConnections {
  private readonly connections = new Set<Response>()

  /** 登记并在 `close` 时自动移除（客户端断开时不会泄漏） */
  track(res: Response): void {
    this.connections.add(res)
    const connections = this.connections
    res.on('close', function () {
      connections.delete(res)
    })
  }

  /** 断掉全部连接（关停用）；连接已经断开时静默跳过 */
  closeAll(): void {
    for (const res of this.connections) {
      try {
        res.end()
      } catch {
        // 已经断开：`end()` 在已关闭的响应上可能抛，这里没有可补救的动作
      }
    }
    this.connections.clear()
  }

  size(): number {
    return this.connections.size
  }
}

export { SSEConnections }
