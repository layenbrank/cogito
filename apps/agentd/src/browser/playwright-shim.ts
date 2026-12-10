/**
 * 让 `playwright-core` 能在单文件（SEA）里加载。
 *
 * 为什么需要：agentd 最终被打成一个 Node SEA 可执行文件（`dist/agentd.blob`），
 * 里面只有 `dist/main.cjs`，没有 `node_modules`。`playwright-core` 有两处**运行期**
 * 从磁盘读自身数据文件：
 *
 * ```js
 * const packageRoot = path.join(__dirname, '..')
 * const packageJSON = require(path.join(packageRoot, 'package.json'))
 * const browsersJSON = require(path.join(packageRoot, 'browsers.json'))
 * ```
 *
 * 打包后 `__dirname` 变成 exe 所在目录，`packageRoot` 是它的**上一级**（安装目录之外），
 * 于是 `require` 直接 `MODULE_NOT_FOUND`。这两份数据我们本来也不需要从磁盘取：
 * `package.json` 只用 `version`（客户端上报用），`browsers.json` 是下载浏览器用的注册表
 * （我们 `connectOverCDP` 接的是已存在的 WebView2，永不下载）。
 *
 * 所以：把这两份数据内联进来，在加载 playwright 之前挂一个 `Module._load` 钩子，
 * 把「算出来的那个路径」映射到内联数据。
 *
 * 约束（升级 playwright 时必读）：
 * 1. 本文件必须**先于** `playwright-core` 求值 —— `session.ts` 用动态 `import()` 加载它；
 * 2. 内联内容必须跟着版本更新：`playwright-shim.test.ts` 会比对安装版本，对不上就红；
 * 3. 只拦这两个文件名，且只拦「`__dirname/..` 下的这两个路径」——
 *    `__dirname` 与 playwright 自己算的是同一个（同一个 bundle），不会误伤别的模块。
 */

import Module from 'node:module'
import path from 'node:path'

import { PLAYWRIGHT_BROWSERS, PLAYWRIGHT_PACKAGE } from '@/browser/playwright-data'

export { PLAYWRIGHT_VERSION } from '@/browser/playwright-data'

let installed = false

/** `Module._load` 是内部 API，类型声明里没有，单独架一层 */
type ModuleLoader = {
  _load: (request: string, parent: NodeJS.Module | undefined, isMain: boolean) => unknown
}

/**
 * 挂上 `Module._load` 钩子。幂等，重复调用无副作用。
 *
 * 必须在 `import('playwright-core')` 之前调用。
 */
export function installPlaywrightShim(): void {
  if (installed) return
  installed = true

  // playwright 算 packageRoot 用的是 `__dirname/..`，我们与它在同一个 bundle 里，值相同
  const root = path.join(__dirname, '..')
  const virtuals = new Map<string, unknown>([
    [path.join(root, 'package.json'), PLAYWRIGHT_PACKAGE],
    [path.join(root, 'browsers.json'), PLAYWRIGHT_BROWSERS]
  ])

  const moduleLoader = Module as unknown as ModuleLoader
  const original = moduleLoader._load
  moduleLoader._load = function (
    this: unknown,
    request: string,
    parent: NodeJS.Module | undefined,
    isMain: boolean
  ): unknown {
    const hit = virtuals.get(request)
    if (hit !== undefined) return hit
    return original.call(this, request, parent, isMain)
  }
}
