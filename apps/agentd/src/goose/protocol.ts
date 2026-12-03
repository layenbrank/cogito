/**
 * ACP 的 stdio 线格式：**NDJSON**（一行一个 JSON-RPC 2.0 消息）。
 *
 * 之所以自己写 40 行而不是引 `@agentclientprotocol/sdk`：
 * S3 spike 已经用裸分帧跑通了 initialize / session-new / _goose/* 全链路，
 * 而 SDK 1.7 的 Node transport 面还不稳定（上游 2.7 才补 `./experimental/node`）。
 * 等 `_goose/*` 的类型需要复用再引 SDK，届时只换这一层。
 */

/**
 * JSON-RPC id：ACP 允许 number 或 string（goose 两者都用过），不能只认 number。
 *
 * 这条曾经是个真 bug：`request_permission` 的 id 是 string 时被当成「无 id 的通知」丢掉，
 * 于是 goose 收不到回包 —— 表现是工具卡一闪而过、模型自己说「用户已拒绝」。
 */
type JsonRpcId = number | string

interface JsonRpcRequest {
  jsonrpc: '2.0'
  id: JsonRpcId
  method: string
  params?: unknown
}

interface JsonRpcError {
  code: number
  message: string
  data?: unknown
}

interface JsonRpcResponse {
  jsonrpc: '2.0'
  id: JsonRpcId
  result?: unknown
  error?: JsonRpcError
}

interface JsonRpcNotification {
  jsonrpc: '2.0'
  method: string
  params?: unknown
}

/**
 * goose 反向发来的请求（现在只有 `session/request_permission`）。
 *
 * 与通知的区别就是有没有 `id`：有 id 就必须写回一条 result，否则 goose 会一直等。
 */
interface JsonRpcIncomingRequest {
  jsonrpc: '2.0'
  id: JsonRpcId
  method: string
  params?: unknown
}

/**
 * 行分帧器。三条硬要求（Windows 上尤其容易踩）：
 * 1. 只按 `\n` 切，`\r` 靠 trim 掉，不做 CRLF 归一（ACP 一端就是 `\n`）；
 * 2. 半行必须留在缓冲里等下一段（stdio 的 chunk 与行边界无关）；
 * 3. 空行丢弃，不能让 JSON.parse 炸掉整条流。
 */
class LineSplitter {
  private buffer = ''

  /** 喂一段 utf8 文本，返回**完整的**行（不含空行） */
  push(chunk: string): string[] {
    this.buffer += chunk
    const lines: string[] = []
    let index = this.buffer.indexOf('\n')
    while (index >= 0) {
      const line = this.buffer.slice(0, index).trim()
      this.buffer = this.buffer.slice(index + 1)
      if (line.length > 0) lines.push(line)
      index = this.buffer.indexOf('\n')
    }
    return lines
  }

  /** 残留未成行的尾巴（诊断用） */
  pending(): string {
    return this.buffer
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isJsonRpcID(value: unknown): value is JsonRpcId {
  return typeof value === 'number' || typeof value === 'string'
}

/**
 * 唯一的「JSON → 协议类型」收窄点。
 *
 * 断言前已用运行时校验确认**判别字段**（`method` 是否存在、`id` 是否合法），
 * 其余字段的形状由对端（goose）保证。业务代码不得再写 `as unknown as`：
 * 需要新字段时在这里补校验，而不是在调用点断言。
 */
function toReadMessage(value: Record<string, unknown>): JsonRpcResponse | JsonRpcNotification | null {
  if (typeof value.method === 'string') {
    // 有 id 的是 server→client 请求，无 id 是通知；两者只差 `id`，
    // 调用方用 `isIncomingRequest` 做最后一步判别
    return value as unknown as JsonRpcNotification
  }
  if (isJsonRpcID(value.id)) return value as unknown as JsonRpcResponse
  return null
}

function parseMessage(line: string): JsonRpcResponse | JsonRpcNotification | null {
  let value: unknown
  try {
    value = JSON.parse(line)
  } catch {
    return null
  }
  if (!isRecord(value)) return null
  return toReadMessage(value)
}

/** 是不是 goose 发来的请求（要写回 result）。 */
function isIncomingRequest(
  message: JsonRpcResponse | JsonRpcNotification | JsonRpcIncomingRequest
): message is JsonRpcIncomingRequest {
  if (!('method' in message)) return false
  const id = (message as { id?: unknown }).id
  return typeof id === 'number' || typeof id === 'string'
}

export { LineSplitter, isIncomingRequest, parseMessage }
export type {
  JsonRpcError,
  JsonRpcId,
  JsonRpcIncomingRequest,
  JsonRpcNotification,
  JsonRpcRequest,
  JsonRpcResponse
}
