/**
 * `/threads/:id/runs` 与 `/runs/stream` 的请求体契约。
 *
 * ## 为什么是「宽松对象」而不是 `strictObject`
 *
 * 这个 body 最终**整份**交给 LangGraph（`graph.stream(payload, …)`）：里面的
 * `messages` / `config` / `checkpoint_id` 之类由 SDK 与图自己解释，agentd 不该抄一遍
 * 白名单 —— 抄了等于「SDK 加一个字段就要改 agentd」。zod 的 `strictObject` 会**剥掉**
 * 未知键（`strip` 是默认行为），那样图会静默丢掉输入。
 *
 * 所以：**已知的敏感字段做类型校验，未知字段原样保留**（`looseObject`）。
 * 真正的信任边界在 `normalizeRunInput`（cwd / mcpServers 要过路径与白名单校验），
 * 这里只负责「形状别离谱」。
 */

import { z } from 'zod'

/** 非空字符串：空串与纯空白都算缺失（客户端拼参数时很容易传上来） */
const NON_EMPTY = z.string().trim().min(1)

const RUN_BODY = z.looseObject({
  /** 图的一轮输入；不传 = 空轮（`threadID` 由服务端补） */
  input: z.record(z.string(), z.unknown()).optional(),
  /**
   * LangGraph 的 resume 指令。**保留原始对象**：形状由 `Command` 类解释，
   * 这里做结构校验只会与 SDK 版本耦合（`readRunPayload` 会 `new Command(...)`）。
   */
  command: z.record(z.string(), z.unknown()).optional(),
  /** 工作目录：真实校验在 `validateCwd`（必须落在允许根内的现存目录） */
  cwd: z.string().optional(),
  /** MCP 服务列表：真实校验在 `validateMcpServers`（命令白名单） */
  mcpServers: z.array(z.unknown()).optional(),
  /** 用户显式接管别人的轮次 */
  takeover: z.boolean().optional()
})

type RunBody = z.infer<typeof RUN_BODY>

export { NON_EMPTY, RUN_BODY }
export type { RunBody }
