import { openDb } from '@/infrastructure/db'
import { ThreadSessionStore } from '@/infrastructure/db/thread-session-store'
import { describe, expect, it } from 'vitest'

describe('thread session store', function () {
  it('round-trips session binding and MCP config by thread', function () {
    const db = openDb(':memory:')
    const store = new ThreadSessionStore(db)
    expect(store.read('t1')).toBeNull()

    store.write({
      threadID: 't1',
      sessionID: 's1',
      mcpFingerprint: 'fp1',
      mcpServers: [{ name: 'corex', command: 'C:/corex-mcp.exe' }],
      cwd: 'C:/work'
    })
    expect(store.read('t1')).toEqual({
      threadID: 't1',
      sessionID: 's1',
      mcpFingerprint: 'fp1',
      mcpServers: [{ name: 'corex', command: 'C:/corex-mcp.exe' }],
      cwd: 'C:/work'
    })

    store.write({
      threadID: 't1',
      sessionID: 's2',
      mcpFingerprint: 'fp2',
      mcpServers: [],
      cwd: 'C:/other'
    })
    expect(store.read('t1')).toMatchObject({
      sessionID: 's2',
      mcpFingerprint: 'fp2',
      mcpServers: [],
      cwd: 'C:/other'
    })
    db.close()
  })
})
