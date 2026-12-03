import { describe, expect, it } from 'vitest'

import { READ_ONLY_ENV, buildCogitoMcpServer } from './mcp-profile'

const base = {
  name: 'local',
  mcpPath: 'D:\\bin\\cogito-mcp.exe',
  bridgeUrl: 'http://127.0.0.1:19828',
  tokenFile: 'C:\\data\\bridge\\token',
  sessionID: 'goose-acp:s1'
}

describe('agent/acp/mcp-profile：cogito-mcp 会话档', function () {
  it('默认（可写）不带只读开关', function () {
    const server = buildCogitoMcpServer({ ...base, readOnly: false })
    expect(server.name).toBe('local')
    expect(server.args).toEqual([])
    expect(server.env.map(function (entry) { return entry.name })).toEqual([
      'COGITO_BRIDGE_URL',
      'COGITO_BRIDGE_TOKEN_FILE',
      'COGITO_SESSION_ID'
    ])
    expect(server.env.some(function (entry) { return entry.name === READ_ONLY_ENV })).toBe(false)
  })

  it('只读档带 COGITO_READ_ONLY=1（进会话指纹，切模式会重开会话）', function () {
    const server = buildCogitoMcpServer({ ...base, readOnly: true })
    expect(server.env).toContainEqual({ name: READ_ONLY_ENV, value: '1' })
    // 桥信息仍然完整：只读只是过滤工具面，不是断开桥
    expect(server.env).toContainEqual({
      name: 'COGITO_BRIDGE_URL',
      value: 'http://127.0.0.1:19828'
    })
  })
})
