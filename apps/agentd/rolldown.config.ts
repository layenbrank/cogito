/**
 * agentd 的 rolldown 构建配置。
 *
 * 除了等价于原来的 CLI（`src/main.ts` → `dist/main.cjs`，CJS、node、不分 chunk），
 * 只多做一件事：把 `playwright-core` 里「运行期从包目录读 `package.json` /
 * `browsers.json`」的两处 `require(path.join(...))` 在**构建期**内联掉。
 *
 * 为什么必须构建期做：SEA 里没有 `node_modules`，而这两处是**动态绝对路径**的
 * `require`。rolldown 打 CJS 时会把它编成自家的 `__require`，运行到那一步直接抛
 * `No such built-in module: <那个绝对路径>`（`playwright-shim.ts` 的 `Module._load`
 * 钩子拦不到 —— 请求根本没走 Node 的 `require`）。内联之后这两处变成普通对象字面量，
 * 运行期不再碰磁盘，打包版和 `pnpm dev` 都不会再触发。
 *
 * 该配置不进 `tsconfig` 的 `include`（只被 rolldown 在构建时加载），所以这里不引入
 * `Plugin` 类型标注，避免类型与 rolldown 内部版本耦合。
 */

import { PLAYWRIGHT_BROWSERS, PLAYWRIGHT_PACKAGE } from './src/browser/playwright-data'

/**
 * 只匹配「包根」那两处动态 require：
 * `require(<ident>.join(packageRoot, "package.json" | "browsers.json"))`。
 *
 * `<ident>` 用 `[\w$.]+` 覆盖 `path` / `node_path` / `import_path8.default` 等重命名。
 *
 * **不碰**这两处：
 * - `require(<ident>.join(browser.referenceDir, "package.json"))`（读某个已下载浏览器的
 *   版本）；
 * - `require(<ident>.join(linkTarget, "browsers.json"))`（读 node_modules 里别家包）。
 * 它们只在 install/launch 时走，我们 `connectOverCDP` 永不触发，且换成 playwright 包
 * 数据是错误的。
 */
const PACKAGE_JSON_REQUIRE =
  /require\(\s*[\w$.]+\.join\(\s*packageRoot\s*,\s*(['"])package\.json\1\s*\)\s*\)/g
const BROWSERS_JSON_REQUIRE =
  /require\(\s*[\w$.]+\.join\(\s*packageRoot\s*,\s*(['"])browsers\.json\1\s*\)\s*\)/g

function inlinePlaywrightJson() {
  return {
    name: 'cogito:inline-playwright-json',
    transform(code: string, id: string) {
      if (!id.includes('playwright-core')) return null
      if (!code.includes('packageRoot')) return null
      const packageLiteral = `(${JSON.stringify(PLAYWRIGHT_PACKAGE)})`
      const browsersLiteral = `(${JSON.stringify(PLAYWRIGHT_BROWSERS)})`
      const next = code
        .replace(PACKAGE_JSON_REQUIRE, function () {
          return packageLiteral
        })
        .replace(BROWSERS_JSON_REQUIRE, function () {
          return browsersLiteral
        })
      return next === code ? null : { code: next, map: null }
    }
  }
}

export default {
  input: 'src/main.ts',
  platform: 'node',
  plugins: [inlinePlaywrightJson()],
  output: {
    file: 'dist/main.cjs',
    format: 'cjs',
    // 等价于 CLI 的 `--no-codeSplitting`：SEA 只注入单个 main.cjs，多 chunk 加载不了
    codeSplitting: false
  }
}
