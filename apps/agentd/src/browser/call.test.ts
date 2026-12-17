import { describe, expect, it } from 'vitest'

import { parseWorkerResponse, resolveWorkerCommand } from '@/browser/call'

describe('resolveWorkerCommand', function () {
  it('env 覆盖优先', function () {
    expect(resolveWorkerCommand({ COGITO_BROWSER_WORKER: 'C:\\bin\\worker.exe' })).toEqual({
      command: 'C:\\bin\\worker.exe',
      args: []
    })
  })
})

describe('parseWorkerResponse', function () {
  it('解析合法响应行', function () {
    expect(parseWorkerResponse('{"id":1,"ok":true,"result":{"a":1}}')).toEqual({
      id: 1,
      ok: true,
      result: { a: 1 }
    })
  })

  it('坏 JSON 与非对象返回 null', function () {
    expect(parseWorkerResponse('not-json')).toBeNull()
    expect(parseWorkerResponse('null')).toBeNull()
    expect(parseWorkerResponse('42')).toBeNull()
  })
})
