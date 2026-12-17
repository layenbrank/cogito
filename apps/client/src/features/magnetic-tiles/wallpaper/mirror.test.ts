import { afterEach, describe, expect, it, vi } from 'vitest'

import { useMirrorStore } from '@/stores/mirror'

import {
  applyMirrorWallpaper,
  buildMirrorBackgroundChange,
  buildMirrorWallpaperStyle,
  findMirrorWallpaper
} from './mirror'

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

afterEach(function () {
  useMirrorStore.setState({ mirrors: [], magneticTiles: [], active: { mirror: null, magneticTile: null } })
})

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

describe('mirror wallpaper', function () {
  it('reads the applied image from object or JSON text backgrounds', function () {
    expect(findMirrorWallpaper(buildMirror(null))).toBeNull()
    expect(
      findMirrorWallpaper(
        buildMirror({ image: 'https://example.com/a.jpg' })
      )
    ).toBe('https://example.com/a.jpg')
    expect(
      findMirrorWallpaper({
        ...buildMirror(null),
        background: '{"image":"https://example.com/b.jpg"}' as unknown as Mirror['background']
      })
    ).toBe('https://example.com/b.jpg')
  })

  it('sets cover/center defaults while preserving the mirror accent color', function () {
    expect(
      buildMirrorBackgroundChange({ color: '#8FD4AE' }, 'https://example.com/a.jpg')
    ).toEqual({
      color: '#8FD4AE',
      image: 'https://example.com/a.jpg',
      size: 'cover',
      position: 'center'
    })
  })

  it('clears only the image when restoring the default wallpaper', function () {
    expect(
      buildMirrorBackgroundChange(
        { color: '#8FD4AE', image: 'https://example.com/a.jpg', size: 'cover', position: 'center' },
        null
      )
    ).toEqual({ color: '#8FD4AE', size: 'cover', position: 'center' })
    expect(
      buildMirrorBackgroundChange(
        { image: 'https://example.com/a.jpg', size: 'cover', position: 'center' },
        null
      )
    ).toBeNull()
  })

  it('builds a full-bleed wallpaper style only when an image is configured', function () {
    expect(buildMirrorWallpaperStyle({ color: '#8FD4AE' })).toBeUndefined()
    const style = buildMirrorWallpaperStyle({
      image: 'https://example.com/a.jpg',
      size: 'contain',
      position: 'top'
    })
    expect(style?.backgroundImage).toContain('url("https://example.com/a.jpg")')
    expect(style?.backgroundSize).toBe('contain')
    expect(style?.backgroundPosition).toBe('top')
    expect(style?.backgroundRepeat).toBe('no-repeat')
  })

  it('writes the mirror background and syncs the wallpaper tile url', async function () {
    const mirror = buildMirror({ color: '#8FD4AE' })
    const toUpdateMirror = vi.fn(function () {
      return Promise.resolve()
    })
    const toUpdateMagneticTile = vi.fn(function () {
      return Promise.resolve()
    })
    useMirrorStore.setState({
      active: { mirror, magneticTile: null },
      magneticTiles: [buildTile()],
      toUpdateMirror,
      toUpdateMagneticTile
    })

    await applyMirrorWallpaper(mirror, 'https://example.com/a.jpg')

    expect(toUpdateMirror).toHaveBeenCalledWith([
      {
        key: 'm1',
        change: {
          background: {
            color: '#8FD4AE',
            image: 'https://example.com/a.jpg',
            size: 'cover',
            position: 'center'
          }
        }
      }
    ])
    expect(toUpdateMagneticTile).toHaveBeenCalledWith([
      { key: 't1', change: { url: 'https://example.com/a.jpg' } }
    ])
  })

  it('clears the tile url when restoring the default wallpaper', async function () {
    const mirror = buildMirror({
      color: '#8FD4AE',
      image: 'https://example.com/a.jpg',
      size: 'cover',
      position: 'center'
    })
    const toUpdateMirror = vi.fn(function () {
      return Promise.resolve()
    })
    const toUpdateMagneticTile = vi.fn(function () {
      return Promise.resolve()
    })
    useMirrorStore.setState({
      active: { mirror, magneticTile: null },
      magneticTiles: [{ ...buildTile(), url: 'https://example.com/a.jpg' }],
      toUpdateMirror,
      toUpdateMagneticTile
    })

    await applyMirrorWallpaper(mirror, null)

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
