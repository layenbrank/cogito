/**
 * SSE 写帧的唯一实现。
 *
 * 格式是 `event: <name>\ndata: <json>\n\n`：`data` 必须是**单行** JSON ——
 * 多行会让 `EventSource` 把后续行当成新的 data 片段拼起来，客户端解析直接错位。
 */

import type { Response } from 'express'

function writeSse(res: Response, event: string, data: unknown): void {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
}

export { writeSse }
