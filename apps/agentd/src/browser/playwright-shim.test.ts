/**
 * 守着 `playwright-shim.ts` 里的内联数据：升级 `playwright-core` 后必须同步。
 *
 * 只看版本号就够：`browsers.json` 的内容只在「构造 Registry」时被读，字段缺失会立刻抛
 * （见 shim 注释），而版本号变了一定要人工核对一遍字段。
 */

import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'

import { describe, expect, it } from 'vitest'

import { PLAYWRIGHT_VERSION } from '@/browser/playwright-shim'

const requireFromHere = createRequire(import.meta.url)

function readInstalledPackage(): { version: string } {
  const file = requireFromHere.resolve('playwright-core/package.json')
  return JSON.parse(readFileSync(file, 'utf8')) as { version: string }
}

describe('playwright shim', function () {
  it('内联版本与实际安装的 playwright-core 一致', function () {
    expect(readInstalledPackage().version).toBe(PLAYWRIGHT_VERSION)
  })

  it('dependencies 里锁的是 playwright-core（不带浏览器下载）', function () {
    const pkg = JSON.parse(readFileSync(requireFromHere.resolve('../../package.json'), 'utf8')) as {
      dependencies: Record<string, string>
    }
    expect(pkg.dependencies['playwright-core']).toBeTruthy()
    expect(pkg.dependencies['playwright']).toBeUndefined()
  })
})
