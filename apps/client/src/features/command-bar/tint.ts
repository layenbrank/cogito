/**
 * 结果行的点缀色（图标井 + 类型标签）。
 *
 * 为什么这么克制：列表底是 `--popover`，行高亮只用中性的 `foreground` 叠加；
 * 彩色如果也参与选中态，就会和搜索框的主色描边抢注意力。所以彩色只落在 10% 底的
 * 小色块上（图标井 24/32px、标签胶囊），一眼能分出「文件夹 / 代码 / 图片 / 网页」。
 *
 * 类名全是字面量：Tailwind 扫源码时看不到 `text-${hue}-600` 这种运行时拼出来的类。
 */
import type { Hit, HitDomain } from '@/features/command-bar/types'

interface HitTint {
  /** 图标井：背后那块 24 / 32px 的圆角色块 */
  well: string
  /** 行尾类型标签（扩展名 / 域标签） */
  badge: string
}

/**
 * 图标井和标签共用一支色，只是文字深度不同：
 * 井要压住图标（600/400），标签要能读（700/300）。
 * 深浅两套取自仓库既有写法（`aside-busy.tsx` 的 `bg-violet-500/10 text-violet-700 dark:text-violet-300`）。
 */
const TINT = {
  amber: {
    well: 'bg-amber-500/10 text-amber-600 dark:text-amber-400',
    badge: 'bg-amber-500/10 text-amber-700 dark:text-amber-300'
  },
  sky: {
    well: 'bg-sky-500/10 text-sky-600 dark:text-sky-400',
    badge: 'bg-sky-500/10 text-sky-700 dark:text-sky-300'
  },
  indigo: {
    well: 'bg-indigo-500/10 text-indigo-600 dark:text-indigo-400',
    badge: 'bg-indigo-500/10 text-indigo-700 dark:text-indigo-300'
  },
  violet: {
    well: 'bg-violet-500/10 text-violet-600 dark:text-violet-400',
    badge: 'bg-violet-500/10 text-violet-700 dark:text-violet-300'
  },
  fuchsia: {
    well: 'bg-fuchsia-500/10 text-fuchsia-600 dark:text-fuchsia-400',
    badge: 'bg-fuchsia-500/10 text-fuchsia-700 dark:text-fuchsia-300'
  },
  orange: {
    well: 'bg-orange-500/10 text-orange-600 dark:text-orange-400',
    badge: 'bg-orange-500/10 text-orange-700 dark:text-orange-300'
  },
  rose: {
    well: 'bg-rose-500/10 text-rose-600 dark:text-rose-400',
    badge: 'bg-rose-500/10 text-rose-700 dark:text-rose-300'
  },
  emerald: {
    well: 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400',
    badge: 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
  },
  /** 命令：跟着主色走，不另开一支 */
  primary: {
    well: 'bg-primary/10 text-primary',
    badge: 'bg-primary/10 text-primary'
  }
} satisfies Record<string, HitTint>

type Hue = keyof typeof TINT

/** 文件按扩展名图标分流：同在 `file` 域，代码 / 图片 / 压缩包本来就不该同色 */
const ICON_HUE: Record<string, Hue> = {
  'lucide:folder': 'amber',
  'lucide:file-code': 'sky',
  'lucide:file-json': 'indigo',
  'lucide:file-text': 'violet',
  'lucide:file-image': 'fuchsia',
  'lucide:file-archive': 'orange',
  'lucide:file-video': 'rose',
  'lucide:file-audio': 'emerald'
}

/** 其余域各给一支色；`null` = 保持中性灰（未知文件类型不值得为它编个颜色） */
const DOMAIN_HUE: Record<HitDomain, Hue | null> = {
  tile: 'violet',
  collection: 'amber',
  navigation: 'sky',
  agent: 'indigo',
  calendar: 'rose',
  reminder: 'orange',
  gallery: 'fuchsia',
  knowledge: 'emerald',
  file: null,
  command: 'primary',
  web: 'sky'
}

/**
 * 命中行的配色；返回 `null` 时调用方沿用中性 `bg-muted/70 text-muted-foreground`。
 *
 * 只有 `file` 域按图标细分：别的域里也会出现 `lucide:file-text` 这类图标
 * （比如知识库条目），拿图标定色会让「同域不同色」，所以先按域、文件再按图标。
 */
function findHitTint(hit: Hit): HitTint | null {
  if (hit.domain !== 'file') {
    const hue = DOMAIN_HUE[hit.domain]
    return hue === null ? null : TINT[hue]
  }

  const icon = hit.icon
  if (icon === undefined) return null
  const hue = ICON_HUE[icon]
  return hue === undefined ? null : TINT[hue]
}

export { findHitTint }
export type { HitTint }
