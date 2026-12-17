import '@testing-library/jest-dom/vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { WallpaperFrame } from '@/features/magnetic-tiles/wallpaper/catalog'
// 只为了给 `importOriginal` 提供模块类型；类型导入运行时被抹掉，不影响 mock 提升
import type * as WallpaperRemote from '@/features/magnetic-tiles/wallpaper/remote'
import { useMirrorStore } from '@/stores/mirror'

const remoteMock = vi.hoisted(function () {
  return {
    cache: new Map<string, unknown[]>(),
    calls: [] as string[],
    fetchImpl: function (_source: string): Promise<unknown[]> {
      return Promise.resolve([])
    }
  }
})

vi.mock('@/features/magnetic-tiles/wallpaper/remote', async function (importOriginal) {
  const actual = await importOriginal<typeof WallpaperRemote>()
  return {
    ...actual,
    fetchWallpaperShelf: vi.fn(function (source: string) {
      remoteMock.calls.push(source)
      return remoteMock.fetchImpl(source) as Promise<WallpaperFrame[]>
    }),
    findCachedWallpaperShelf: vi.fn(function (source: string) {
      return remoteMock.cache.get(source) as WallpaperFrame[] | undefined
    }),
    clearWallpaperShelfCache: vi.fn(function (source?: string) {
      if (source) remoteMock.cache.delete(source)
      else remoteMock.cache.clear()
    })
  }
})

vi.mock('@/features/window-shell/slots', function () {
  return { useShellSurface: vi.fn() }
})

vi.mock('@iconify/react/offline', function () {
  return {
    Icon: function StubIcon(props: { icon: string; className?: string }) {
      return (
        <span
          data-icon={props.icon}
          className={props.className}
        />
      )
    }
  }
})

vi.mock('@tauri-apps/api/core', function () {
  return { invoke: vi.fn(async function () { return [] }) }
})

vi.mock('sonner', function () {
  return { toast: { success: vi.fn(), error: vi.fn() } }
})

import { WallpaperPage } from './wallpaper'

const FRAMES: WallpaperFrame[] = [
  {
    src: 'https://upload.wikimedia.org/a.jpg',
    thumb: 'https://upload.wikimedia.org/a-thumb.jpg',
    title: '高山湖',
    credit: 'Ada · CC BY-SA 4.0'
  },
  {
    src: 'https://upload.wikimedia.org/b.jpg',
    thumb: 'https://upload.wikimedia.org/b-thumb.jpg',
    title: '海岸线',
    credit: 'Bob · CC BY 4.0'
  }
]

function buildMirror(background: Mirror['background']): Mirror {
  const now = Date.now()
  return {
    id: 'm1',
    title: '工作台',
    description: '',
    index: 0,
    mark: '',
    background,
    backdrop: null,
    overlay: '',
    archivedAt: null,
    createdAt: now,
    updatedAt: now
  }
}

function buildTile(): MagneticTile {
  const now = Date.now()
  return {
    id: 't1',
    title: '壁纸库',
    url: null,
    round: '12px',
    mark: null,
    index: 0,
    textColor: null,
    description: '',
    component: 'wallpaper',
    mirrorID: 'm1',
    collectionID: null,
    size: 2,
    shape: 'rectangle',
    direction: 'horizontal',
    downloadCount: 0,
    background: null,
    backdrop: null,
    updatedAt: now,
    createdAt: now,
    archivedAt: null
  }
}

interface StoreCallbacks {
  toUpdateMirror?: (values: Mirror.Update[]) => Promise<void>
  toUpdateMagneticTile?: (values: MagneticTile.Update[]) => Promise<void>
}

function seedState(
  background: Mirror['background'],
  callbacks?: StoreCallbacks,
  tileURL: string | null = null
) {
  const mirror = buildMirror(background)
  useMirrorStore.setState({
    mirrors: [mirror],
    active: { mirror, magneticTile: null },
    magneticTiles: [{ ...buildTile(), url: tileURL }],
    toUpdateMirror:
      callbacks?.toUpdateMirror ??
      vi.fn(function () {
        return Promise.resolve()
      }),
    toUpdateMagneticTile:
      callbacks?.toUpdateMagneticTile ??
      vi.fn(function () {
        return Promise.resolve()
      })
  })
  return mirror
}

function renderPage() {
  return render(
    <MemoryRouter initialEntries={['/wallpaper']}>
      <WallpaperPage />
    </MemoryRouter>
  )
}

beforeEach(function () {
  remoteMock.cache.clear()
  remoteMock.calls.length = 0
  remoteMock.fetchImpl = function () {
    return Promise.resolve(FRAMES)
  }
  seedState(null)
})

afterEach(function () {
  useMirrorStore.setState({
    mirrors: [],
    magneticTiles: [],
    active: { mirror: null, magneticTile: null }
  })
})

describe('WallpaperPage', function () {
  it('shows a wall skeleton first, then the grid and detail preview', async function () {
    renderPage()

    expect(screen.getByLabelText('正在读取壁纸')).toBeInTheDocument()
    expect(await screen.findByRole('heading', { name: '高山湖' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '查看壁纸：海岸线' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '设为当前镜像壁纸' })).toBeInTheDocument()
  })

  it('switches source from the sidebar and keeps the new source', async function () {
    remoteMock.fetchImpl = function (source: string) {
      if (source === 'commons') return Promise.resolve(FRAMES)
      return Promise.resolve([
        {
          src: 'https://images-assets.nasa.gov/image/PIA1/PIA1~medium.jpg',
          thumb: 'https://images-assets.nasa.gov/image/PIA1/PIA1~small.jpg',
          title: '星云',
          credit: 'NASA'
        }
      ])
    }
    seedState(
      {
        image: FRAMES[0].src,
        size: 'cover',
        position: 'center'
      }
    )
    renderPage()
    await screen.findByRole('button', { name: '查看壁纸：高山湖' })

    const nasaButton = screen
      .getAllByRole('button')
      .find(function (button) {
        return button.getAttribute('aria-pressed') === 'false' && button.textContent?.includes('NASA 图像库')
      })
    expect(nasaButton).toBeTruthy()
    fireEvent.click(nasaButton as HTMLElement)

    expect(await screen.findByRole('button', { name: '查看壁纸：星云' })).toBeInTheDocument()
    expect(await screen.findByRole('heading', { name: 'NASA 图像库' })).toBeInTheDocument()
    expect(nasaButton).toHaveAttribute('aria-pressed', 'true')
    // 等 URL 和 selected 两个同步 effect 都跑完，确认不会被旧壁纸 URL 弹回原分类
    await waitFor(function () {
      expect(screen.getByRole('button', { name: '查看壁纸：星云' })).toBeInTheDocument()
    })
  })

  it('filters by title or credit and clears an empty search professionally', async function () {
    renderPage()
    await screen.findByRole('button', { name: '查看壁纸：海岸线' })

    const input = screen.getByLabelText('搜索壁纸')
    fireEvent.change(input, { target: { value: '海岸' } })
    expect(screen.queryByRole('button', { name: '查看壁纸：高山湖' })).toBeNull()
    expect(screen.getByRole('button', { name: '查看壁纸：海岸线' })).toBeInTheDocument()

    fireEvent.change(input, { target: { value: '不存在' } })
    expect(screen.getByText('没有匹配「不存在」的壁纸')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '清空搜索' }))
    expect(screen.getByRole('button', { name: '查看壁纸：高山湖' })).toBeInTheDocument()
  })

  it('applies the selected wallpaper to the active mirror and syncs the tile', async function () {
    const toUpdateMirror = vi.fn(function () {
      return Promise.resolve()
    })
    const toUpdateMagneticTile = vi.fn(function () {
      return Promise.resolve()
    })
    seedState({ color: '#8FD4AE' }, { toUpdateMirror, toUpdateMagneticTile })
    renderPage()
    await screen.findByRole('heading', { name: '高山湖' })

    fireEvent.click(screen.getByRole('button', { name: '设为当前镜像壁纸' }))

    await waitFor(function () {
      expect(toUpdateMirror).toHaveBeenCalledWith([
        {
          key: 'm1',
          change: {
            background: {
              color: '#8FD4AE',
              image: 'https://upload.wikimedia.org/a.jpg',
              size: 'cover',
              position: 'center'
            }
          }
        }
      ])
      expect(toUpdateMagneticTile).toHaveBeenCalledWith([
        { key: 't1', change: { url: 'https://upload.wikimedia.org/a.jpg' } }
      ])
    })
  })

  it('marks the applied wallpaper and restores the default from the sidebar', async function () {
    const toUpdateMirror = vi.fn(function () {
      return Promise.resolve()
    })
    const toUpdateMagneticTile = vi.fn(function () {
      return Promise.resolve()
    })
    seedState(
      {
        color: '#8FD4AE',
        image: FRAMES[0].src,
        size: 'cover',
        position: 'center'
      },
      { toUpdateMirror, toUpdateMagneticTile },
      FRAMES[0].src
    )
    renderPage()
    await screen.findByRole('heading', { name: '高山湖' })

    expect(screen.getByRole('button', { name: '当前已应用此壁纸' })).toBeDisabled()
    expect(screen.getAllByText('当前壁纸').length).toBeGreaterThan(0)

    fireEvent.click(screen.getByRole('button', { name: '恢复默认' }))

    await waitFor(function () {
      expect(toUpdateMirror).toHaveBeenCalledWith([
        {
          key: 'm1',
          change: {
            background: { color: '#8FD4AE', size: 'cover', position: 'center' }
          }
        }
      ])
      expect(toUpdateMagneticTile).toHaveBeenCalledWith([{ key: 't1', change: { url: null } }])
    })
  })

  it('moves selection with arrow keys and applies with Enter', async function () {
    const toUpdateMirror = vi.fn(function () {
      return Promise.resolve()
    })
    seedState(null, { toUpdateMirror })
    renderPage()
    await screen.findByRole('heading', { name: '高山湖' })

    fireEvent.keyDown(window, { key: 'ArrowRight' })
    await screen.findByRole('heading', { name: '海岸线' })

    fireEvent.keyDown(window, { key: 'Enter' })
    await waitFor(function () {
      expect(toUpdateMirror).toHaveBeenCalledWith([
        {
          key: 'm1',
          change: {
            background: {
              image: 'https://upload.wikimedia.org/b.jpg',
              size: 'cover',
              position: 'center'
            }
          }
        }
      ])
    })
  })

  it('shows a retryable error state when every request fails', async function () {
    const warn = vi.spyOn(console, 'warn').mockImplementation(function () {})
    let attempts = 0
    remoteMock.fetchImpl = function () {
      attempts += 1
      if (attempts === 1) return Promise.reject(new Error('offline'))
      return Promise.resolve(FRAMES)
    }
    renderPage()

    expect(await screen.findByText('图库加载失败')).toBeInTheDocument()
    expect(screen.getByText('加载失败')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '重试' }))

    expect(await screen.findByRole('button', { name: '查看壁纸：高山湖' })).toBeInTheDocument()
    expect(attempts).toBe(2)
    warn.mockRestore()
  })

  it('shows an empty state with retry instead of a blank stage', async function () {
    const warn = vi.spyOn(console, 'warn').mockImplementation(function () {})
    remoteMock.fetchImpl = function () {
      return Promise.resolve([])
    }
    renderPage()

    expect(await screen.findByText('这一组暂时没有壁纸')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '重试' })).toBeInTheDocument()
    warn.mockRestore()
  })
})
