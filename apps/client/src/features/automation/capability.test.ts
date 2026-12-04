import { describe, expect, it } from 'vitest'

import { decideToolCall } from '@/features/automation/capability'

const ROOT = 'D:/work/project'

describe('decideToolCall', () => {
  it('只读档拒绝写工具（即使路径在目录内）', () => {
    const decision = decideToolCall({
      approval: 'readonly',
      allowShell: false,
      root: ROOT,
      toolName: 'write',
      input: { path: `${ROOT}/a.ts` }
    })
    expect(decision.allow).toBe(false)
    if (!decision.allow) expect(decision.block).toBe('readonly')
  })

  it('只读档允许目录内的读工具', () => {
    const decision = decideToolCall({
      approval: 'readonly',
      allowShell: false,
      root: ROOT,
      toolName: 'read',
      input: { path: 'src/a.ts' }
    })
    expect(decision.allow).toBe(true)
  })

  it('只读档拒绝命令工具', () => {
    const decision = decideToolCall({
      approval: 'readonly',
      allowShell: true,
      root: ROOT,
      toolName: 'shell',
      input: { command: 'ls' }
    })
    expect(decision.allow).toBe(false)
    if (!decision.allow) expect(decision.block).toBe('readonly')
  })

  it('自动档默认拒绝命令工具：命令串里的路径无法静态判定', () => {
    const decision = decideToolCall({
      approval: 'auto',
      allowShell: false,
      root: ROOT,
      toolName: 'shell',
      input: { command: 'ls' }
    })
    expect(decision.allow).toBe(false)
    if (!decision.allow) expect(decision.block).toBe('shell')
  })

  it('自动档显式允许命令后放行', () => {
    const decision = decideToolCall({
      approval: 'auto',
      allowShell: true,
      root: ROOT,
      toolName: 'shell',
      input: { command: 'npm test' }
    })
    expect(decision.allow).toBe(true)
  })

  it('自动档写目录内放行', () => {
    const decision = decideToolCall({
      approval: 'auto',
      allowShell: false,
      root: ROOT,
      toolName: 'edit',
      input: { path: 'src/a.ts' }
    })
    expect(decision.allow).toBe(true)
  })

  it('自动档写目录外被拒，并归到越界而不是被拒', () => {
    const decision = decideToolCall({
      approval: 'auto',
      allowShell: false,
      root: ROOT,
      toolName: 'edit',
      input: { path: 'D:/another-project/a.ts' }
    })
    expect(decision.allow).toBe(false)
    if (!decision.allow) {
      expect(decision.block).toBe('outside')
      expect(decision.reason).toContain('D:/another-project/a.ts')
    }
  })

  it('自动档读目录外同样被拒', () => {
    const decision = decideToolCall({
      approval: 'auto',
      allowShell: false,
      root: ROOT,
      toolName: 'read',
      input: { path: `${ROOT}/../escape.md` }
    })
    expect(decision.allow).toBe(false)
    if (!decision.allow) expect(decision.block).toBe('outside')
  })

  it('没有目录边界时只拦能力，不做路径判定', () => {
    const decision = decideToolCall({
      approval: 'auto',
      allowShell: false,
      root: null,
      toolName: 'edit',
      input: { path: 'D:/anywhere/a.ts' }
    })
    expect(decision.allow).toBe(true)
  })
})
