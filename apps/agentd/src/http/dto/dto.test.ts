/**
 * `/runs` 与 `/goose/*` 的请求体契约。
 *
 * 重点锁「未知字段透传」：`RUN_BODY` 一旦改成 `strictObject`，图会静默丢掉
 * `messages` / `config` 之类 SDK 字段 —— 这类回归在类型层看不出来，只能靠测试。
 */
import { describe, expect, it } from 'vitest'

import { GOOSE_CONFIG_BODY, GOOSE_INVOKE_BODY, GOOSE_MODE_BODY } from '@/http/dto/goose'
import { RUN_BODY } from '@/http/dto/runs'

describe('RUN_BODY', function () {
  it('保留未知字段（图自己解释的键不能被剥掉）', function () {
    const parsed = RUN_BODY.parse({
      input: { messages: [] },
      messages: [{ role: 'user' }],
      config: { configurable: { checkpoint_id: 'c1' } }
    })

    expect(parsed).toMatchObject({
      input: { messages: [] },
      messages: [{ role: 'user' }],
      config: { configurable: { checkpoint_id: 'c1' } }
    })
  })

  it('已知字段类型不对时报错', function () {
    expect(RUN_BODY.safeParse({ takeover: 'yes' }).success).toBe(false)
    expect(RUN_BODY.safeParse({ input: 'not-an-object' }).success).toBe(false)
    expect(RUN_BODY.safeParse({ cwd: 42 }).success).toBe(false)
    expect(RUN_BODY.safeParse({ mcpServers: {} }).success).toBe(false)
  })

  it('空 body 是合法的（等价于空轮）', function () {
    expect(RUN_BODY.safeParse({}).success).toBe(true)
  })
})

describe('GOOSE_* BODY', function () {
  it('invoke 的 method 不能是空白', function () {
    expect(GOOSE_INVOKE_BODY.safeParse({ method: '   ' }).success).toBe(false)
    expect(GOOSE_INVOKE_BODY.safeParse({ method: 'session/list' }).success).toBe(true)
  })

  it('mode 的 modeId 必填', function () {
    expect(GOOSE_MODE_BODY.safeParse({}).success).toBe(false)
    expect(GOOSE_MODE_BODY.safeParse({ modeId: 'approve' }).success).toBe(true)
  })

  it('config 的 configId 必填，value 可以是任意 JSON 值', function () {
    expect(GOOSE_CONFIG_BODY.safeParse({ configId: 'mode' }).success).toBe(false)
    expect(GOOSE_CONFIG_BODY.safeParse({ configId: 'mode', value: false }).success).toBe(true)
  })
})
