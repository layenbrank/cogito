import '@testing-library/jest-dom/vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useSessionStore, type SessionUser } from '@/stores/session.ts'
import AccountSurface from '@/views/settings/surfaces/account.tsx'

const { uploadAssetMock } = vi.hoisted(function () {
  return { uploadAssetMock: vi.fn() }
})

vi.mock('@/apis/upload', function () {
  return { uploadAsset: uploadAssetMock }
})

const USER: SessionUser = {
  id: 'u1',
  username: 'layen',
  avatarUrl: null,
  email: null,
  phone: null,
  gender: null,
  birthday: null
}

beforeEach(function () {
  uploadAssetMock.mockReset()
  // 组件用 `URL.createObjectURL` 做本地预览，jsdom 没有实现
  Object.assign(URL, {
    createObjectURL: vi.fn(function () {
      return 'blob:avatar-preview'
    }),
    revokeObjectURL: vi.fn()
  })
  // 头像 URL 探测用 `new Image()`：jsdom 不加载图片，这里立即当成功
  vi.stubGlobal(
    'Image',
    class {
      onload: (() => void) | null = null
      onerror: (() => void) | null = null
      set src(_value: string) {
        this.onload?.()
      }
    }
  )
  // jsdom 的 File 未必实现 arrayBuffer（组件用它取字节再上传）
  Object.defineProperty(File.prototype, 'arrayBuffer', {
    configurable: true,
    value: function () {
      return Promise.resolve(new Uint8Array([1, 2, 3]).buffer)
    }
  })
})

afterEach(function () {
  useSessionStore.setState({ user: null, isLoading: false })
  vi.unstubAllGlobals()
})

/** 把当前登录用户与资料更新实现塞进 store（`AccountSurface` 从这里取） */
function seedUser(
  user: SessionUser,
  toUpdateProfile: (patch: unknown) => Promise<SessionUser>
) {
  useSessionStore.setState({ user, isLoading: false, toUpdateProfile } as never)
}

describe('AccountSurface', function () {
  it('换头像不会冲掉正在编辑的资料', async function () {
    const toUpdateProfile = vi.fn(function () {
      return Promise.resolve({ ...USER, avatarUrl: 'http://localhost/api/v1/upload/asset/a1' })
    })
    seedUser(USER, toUpdateProfile)
    uploadAssetMock.mockResolvedValue('a1')

    const { container } = render(<AccountSurface />)

    fireEvent.change(screen.getByLabelText('邮箱'), { target: { value: 'typed@example.com' } })

    const fileInput = container.querySelector('input[type="file"]')
    expect(fileInput).not.toBeNull()
    const file = new File([new Uint8Array([1, 2, 3])], 'avatar.png', { type: 'image/png' })
    fireEvent.change(fileInput as HTMLInputElement, { target: { files: [file] } })

    await waitFor(function () {
      expect(toUpdateProfile).toHaveBeenCalledWith({ avatar: 'a1' })
    })
    // 头像更新换掉了 user 引用，但用户刚打的邮箱必须还在草稿里
    await waitFor(function () {
      expect(screen.getByLabelText('邮箱')).toHaveValue('typed@example.com')
    })
  })

  it('清空资料字段时显式发 null（服务端才分得清「不改」与「清空」）', async function () {
    const filled: SessionUser = {
      ...USER,
      email: 'old@example.com',
      gender: 'MALE',
      birthday: '1990-01-01'
    }
    const toUpdateProfile = vi.fn(function () {
      return Promise.resolve({ ...USER })
    })
    seedUser(filled, toUpdateProfile)
    render(<AccountSurface />)

    fireEvent.change(screen.getByLabelText('邮箱'), { target: { value: '' } })
    fireEvent.click(screen.getByRole('button', { name: '保存资料' }))

    await waitFor(function () {
      expect(toUpdateProfile).toHaveBeenCalledWith({
        username: 'layen',
        email: null,
        phone: null,
        gender: 'MALE',
        birthday: '1990-01-01'
      })
    })
  })
})
