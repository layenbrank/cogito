/**
 * 图标集合注册。
 *
 * 只注册 `pnpm icons` 生成的子集（139 KB 左右）：这里曾经整包 addCollection 三套官方全集
 * （mdi + ant-design + lucide ≈ 4.5 MB JSON），全落在启动路径上——首帧要等几千个用不到的图标。
 */
import { addCollection } from '@iconify/react/offline'

import ProviderLogos from '@cogito/shared/provider-logos.json'
import IconSubset from '@/assets/iconify-subset.json'

import type { Plugin } from './plugin.ts'

function registerIcons(): void {
  for (const collection of IconSubset) {
    addCollection(collection as unknown as Parameters<typeof addCollection>[0])
  }
  // 模型接入的品牌图标（simple-icons 子集，见 shared 的 assets/icons/provider-logos.json）
  addCollection(ProviderLogos)
}

const iconsPlugin: Plugin = {
  name: 'icons',
  blocking: true,
  setup: registerIcons
}

export { iconsPlugin }
