import { describe, expect, it } from 'vitest'

import type { ApprovalPolicyContext } from '@cogito/agent-protocol/policy'

import { decideHostPermission, readPermissionToolName } from './permission-policy'

const OPTIONS = [
  { optionId: 'allow_always', kind: 'allow_always' },
  { optionId: 'allow_once', kind: 'allow_once' },
  { optionId: 'reject_once', kind: 'reject_once' },
  { optionId: 'reject_always', kind: 'reject_always' }
]

function policy(overrides: Partial<ApprovalPolicyContext> = {}): ApprovalPolicyContext {
  return {
    approvalMode: 'ask',
    planning: false,
    goalActive: false,
    ...overrides
  }
}

describe('宿主侧审批求值', function () {
  it('没有上下文（旧客户端/extension）时不替用户决定', function () {
    expect(
      decideHostPermission({ policy: null, toolCall: { name: 'cogito_workspace_write' }, options: OPTIONS })
    ).toBeNull()
  })

  it('只读工具在询问档自动放行', function () {
    expect(
      decideHostPermission({
        policy: policy(),
        toolCall: { name: 'local__cogito_workspace_read' },
        options: OPTIONS
      })
    ).toEqual({ kind: 'allow', optionId: 'allow_once' })
  })

  it('写工具在只读档直接拒绝', function () {
    expect(
      decideHostPermission({
        policy: policy({ approvalMode: 'readonly' }),
        toolCall: { name: 'local__cogito_workspace_write' },
        options: OPTIONS
      })
    ).toEqual({ kind: 'deny', optionId: 'reject_once' })
  })

  it('硬禁用工具在自动档也拒绝', function () {
    expect(
      decideHostPermission({
        policy: policy({ approvalMode: 'auto' }),
        toolCall: { name: 'shell' },
        options: OPTIONS
      })
    ).toEqual({ kind: 'deny', optionId: 'reject_once' })
  })

  it('工具目录声明的只读效果优先于名字启发式', function () {
    const ctx = policy({
      planning: true,
      toolEffects: { cogito_workspace_tree: true }
    })
    expect(
      decideHostPermission({
        policy: ctx,
        toolCall: { name: 'local__cogito_workspace_tree' },
        options: OPTIONS
      })
    ).toEqual({ kind: 'allow', optionId: 'allow_once' })
  })

  it('计划模式里目录不认识的工具推卡（写/命令例外）', function () {
    expect(
      decideHostPermission({
        policy: policy({ planning: true, toolEffects: {} }),
        toolCall: { name: 'some_mcp_tool' },
        options: OPTIONS
      })
    ).toEqual({ kind: 'ask' })
  })

  it('自动化约束在自动档也拦截越界路径与未授权命令', function () {
    const constrained = policy({
      approvalMode: 'auto',
      goalActive: true,
      automation: { workdir: 'C:\\work\\task', allowShell: false }
    })
    expect(
      decideHostPermission({
        policy: constrained,
        toolCall: {
          name: 'cogito_workspace_write',
          rawInput: { path: 'C:\\work\\other\\a.ts' }
        },
        options: OPTIONS
      })
    ).toEqual({ kind: 'deny', optionId: 'reject_once' })
    expect(
      decideHostPermission({
        policy: constrained,
        toolCall: { name: 'cogito_terminal_run', rawInput: { command: 'dir' } },
        options: OPTIONS
      })
    ).toEqual({ kind: 'deny', optionId: 'reject_once' })
    expect(
      decideHostPermission({
        policy: constrained,
        toolCall: {
          name: 'cogito_workspace_write',
          rawInput: { path: 'C:\\work\\task\\a.ts' }
        },
        options: OPTIONS
      })
    ).toEqual({ kind: 'allow', optionId: 'allow_once' })
  })

  it('工具名从 toolCall.name 取，缺失回退 title', function () {
    expect(readPermissionToolName({ title: 'write' })).toBe('write')
    expect(readPermissionToolName({ name: 'cogito_workspace_write', title: 'Write' })).toBe(
      'cogito_workspace_write'
    )
    expect(readPermissionToolName(null)).toBe('')
  })
})
