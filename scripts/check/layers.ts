#!/usr/bin/env node
/**
 * 分层边界检查：依赖方向 + 循环依赖。
 *
 * 为什么需要它：`eslint` 只能表达「这个目录不许 import 那个目录」的少量显式规则，
 * 而本仓真正要守的是**跨包方向**（packages 不许反向依赖 apps）、**层方向**
 * （service 不许碰 UI / Tauri / 适配器，agentd application 不许碰 infrastructure）
 * 与**没有循环**。这些用一条条 ESLint zone 写会散落三份配置，且无法表达循环。
 *
 * 判定用 `ts.preProcessFile`（只扫 import 说明符，不做类型检查），因此秒级完成。
 * 存量违规写入 `layers.baseline.json`，只减不增：新增违规、或基线里已修掉却未删除的
 * 条目都会非零退出 —— 前者防回潮，后者防基线变成永久豁免。
 *
 * 用法：
 *   node scripts/check/layers.ts                  # 检查
 *   node scripts/check/layers.ts --update-baseline
 *   node scripts/check/layers.ts --list           # 打印当前全部违规（不对比基线）
 */
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

import ts from 'typescript'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..', '..')
const BASELINE_PATH = join(HERE, 'layers.baseline.json')

const SCAN_ROOTS = ['apps/client/src', 'apps/agentd/src', 'packages']
const SKIP_DIRS = new Set([
  'node_modules',
  'dist',
  'dist-ssr',
  'dist-electron',
  'coverage',
  '.turbo',
  '.vite',
  'target',
  '.cache'
])
const SOURCE_EXT = ['.ts', '.tsx', '.mts', '.cts']
const TEST_FILE = /\.(test|spec)\.[cm]?tsx?$/

/** agentd 应用层不应直接依赖的顶层模块（批次 B7 收进 domain / infrastructure） */
const AGENTD_ROOT_MODULES = new Set([
  'approvals',
  'checkpointer',
  'db',
  'elicitations',
  'error-kind',
  'event-store',
  'events',
  'gate-store',
  'goal-store',
  'observability',
  'session-registry',
  'task-store',
  'validation'
])

interface ImportEntry {
  specifier: string
  typeOnly: boolean
  target: string | null
}

interface RuleContext extends ImportEntry {
  file: string
}

interface Rule {
  id: string
  describe: string
  hit(context: RuleContext): boolean
}

interface Baseline {
  version: number
  rules: Record<string, string[]>
  cycles: string[]
}

const packageExportCache = new Map<string, Map<string, string>>()

function toPosix(path: string): string {
  return path.split(sep).join('/')
}

function fromRoot(path: string): string {
  return toPosix(relative(ROOT, path))
}

function walk(dir: string, out: string[]): string[] {
  if (!existsSync(dir)) return out
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue
      walk(join(dir, entry.name), out)
      continue
    }
    if (!SOURCE_EXT.includes(entry.name.slice(entry.name.lastIndexOf('.')))) continue
    if (TEST_FILE.test(entry.name)) continue
    out.push(join(dir, entry.name))
  }
  return out
}

function readPackageExports(name: string): Map<string, string> {
  const cached = packageExportCache.get(name)
  if (cached) return cached
  const manifestPath = join(ROOT, 'packages', name, 'package.json')
  const map = new Map<string, string>()
  if (existsSync(manifestPath)) {
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
      exports?: Record<string, unknown>
    }
    for (const [key, value] of Object.entries(manifest.exports ?? {})) {
      if (typeof value === 'string') map.set(key, value)
    }
  }
  packageExportCache.set(name, map)
  return map
}

function toSourceBase(base: string): string[] {
  const candidates: string[] = []
  if (SOURCE_EXT.some(function (ext) { return base.endsWith(ext) })) candidates.push(base)
  for (const ext of SOURCE_EXT) candidates.push(base + ext)
  for (const ext of SOURCE_EXT) candidates.push(join(base, 'index' + ext))
  return candidates
}

function firstExisting(candidates: string[]): string | null {
  return candidates.find(existsSync) ?? null
}

/** 内部说明符 → 仓库内绝对路径；外部包 / Node 内建返回 null */
function resolveSpecifier(specifier: string, fromFile: string): string | null {
  const from = fromRoot(fromFile)
  const srcRoot = findSourceRoot(from)
  let base: string | null = null

  if (specifier.startsWith('@/')) {
    if (!srcRoot) return null
    base = join(ROOT, srcRoot, specifier.slice(2))
  } else if (specifier.startsWith('@cogito/')) {
    const rest = specifier.slice('@cogito/'.length)
    const slash = rest.indexOf('/')
    const name = slash === -1 ? rest : rest.slice(0, slash)
    const subpath = slash === -1 ? '.' : './' + rest.slice(slash + 1)
    const exportsMap = readPackageExports(name)
    const exported = exportsMap.get(subpath) ?? (subpath === '.' ? exportsMap.get('.') : null)
    if (exported) base = join(ROOT, 'packages', name, exported)
    else base = join(ROOT, 'packages', name, 'src', slash === -1 ? 'index' : rest.slice(slash + 1))
  } else if (specifier.startsWith('.')) {
    base = resolve(dirname(fromFile), specifier)
  } else {
    return null
  }

  const found = firstExisting(toSourceBase(base))
  return found ? fromRoot(found) : null
}

function findSourceRoot(repoRelativePath: string): string | null {
  if (repoRelativePath.startsWith('apps/client/src/')) return 'apps/client/src'
  if (repoRelativePath.startsWith('apps/agentd/src/')) return 'apps/agentd/src'
  const match = /^(packages\/[^/]+\/src)\//.exec(repoRelativePath)
  return match ? match[1] : null
}

function isBarePackage(specifier: string, name: string): boolean {
  return specifier === name || specifier.startsWith(name + '/')
}

function isServiceLayer(repoPath: string): boolean {
  return (
    /\/service\/[^/]+\.ts$/.test(repoPath) ||
    /\/service\/index\.ts$/.test(repoPath) ||
    /\/[^/]+\.service\.ts$/.test(repoPath)
  )
}

const RULES: Rule[] = [
  {
    id: 'packages-no-app',
    describe: 'packages/* 不得反向依赖 apps/* 或客户端 @/ 别名',
    hit(context) {
      if (!context.file.startsWith('packages/')) return false
      if (context.target?.startsWith('apps/')) return true
      if (context.specifier.includes('apps/')) return true
      if (!context.specifier.startsWith('@/')) return false
      // 包自己也可以声明 `@/*` 别名（packages/utils 就是）：解析到本包内部不算违规
      const pkgRoot = /^(packages\/[^/]+)\//.exec(context.file)?.[1]
      return !(pkgRoot && context.target?.startsWith(pkgRoot + '/'))
    }
  },
  {
    id: 'features-no-views',
    describe: 'features/* 不得引用 views/*',
    hit(context) {
      return (
        context.file.startsWith('apps/client/src/features/') &&
        Boolean(context.target?.startsWith('apps/client/src/views/'))
      )
    }
  },
  {
    id: 'stores-no-views',
    describe: 'stores/* 不得引用 views/*',
    hit(context) {
      return (
        context.file.startsWith('apps/client/src/stores/') &&
        Boolean(context.target?.startsWith('apps/client/src/views/'))
      )
    }
  },
  {
    id: 'port-no-views',
    describe: 'features/agent/port 不得引用 views/*',
    hit(context) {
      return (
        context.file.startsWith('apps/client/src/features/agent/port/') &&
        Boolean(context.target?.startsWith('apps/client/src/views/'))
      )
    }
  },
  {
    id: 'service-no-ui',
    describe: 'service 层不得依赖 views / Tauri / React / zustand',
    hit(context) {
      if (!context.file.startsWith('apps/client/src/')) return false
      if (!isServiceLayer(context.file)) return false
      return (
        Boolean(context.target?.startsWith('apps/client/src/views/')) ||
        isBarePackage(context.specifier, '@tauri-apps/api') ||
        isBarePackage(context.specifier, '@tauri-apps/plugin-fs') ||
        isBarePackage(context.specifier, '@tauri-apps/plugin-dialog') ||
        isBarePackage(context.specifier, '@tauri-apps/plugin-shell') ||
        context.specifier === 'react' ||
        context.specifier === 'react-dom' ||
        context.specifier === 'zustand'
      )
    }
  },
  {
    id: 'service-no-port-adapter',
    describe: 'service 层不得直接引用 port 适配器（应注入 repository）',
    hit(context) {
      if (!context.file.startsWith('apps/client/src/features/')) return false
      if (!isServiceLayer(context.file)) return false
      return Boolean(context.target?.includes('/features/agent/port/'))
    }
  },
  {
    id: 'agentd-application-no-infrastructure',
    describe: 'agentd application 不得在运行时引用 infrastructure（仅类型引用允许）',
    hit(context) {
      // `import type` 编译期擦除，不产生运行时耦合；端口以具体类的类型声明是常见的 DIP 写法
      if (context.typeOnly) return false
      return (
        context.file.startsWith('apps/agentd/src/application/') &&
        Boolean(context.target?.startsWith('apps/agentd/src/infrastructure/'))
      )
    }
  },
  {
    id: 'agentd-application-no-root',
    describe: 'agentd application 不得在运行时引用 src 顶层模块（仅类型引用允许）',
    hit(context) {
      if (context.typeOnly) return false
      if (!context.file.startsWith('apps/agentd/src/application/')) return false
      const match = /^apps\/agentd\/src\/([^/]+)\.ts$/.exec(context.target ?? '')
      return Boolean(match && AGENTD_ROOT_MODULES.has(match[1]))
    }
  }
]

function readImports(
  file: string,
  source: string
): Array<{ specifier: string; typeOnly: boolean }> {
  const scriptKind = file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  const sourceFile = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, scriptKind)
  const imports: Array<{ specifier: string; typeOnly: boolean }> = []

  function push(specifier: string, typeOnly: boolean): void {
    imports.push({ specifier, typeOnly })
  }

  function visit(node: ts.Node): void {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      push(node.moduleSpecifier.text, node.importClause?.isTypeOnly === true)
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      push(node.moduleSpecifier.text, node.isTypeOnly)
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference) &&
      node.moduleReference.expression &&
      ts.isStringLiteral(node.moduleReference.expression)
    ) {
      push(node.moduleReference.expression.text, node.isTypeOnly)
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length > 0 &&
      ts.isStringLiteral(node.arguments[0])
    ) {
      push(node.arguments[0].text, false)
    }
    ts.forEachChild(node, visit)
  }

  visit(sourceFile)
  return imports
}

function collectGraph(): Map<string, ImportEntry[]> {
  const files = SCAN_ROOTS.flatMap(function (root) {
    return walk(join(ROOT, root), [])
  })
  const edges = new Map<string, ImportEntry[]>()
  for (const file of files) {
    const repoFile = fromRoot(file)
    const source = readFileSync(file, 'utf8')
    const list: ImportEntry[] = []
    for (const imported of readImports(file, source)) {
      list.push({
        specifier: imported.specifier,
        typeOnly: imported.typeOnly,
        target: resolveSpecifier(imported.specifier, file)
      })
    }
    edges.set(repoFile, list)
  }
  return edges
}

function collectViolations(edges: Map<string, ImportEntry[]>): Map<string, string[]> {
  const grouped = new Map<string, string[]>()
  for (const [file, imports] of edges) {
    const seen = new Set<string>()
    for (const entry of imports) {
      for (const rule of RULES) {
        if (!rule.hit({ file, ...entry })) continue
        const key = file + ' -> ' + entry.specifier
        if (seen.has(rule.id + '\u0000' + key)) continue
        seen.add(rule.id + '\u0000' + key)
        const bucket = grouped.get(rule.id) ?? []
        bucket.push(key)
        grouped.set(rule.id, bucket)
      }
    }
  }
  for (const bucket of grouped.values()) bucket.sort()
  return grouped
}

/**
 * 计算循环时把目录 barrel（`index.ts`）从图上摘掉：
 * barrel 的「全量再导出」会让任何两条互引的业务链都闭成同一个巨型 SCC（实测 155 个文件），
 * 无法定位也无法收敛。摘掉 barrel 后仍保留真实业务文件之间的环；barrel 自身造成的环
 * 由 ESLint 的 `no-restricted-imports` 与代码评审兜住。
 */
function isBarrel(repoPath: string): boolean {
  return /\/index\.tsx?$/.test(repoPath)
}

/** Tarjan：返回长度 >1 或自环的强连通分量。类型导入与 barrel 不参与。 */
function findCycles(edges: Map<string, ImportEntry[]>): string[] {
  const indexByNode = new Map<string, number>()
  const lowByNode = new Map<string, number>()
  const onStack = new Set<string>()
  const stack: string[] = []
  const cycles: string[] = []
  let nextIndex = 0

  function runtimeTargets(node: string): string[] {
    return (edges.get(node) ?? [])
      .filter(function (entry) {
        return (
          !entry.typeOnly &&
          entry.target !== null &&
          edges.has(entry.target) &&
          !isBarrel(entry.target)
        )
      })
      .map(function (entry) {
        return entry.target as string
      })
  }

  function visit(node: string): void {
    indexByNode.set(node, nextIndex)
    lowByNode.set(node, nextIndex)
    nextIndex += 1
    stack.push(node)
    onStack.add(node)
    for (const next of runtimeTargets(node)) {
      if (!indexByNode.has(next)) {
        visit(next)
        lowByNode.set(node, Math.min(lowByNode.get(node) ?? 0, lowByNode.get(next) ?? 0))
      } else if (onStack.has(next)) {
        lowByNode.set(node, Math.min(lowByNode.get(node) ?? 0, indexByNode.get(next) ?? 0))
      }
    }
    if (lowByNode.get(node) !== indexByNode.get(node)) return
    const component: string[] = []
    for (;;) {
      const popped = stack.pop()
      if (popped === undefined) break
      onStack.delete(popped)
      component.push(popped)
      if (popped === node) break
    }
    const selfLoop = component.length === 1 && runtimeTargets(node).includes(node)
    if (component.length > 1 || selfLoop) cycles.push(component.sort().join('|'))
  }

  for (const node of edges.keys()) {
    if (isBarrel(node)) continue
    if (!indexByNode.has(node)) visit(node)
  }
  return cycles.sort()
}

function readBaseline(): Baseline {
  if (!existsSync(BASELINE_PATH)) return { version: 1, rules: {}, cycles: [] }
  const parsed = JSON.parse(readFileSync(BASELINE_PATH, 'utf8')) as Partial<Baseline>
  return {
    version: parsed.version ?? 1,
    rules: parsed.rules ?? {},
    cycles: Array.isArray(parsed.cycles) ? parsed.cycles : []
  }
}

function toBaseline(violations: Map<string, string[]>, cycles: string[]): Baseline {
  const rules: Record<string, string[]> = {}
  for (const rule of RULES) {
    const list = violations.get(rule.id) ?? []
    if (list.length > 0) rules[rule.id] = list
  }
  return { version: 1, rules, cycles }
}

function reportNew(label: string, items: string[]): void {
  if (items.length === 0) return
  process.stderr.write('\n' + label + '（' + items.length + '）\n')
  for (const item of items) process.stderr.write('  - ' + item + '\n')
}

function main(): number {
  const args = new Set(process.argv.slice(2))
  const edges = collectGraph()
  const violations = collectViolations(edges)
  const cycles = findCycles(edges)
  const totalViolations = Array.from(violations.values()).reduce(function (sum, list) {
    return sum + list.length
  }, 0)

  if (args.has('--update-baseline')) {
    writeFileSync(BASELINE_PATH, JSON.stringify(toBaseline(violations, cycles), null, 2) + '\n')
    process.stdout.write(
      'layers: 基线已更新（' + totalViolations + ' 条边界违规 / ' + cycles.length + ' 个循环）\n'
    )
    return 0
  }

  if (args.has('--list')) {
    for (const rule of RULES) {
      const list = violations.get(rule.id) ?? []
      process.stdout.write('\n[' + rule.id + '] ' + rule.describe + '（' + list.length + '）\n')
      for (const item of list) process.stdout.write('  - ' + item + '\n')
    }
    process.stdout.write('\n[cycles] 循环依赖（' + cycles.length + '）\n')
    for (const item of cycles) process.stdout.write('  - ' + item + '\n')
    return 0
  }

  const baseline = readBaseline()
  let failed = false

  for (const rule of RULES) {
    const current = violations.get(rule.id) ?? []
    const known = new Set(baseline.rules[rule.id] ?? [])
    const added = current.filter(function (item) {
      return !known.has(item)
    })
    const fixed = Array.from(known).filter(function (item) {
      return !current.includes(item)
    })
    if (added.length > 0) {
      failed = true
      reportNew('新增分层违规：' + rule.id + '（' + rule.describe + '）', added)
    }
    if (fixed.length > 0) {
      failed = true
      reportNew('基线已过期，请从 layers.baseline.json 删除：' + rule.id, fixed)
    }
  }

  const knownCycles = new Set(baseline.cycles)
  const addedCycles = cycles.filter(function (item) {
    return !knownCycles.has(item)
  })
  const fixedCycles = Array.from(knownCycles).filter(function (item) {
    return !cycles.includes(item)
  })
  if (addedCycles.length > 0) {
    failed = true
    reportNew('新增循环依赖', addedCycles)
  }
  if (fixedCycles.length > 0) {
    failed = true
    reportNew('循环依赖基线已过期，请从 layers.baseline.json 删除', fixedCycles)
  }

  if (failed) {
    process.stderr.write(
      '\nlayers: 未通过。新增违规请修代码；存量减少后请运行 ' +
        '`node scripts/check/layers.ts --update-baseline`。\n'
    )
    return 1
  }

  process.stdout.write(
    'layers: 通过（扫描 ' + edges.size + ' 个文件；基线内 ' + totalViolations +
      ' 条违规 / ' + cycles.length + ' 个循环）\n'
  )
  return 0
}

process.exitCode = main()
