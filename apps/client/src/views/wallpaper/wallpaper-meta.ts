import type { WallpaperSource } from '@/features/magnetic-tiles/wallpaper/remote'

interface WallpaperSourceMeta {
  id: WallpaperSource
  label: string
  description: string
  /** 许可摘要：侧栏与详情统一展示 */
  note: string
  /** 详情 / 徽标里的短许可 */
  short: string
  icon: string
}

const WALLPAPER_SOURCES: readonly WallpaperSourceMeta[] = [
  {
    id: 'commons',
    label: '维基共享精选',
    description: '风景与城市',
    note: '维基共享精选 · CC BY / CC BY-SA，可商用，须署名',
    short: 'CC BY / CC BY-SA',
    icon: 'lucide:image'
  },
  {
    id: 'nasa',
    label: 'NASA 图像库',
    description: '星球与深空',
    note: 'NASA 公有领域 · 可商用，须署名 NASA',
    short: '公有领域',
    icon: 'lucide:rocket'
  },
  {
    id: 'bing',
    label: '必应每日壁纸',
    description: '每日一图',
    note: '必应每日 · 版权归摄影师，只适合个人壁纸',
    short: '摄影师版权',
    icon: 'lucide:calendar'
  }
]

const WALLPAPER_SOURCE_BY_ID: Record<WallpaperSource, WallpaperSourceMeta> = {
  commons: WALLPAPER_SOURCES[0],
  nasa: WALLPAPER_SOURCES[1],
  bing: WALLPAPER_SOURCES[2]
}

export { WALLPAPER_SOURCES, WALLPAPER_SOURCE_BY_ID }
export type { WallpaperSourceMeta }
