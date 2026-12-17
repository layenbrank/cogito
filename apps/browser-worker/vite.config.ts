/**
 * 浏览器 worker 的构建配置（Vite 8 / Rolldown，产物为单文件 CJS 供 SEA 注入）。
 *
 * 与 agentd 相同：`ssr.noExternal` 让 playwright-core 进 bundle，`inlinePlaywrightJSON`
 * 在构建期内联 playwright 运行时读取的两份包数据，运行期不再读盘。
 */

import { defineConfig, type Plugin } from 'vite'

import { PLAYWRIGHT_BROWSERS, PLAYWRIGHT_PACKAGE } from './src/playwright-data.ts'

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
        entryFileNames: 'worker.cjs',
        codeSplitting: false
      }
    }
  }
})
