import { convertFileSrc } from '@tauri-apps/api/core'

import { GET_ASSETS } from '@/apis/album'
import {
  filterVisible,
  sortByCapturedAt,
  toGalleryMedia,
  type GalleryAsset
} from '@/views/gallery/model/media'

/** 大档拼贴最多 12 格（竖矩 lv4 = 3×4），缓存多取几张才不会在 lv4 上空一半 */
const PREVIEW_COUNT = 12

let cachedThumbs: string[] | null = null
let inflight: Promise<string[]> | null = null
/** invalidate 递增；in-flight resolve 时比对，避免写回已失效数据 */
let generation = 0

async function fetchGalleryThumbs(): Promise<string[]> {
  const assets = await GET_ASSETS<GalleryAsset[]>()
  const medias = sortByCapturedAt(
    filterVisible(
      assets
        .map(function (asset) {
          return toGalleryMedia(asset, convertFileSrc(asset.filePath))
        })
        .filter(function (media): media is NonNullable<typeof media> {
          return media !== null
        })
    )
  ).slice(0, PREVIEW_COUNT)
  return medias.map(function (media) {
    return media.src
  })
}

function readGalleryMarkerThumbs() {
  return cachedThumbs
}

/** 图库 marker 缩略图；模块缓存避免 Activity 再 visible 时重复 IPC */
function fetchGalleryMarkerThumbs(): Promise<string[]> {
  if (cachedThumbs !== null) return Promise.resolve(cachedThumbs)
  if (inflight) return inflight
  const requestGeneration = generation
  inflight = fetchGalleryThumbs()
    .then(function (thumbs) {
      if (requestGeneration !== generation) return thumbs
      cachedThumbs = thumbs
      return thumbs
    })
    .catch(function (error) {
      console.warn('[gallery] 缩略图加载失败:', error)
      if (requestGeneration !== generation) return []
      return []
    })
    .finally(function () {
      if (requestGeneration === generation) inflight = null
    })
  return inflight
}

/**
 * 仅 /preview/tiles 使用：无 IPC 的浏览器预览里塞样例图，
 * 才能在 lv1–lv4 各档看到真实拼贴密度。生产路径不调用。
 */
function setGalleryMarkerThumbsForPreview(next: string[] | null) {
  generation += 1
  cachedThumbs = next
  inflight = null
}

/** 图库内容变更后清缓存，下次 marker mount 再读 */
function invalidateGalleryMarkerThumbs() {
  generation += 1
  cachedThumbs = null
  inflight = null
}

export {
  fetchGalleryMarkerThumbs,
  invalidateGalleryMarkerThumbs,
  readGalleryMarkerThumbs,
  setGalleryMarkerThumbsForPreview
}
