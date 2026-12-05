/** Command Omnibar UI / 解析常量 */

import type { DomainFilter, HitDomain } from './types'

const RECENT_ID_PREFIX = 'recent:'

const OMNIBAR_UI = {
  PRIVATE_USE_CHARS: /[\uE000-\uF8FF]/g,
  URL_PATTERN:
    /^(?:https?:\/\/)?(?:[^@/\s]+@)?(?:localhost|(?:(?:25[0-5]|2[0-4]\d|1\d{2}|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d{2}|[1-9]?\d)|\[[0-9a-f:.]+\]|(?:[\w-]+\.)+[a-z]{2,})(?::\d{1,5})?(?:[/?#][^\s]*)?$/i,
  NAVIGATE_THROTTLE_MS: 150,
  NONE: -1,
  DEBOUNCE_MS: 180,
  LOCAL_LIMIT: 8,
  WEB_LIMIT: 8,
  FILE_LIMIT: 6,
  RECENT_LIMIT: 6,
  RAIL_MS: 260
} as const

/** 前缀 → 域过滤 */
const PREFIX_DOMAIN: Record<string, HitDomain> = {
  tile: 'tile',
  col: 'collection',
  collection: 'collection',
  nav: 'navigation',
  navigation: 'navigation',
  agent: 'agent',
  cal: 'calendar',
  calendar: 'calendar',
  rem: 'reminder',
  reminder: 'reminder',
  clock: 'reminder',
  gal: 'gallery',
  gallery: 'gallery',
  capture: 'gallery',
  md: 'knowledge',
  markdown: 'knowledge',
  memo: 'knowledge',
  file: 'file',
  files: 'file',
  cmd: 'command',
  command: 'command',
  web: 'web'
}

const DOMAIN_LABEL: Record<HitDomain | 'all', string> = {
  all: '全部',
  tile: '磁贴',
  collection: '集合',
  navigation: '网址',
  agent: 'Agent',
  calendar: '日程',
  reminder: '闹钟',
  gallery: '媒体',
  knowledge: '空间',
  file: '文件',
  command: '命令',
  web: 'Web'
}

/** 分类条图标：比纯文字更好认，卡片也才有足够高度做成可点区域 */
const DOMAIN_ICON: Record<DomainFilter, string> = {
  all: 'lucide:layers',
  tile: 'lucide:layout-grid',
  collection: 'lucide:folder',
  navigation: 'lucide:bookmark',
  agent: 'lucide:bot',
  calendar: 'lucide:calendar',
  reminder: 'lucide:alarm-clock',
  gallery: 'lucide:image',
  knowledge: 'lucide:book-open',
  file: 'lucide:file',
  command: 'lucide:terminal',
  web: 'lucide:globe'
}

/** 行尾标签：多数沿用分类文案，只有 web 用更口语的「网页」 */
function findDomainBadge(domain: HitDomain): string {
  return domain === 'web' ? '网页' : DOMAIN_LABEL[domain]
}

const DOMAIN_ORDER: HitDomain[] = [
  'tile',
  'collection',
  'navigation',
  'agent',
  'calendar',
  'reminder',
  'gallery',
  'knowledge',
  'file',
  'command',
  'web'
]

const FILTER_CHIPS: DomainFilter[] = [
  'all',
  'tile',
  'navigation',
  'agent',
  'calendar',
  'gallery',
  'knowledge',
  'file',
  'command',
  'web'
]

export {
  DOMAIN_ICON,
  DOMAIN_LABEL,
  DOMAIN_ORDER,
  FILTER_CHIPS,
  findDomainBadge,
  OMNIBAR_UI,
  PREFIX_DOMAIN,
  RECENT_ID_PREFIX
}
