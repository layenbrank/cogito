/**
 * HTTP 请求解析：zod 边界 → 领域错误。
 *
 * 只做两件事：调 schema、把失败折成 `input_invalid` + 字段路径。
 * **不回显用户输入值**：错误体会进日志与 UI，把原始 body 抄进去等于把 prompt/令牌
 * 复制到另一个地方。
 */

import type { ZodType } from 'zod'

import { ApiError } from '../domain/errors'

/** 失败时列出去重后的字段路径（`spec.objective` 这类），供 UI 定位 */
function toReadIssueFields(issues: readonly { path: readonly PropertyKey[] }[]): string[] {
  const fields: string[] = []
  for (const issue of issues) {
    const field = issue.path.map(String).join('.') || '(root)'
    if (!fields.includes(field)) fields.push(field)
  }
  return fields
}

/**
 * 解析请求体 / 参数。
 *
 * 抛 `ApiError('input_invalid')`：错误中间件据此回 400，路由里不需要再写
 * `res.status(400).json(...)`（那正是旧代码 9 种错误体的来源）。
 */
function parseBody<T>(schema: ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input)
  if (result.success) return result.data
  const fields = toReadIssueFields(result.error.issues)
  throw new ApiError('input_invalid', `请求体不合法：${fields.join('、')}`, { fields })
}

export { parseBody, toReadIssueFields }
