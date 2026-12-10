/**
 * agentd 的构建配置（Vite 8，底层就是 Rolldown）。
 *
 * 产物约束全部来自 SEA（`scripts/build-sea.ts`）：
 * 1. **单文件 CJS，且扩展名必须是 `.cjs`**：SEA 只按 CJS 执行入口、只注入一个脚本。
 *    实测（node 24.18，注入后直接运行）：`format: 'es'` + `main.mjs`、以及 CJS 内容但
 *    命名为 `main.js`，两者都在启动瞬间崩 `FATAL ERROR: v8::ToLocalChecked Empty MaybeLocal`
 *    （栈在 `node::LoadEnvironment`，建 ESM module record 失败），与上层 `package.json`
 *    的 `"type"` 无关；同内容改名 `main.cjs` 则正常。所以 `format: 'cjs'` 与
 *    `entryFileNames: 'main.cjs'` 两条都是 SEA 的硬约束，不是风格选择；
 * 2. **依赖必须进 bundle**：Vite 的 SSR 构建默认 external 依赖，而 SEA 里没有
 *    `node_modules` —— 不写 `ssr.noExternal: true`，产物里会留下
 *    `require('playwright-core')` / `require('express')`，打包版启动即崩；
 * 3. **不 minify**：保持与旧 rolldown 产物同一形状，方便对 SEA 故障做字节级比对。
 *
 * `resolve.tsconfigPaths` 让 `tsconfig.json` 的 `paths` 成为别名的**唯一来源**：
 * `tsc --noEmit`、`vite build`、`vitest`（`vitest.workspace.ts` 认 `vite.config.*`）
 * 三处共用一份 `@/*` 声明，不再在打包配置里手抄一遍。
 */

import { defineConfig, type Plugin } from 'vite'

import { PLAYWRIGHT_BROWSERS, PLAYWRIGHT_PACKAGE } from './src/browser/playwright-data.ts'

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

function inlinePlaywrightJSON(): Plugin {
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

export default defineConfig({
  resolve: {
    tsconfigPaths: true
  },
  ssr: {
    noExternal: true
  },
  plugins: [inlinePlaywrightJSON()],
  build: {
    ssr: 'src/main.ts',
    target: 'node24',
    outDir: 'dist',
    emptyOutDir: true,
    minify: true,
    reportCompressedSize: false,
    rolldownOptions: {
      output: {
        format: 'cjs',
        entryFileNames: 'main.cjs',
        codeSplitting: false
      }
    }
  }
})
