/**
 * 右栏提示词面板：列表 → 编辑 → 保存的交互契约。
 *
 * 回归点：这是从弹窗搬进右栏的入口（`::` 面板底部「在右栏管理」），
 * 保存必须写回同一个 store，新建必须落盘后停在编辑态 —— 否则「刚建的提示词找不到了」。
 */
import '@testing-library/jest-dom/vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { getPromptsSnapshot, resetPromptsForTests } from '@/features/prompts'

vi.mock('@iconify/react/offline', function () {
  return { Icon: function () { return null } }
})

const { AsidePrompts } = await import('./aside-prompts')

describe('AsidePrompts', function () {
  beforeEach(function () {
    resetPromptsForTests([
      { id: 'p1', title: '审查 PR', body: '审查 {branch}', createdAt: 1, updatedAt: 1 }
    ])
  })

  it('点列表进编辑，Ctrl+Enter 保存写回正文', async function () {
    render(<AsidePrompts />)

    fireEvent.click(screen.getByRole('button', { name: /审查 PR/ }))

    const body = screen.getByLabelText('提示词正文')
    expect(body).toHaveValue('审查 {branch}')

    fireEvent.change(body, { target: { value: '审查 {branch} 的 diff' } })
    fireEvent.keyDown(body, { key: 'Enter', ctrlKey: true })

    await waitFor(function () {
      expect(getPromptsSnapshot()[0]?.body).toBe('审查 {branch} 的 diff')
    })
  })

  it('新建：正文为空不能存，保存后停在编辑态', async function () {
    render(<AsidePrompts />)

    fireEvent.click(screen.getByRole('button', { name: /新建/ }))

    const save = screen.getByRole('button', { name: '保存' })
    expect(save).toBeDisabled()

    fireEvent.change(screen.getByLabelText('提示词正文'), {
      target: { value: '解释 {file} 的数据流' }
    })
    fireEvent.click(save)

    await waitFor(function () {
      expect(getPromptsSnapshot()).toHaveLength(2)
      expect(screen.getByLabelText('提示词标题')).toHaveValue('解释 {file} 的数据流')
    })
  })
})
