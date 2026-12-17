/**
 * 镜像壁纸：工作台墙面背景图存在 `mirror.background.image`。
 *
 * 旧库 / 同步快照里 `background` 可能是 JSON 字符串，统一先解析成对象。
 * 设置壁纸时保留用户已选的颜色等字段；清除时只摘掉图片与随之补的默认定位。
 */
import type { CSSProperties } from 'react'

import { useMirrorStore } from '@/stores/mirror'

function parseMirrorBackground(
  background: Mirror['background'] | string | null | undefined
): Mirror.Background | null {
  if (!background) return null
  if (typeof background !== 'string') return background
  try {
    const parsed: unknown = JSON.parse(background)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    return parsed
  } catch (error) {
    console.error('[wallpaper] 镜像背景解析失败', error)
    return null
  }
}

function findMirrorWallpaper(mirror: Mirror | null | undefined): string | null {
  const background = parseMirrorBackground(mirror?.background)
  const image = background?.image?.trim() ?? ''
  return image || null
}

function buildMirrorBackgroundChange(
  background: Mirror['background'] | string | null | undefined,
  image: string | null
): Mirror.Background | null {
  const base: Mirror.Background = { ...(parseMirrorBackground(background) ?? {}) }
  const trimmed = image?.trim() ?? ''
  if (trimmed) {
    return {
      ...base,
      image: trimmed,
      size: base.size ?? 'cover',
      position: base.position ?? 'center'
    }
  }

  delete base.image
  const keepPosition = Boolean(base.color?.trim()) || Boolean(base.repeat)
  const keepOthers = Boolean(
    base.attachment || base.clip || base.blendMode || base.origin || base.repeat
  )
  if (!keepPosition && !keepOthers) return null
  return base
}

function buildMirrorWallpaperStyle(
  background: Mirror['background'] | string | null | undefined
): CSSProperties | undefined {
  const parsed = parseMirrorBackground(background)
  const image = parsed?.image?.trim()
  if (!image) return undefined

  const escaped = image.replace(/["\\]/g, '\\$&')
  const scrim = 'color-mix(in oklab, var(--background) 18%, transparent)'
  return {
    backgroundImage: `linear-gradient(${scrim}, ${scrim}), url("${escaped}")`,
    backgroundSize: parsed?.size ?? 'cover',
    backgroundPosition: parsed?.position ?? 'center',
    backgroundRepeat: parsed?.repeat ?? 'no-repeat'
  }
}

async function syncWallpaperTile(tileURL: string | null): Promise<void> {
  const store = useMirrorStore.getState()
  const tile = store.magneticTiles.find(function (item) {
    return item.component === 'wallpaper'
  })
  if (!tile || tile.url === tileURL) return
  try {
    await store.toUpdateMagneticTile([{ key: tile.id, change: { url: tileURL } }])
  } catch (error) {
    console.warn('[wallpaper] 同步壁纸磁贴失败', error)
  }
}

/** 把图片写进当前镜像壁纸，并回写壁纸磁贴的 url（画册首格 / 再次打开定位）。 */
async function applyMirrorWallpaper(mirror: Mirror, image: string | null): Promise<void> {
  const background = buildMirrorBackgroundChange(mirror.background, image)
  await useMirrorStore.getState().toUpdateMirror([{ key: mirror.id, change: { background } }])
  await syncWallpaperTile(image)
}

export {
  applyMirrorWallpaper,
  buildMirrorBackgroundChange,
  buildMirrorWallpaperStyle,
  findMirrorWallpaper,
  parseMirrorBackground
}
