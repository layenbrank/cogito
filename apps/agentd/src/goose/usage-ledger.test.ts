import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { afterEach, describe, expect, it } from 'vitest'

import { readTurnUsage, sessionsDbPath } from '@/goose/usage-ledger'

const tempRoots: string[] = []

interface LedgerRow {
  sessionId: string
  createdAt: number
  input: number
  output: number
  cacheRead?: number
  compaction?: number
  cost?: number
}

/** 造一份最小 `usage_ledger`（列名与 goose 现状一致），只保留被测字段 */
function makeLedger(rows: LedgerRow[]): string {
  const root = mkdtempSync(path.join(tmpdir(), 'cogito-usage-'))
  tempRoots.push(root)
  mkdirSync(path.dirname(sessionsDbPath(root)), { recursive: true })
  const db = new DatabaseSync(sessionsDbPath(root))
  db.exec(`CREATE TABLE usage_ledger (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL,
    created_timestamp INTEGER NOT NULL,
    model TEXT,
    input_tokens INTEGER,
    output_tokens INTEGER,
    total_tokens INTEGER,
    cache_read_tokens INTEGER,
    cache_write_tokens INTEGER,
    cost REAL,
    cost_source TEXT,
    is_compaction INTEGER
  )`)
  const insert = db.prepare(
    `INSERT INTO usage_ledger
       (session_id, created_timestamp, input_tokens, output_tokens, total_tokens,
        cache_read_tokens, cache_write_tokens, cost, is_compaction)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
  for (const row of rows) {
    insert.run(
      row.sessionId,
      row.createdAt,
      row.input,
      row.output,
      row.input + row.output,
      row.cacheRead ?? 0,
      0,
      row.cost ?? null,
      row.compaction ?? 0
    )
  }
  db.close()
  return root
}

afterEach(function () {
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('goose usage_ledger 读取', function () {
  it('只聚合本会话、本轮开始之后的请求（含缓存命中与压缩计数）', function () {
    const root = makeLedger([
      { sessionId: 's1', createdAt: 1_000, input: 100, output: 10, cacheRead: 80 },
      { sessionId: 's1', createdAt: 1_010, input: 200, output: 20, cacheRead: 150 },
      // 早于本轮开始：不应计入
      { sessionId: 's1', createdAt: 900, input: 999, output: 99 },
      // 其它会话：不应计入
      { sessionId: 's2', createdAt: 1_010, input: 500, output: 50 },
      // 本轮内的一次压缩请求
      { sessionId: 's1', createdAt: 1_020, input: 300, output: 30, compaction: 1 }
    ])

    const usage = readTurnUsage({ pathRoot: root, sessionId: 's1', sinceMs: 1_000_000 })

    expect(usage).not.toBeNull()
    expect(usage?.requests).toBe(3)
    expect(usage?.inputTokens).toBe(600)
    expect(usage?.outputTokens).toBe(60)
    expect(usage?.totalTokens).toBe(660)
    expect(usage?.cacheReadTokens).toBe(230)
    expect(usage?.compactionRequests).toBe(1)
  })

  it('没有本轮记录时返回 null（而不是全零对象）', function () {
    const root = makeLedger([{ sessionId: 's1', createdAt: 1_000, input: 10, output: 1 }])
    expect(readTurnUsage({ pathRoot: root, sessionId: 's1', sinceMs: 9_000_000 })).toBeNull()
  })

  it('库不存在 / 未托管 goose 时静默降级', function () {
    expect(readTurnUsage({ pathRoot: null, sessionId: 's1', sinceMs: 0 })).toBeNull()
    expect(
      readTurnUsage({ pathRoot: path.join(tmpdir(), 'cogito-missing-root'), sessionId: 's1', sinceMs: 0 })
    ).toBeNull()
  })
})
