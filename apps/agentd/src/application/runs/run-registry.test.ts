import { describe, expect, it } from 'vitest'

import { RunRegistry } from '@/application/runs/run-registry'

function controller(): AbortController {
  return new AbortController()
}

function claimAt(
  registry: RunRegistry,
  threadID: string,
  runID: string,
  extra: { clientID?: string; takeover?: boolean; now?: number; revision?: number } = {}
) {
  return registry.claim({
    threadID,
    runID,
    controller: controller(),
    revision: extra.revision ?? 1,
    ...(extra.clientID === undefined ? {} : { clientID: extra.clientID }),
    ...(extra.takeover === undefined ? {} : { takeover: extra.takeover }),
    ...(extra.now === undefined ? {} : { now: extra.now })
  })
}

describe('agentd/application/runs/run-registry：写者租约', function () {
  it('无人持有时 claim 成功并登记', function () {
    const registry = new RunRegistry()
    const outcome = claimAt(registry, 'th-1', 'run-1')
    expect(outcome.ok).toBe(true)
    expect(registry.find('th-1')?.runID).toBe('run-1')
  })

  it('同一 tick 的第二次 claim（另一个客户端）必须 busy —— 这就是 TOCTOU 的护栏', function () {
    const registry = new RunRegistry()
    expect(claimAt(registry, 'th-1', 'run-1', { clientID: 'win-a' }).ok).toBe(true)
    const second = claimAt(registry, 'th-1', 'run-2', { clientID: 'win-b' })
    expect(second).toMatchObject({ ok: false, reason: 'busy' })
    if (second.ok === false && second.reason === 'busy') {
      expect(second.holder.runID).toBe('run-1')
    }
    // 第二次失败不能把第一次的登记顶掉
    expect(registry.find('th-1')?.runID).toBe('run-1')
  })

  it('同客户端重发（supersede）返回 replaced，由调用方 abort 旧轮', function () {
    const registry = new RunRegistry()
    const first = claimAt(registry, 'th-1', 'run-1', { clientID: 'win-a' })
    expect(first.ok).toBe(true)
    const second = claimAt(registry, 'th-1', 'run-2', { clientID: 'win-a' })
    expect(second.ok).toBe(true)
    if (second.ok) expect(second.replaced?.runID).toBe('run-1')
    expect(registry.find('th-1')?.runID).toBe('run-2')
  })

  it('takeover 可抢占别人的轮次', function () {
    const registry = new RunRegistry()
    claimAt(registry, 'th-1', 'run-1', { clientID: 'win-a' })
    const taken = claimAt(registry, 'th-1', 'run-2', { clientID: 'win-b', takeover: true })
    expect(taken.ok).toBe(true)
    if (taken.ok) expect(taken.replaced?.runID).toBe('run-1')
  })

  it('持有一个过期租约时不阻塞新轮（否则进程被杀会把线程永久锁死）', function () {
    const registry = new RunRegistry({ leaseStaleMs: 1_000 })
    claimAt(registry, 'th-1', 'run-1', { clientID: 'win-a', now: 1_000 })
    const next = claimAt(registry, 'th-1', 'run-2', { clientID: 'win-b', now: 5_000 })
    expect(next.ok).toBe(true)
  })

  it('未过期且身份不同 → busy；身份缺失按旧客户端兼容放行', function () {
    const registry = new RunRegistry({ leaseStaleMs: 60_000 })
    claimAt(registry, 'th-1', 'run-1', { clientID: 'win-a', now: 1_000 })
    expect(claimAt(registry, 'th-1', 'run-2', { clientID: 'win-b', now: 2_000 }).ok).toBe(false)
    expect(claimAt(registry, 'th-1', 'run-3', { now: 2_000 }).ok).toBe(true)
  })

  it('release 只认自己那一轮（旧轮的 finally 不能抹掉新轮）', function () {
    const registry = new RunRegistry()
    claimAt(registry, 'th-1', 'run-1', { clientID: 'win-a' })
    claimAt(registry, 'th-1', 'run-2', { clientID: 'win-a' })
    expect(registry.release('th-1', 'run-1')).toBe(false)
    expect(registry.find('th-1')?.runID).toBe('run-2')
    expect(registry.release('th-1', 'run-2')).toBe(true)
    expect(registry.find('th-1')).toBeNull()
  })

  it('revision 递增且 Map 插入序 LRU 有上限', function () {
    const registry = new RunRegistry({ maxRevisions: 3 })
    expect(registry.nextRevision('a')).toBe(1)
    expect(registry.nextRevision('a')).toBe(2)
    registry.nextRevision('b')
    registry.nextRevision('c')
    // 再插一个 → 最早的键被淘汰
    registry.nextRevision('d')
    expect(registry.revisionsSize()).toBe(3)
    expect(registry.revision('a')).toBe(0)
    expect(registry.revision('d')).toBe(1)
  })

  it('forget 同时清租约与 revision（线程淘汰时用）', function () {
    const registry = new RunRegistry()
    claimAt(registry, 'th-1', 'run-1')
    registry.nextRevision('th-1')
    registry.forget('th-1')
    expect(registry.find('th-1')).toBeNull()
    expect(registry.revision('th-1')).toBe(0)
  })

  it('缺 threadID / runID 视为无效', function () {
    const registry = new RunRegistry()
    expect(claimAt(registry, '   ', 'run-1')).toMatchObject({ ok: false, reason: 'invalid' })
    expect(claimAt(registry, 'th-1', '')).toMatchObject({ ok: false, reason: 'invalid' })
  })

  it('leases() 可用于关停时统一 abort + 清表', function () {
    const registry = new RunRegistry()
    claimAt(registry, 'th-1', 'run-1')
    claimAt(registry, 'th-2', 'run-2')
    expect(
      registry
        .leases()
        .map(function (lease) {
          return lease.threadID
        })
        .sort()
    ).toEqual(['th-1', 'th-2'])
    registry.clear()
    expect(registry.size()).toBe(0)
  })
})
