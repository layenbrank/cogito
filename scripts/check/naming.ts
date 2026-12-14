#!/usr/bin/env node
/**
 * 命名棘轮：`sessionId` / `threadId` / … 这类本地标识符必须全大写缩写
 * （`sessionID` / `threadID`），见 AGENTS.md 的命名约定。
 *
 * 为什么用「只减不增」而不是一次性全改：范围里还有上千处存量，整体重命名会淹没真正的
 * 行为改动，评审无法分辨。这里把当前值冻结成基线，新增代码一旦写 `xxxId` 就非零退出；
 * 存量随批次自然下降，降下来后跑 `--update-baseline` 收紧。线格式字段
 * （ACP `sessionId`、HTTP `thread_id`、Rust 命令参数 `acpSessionId`）不在此列 ——
 * 它们出现在字符串与 JSON 键里，本脚本只扫 TS 源码里的标识符形态，误伤由 `--list` 核对。
 *
 * 用法：
 *   node scripts/check/naming.ts                   # 门禁模式
 *   node scripts/check/naming.ts --list            # 打印每个文件的计数
 *   node scripts/check/naming.ts --update-baseline # 收紧基线
 */
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..', '..')
const BASELINE_PATH = join(HERE, 'naming.baseline.json')

const SCAN_ROOTS = [
  'apps/client/src/features/agent',
  'apps/client/src/views/agent',
  'apps/client/src/shared',
  'apps/agentd/src'
]
const SKIP_DIRS = new Set(['node_modules', 'dist', 'coverage', '.turbo'])
const TEST_FILE = /\.(test|spec)\.tsx?$/

/** 违规形态：小写 `Id` 结尾的常见领域标识符 */
const OFFENDERS: readonly RegExp[] = [
  /\b(sessionId|threadId|runId|clientId|toolCallId|requestId|messageId|blockId|providerId|modelId|workspaceId|folderId|usageId)\b/g
]

const IGNORE = [/\.d\.ts$/]

function toPosix(path: string): string {
  return path.split(sep).join('/')
}

function walk(dir: string, out: string[]): string[] {
  if (!existsSync(dir)) return out
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue
      walk(full, out)
      continue
    }
    if (!/\.tsx?$/.test(entry.name)) continue
    if (IGNORE.some(pattern => pattern.test(entry.name))) continue
    out.push(full)
  }
  return out
}

function countOffenders(file: string): number {
  const source = readFileSync(file, 'utf8')
  let count = 0
  for (const pattern of OFFENDERS) {
    const matches = source.match(pattern)
    count += matches ? matches.length : 0
  }
  return count
}

function collect() {
  const perFile = new Map()
  let total = 0
  for (const root of SCAN_ROOTS) {
    for (const file of walk(join(ROOT, root), [])) {
      if (TEST_FILE.test(file)) continue
      const count = countOffenders(file)
      if (count === 0) continue
      perFile.set(toPosix(relative(ROOT, file)), count)
      total += count
    }
  }
  return { total, perFile }
}

function readBaseline(): { version: number; total: number; files: Record<string, number> } {
  if (!existsSync(BASELINE_PATH)) return { version: 1, total: 0, files: {} }
  const parsed = JSON.parse(readFileSync(BASELINE_PATH, 'utf8'))
  return { version: parsed.version ?? 1, total: parsed.total ?? 0, files: parsed.files ?? {} }
}

function main() {
  const args = new Set(process.argv.slice(2))
  const { total, perFile } = collect()

  if (args.has('--update-baseline')) {
    const files = Object.fromEntries([...perFile.entries()].sort())
    writeFileSync(BASELINE_PATH, JSON.stringify({ version: 1, total, files }, null, 2) + '\n')
    process.stdout.write(`naming: 基线已更新（${total} 处女格式 Id，${perFile.size} 个文件）\n`)
    return 0
  }

  if (args.has('--list')) {
    const top = [...perFile.entries()].sort(function (a, b) { return b[1] - a[1] }).slice(0, 25)
    for (const [file, count] of top) process.stdout.write(`${String(count).padStart(4)}  ${file}\n`)
    process.stdout.write(`\n合计 ${total} 处 / ${perFile.size} 个文件\n`)
    return 0
  }

  const baseline = readBaseline()
  if (total <= baseline.total) {
    const reduced = baseline.total - total
    process.stdout.write(
      `naming: 通过（${total} 处，基线 ${baseline.total}${reduced > 0 ? `，已减少 ${reduced}` : ''}）\n`
    )
    if (reduced > 0) {
      process.stdout.write('naming: 存量已下降，可运行 `node scripts/check/naming.ts --update-baseline` 收紧\n')
    }
    return 0
  }

  process.stderr.write(
    `naming: 新增 ${total - baseline.total} 处小写 Id（当前 ${total}，基线 ${baseline.total}）\n`
  )
  const offenders = [...perFile.entries()]
    .filter(([file, count]) => count > (baseline.files[file] ?? 0))
    .sort(function (a, b) { return b[1] - a[1] })
    .slice(0, 15)
  for (const [file, count] of offenders) {
    process.stderr.write(`  - ${file}：${baseline.files[file] ?? 0} → ${count}\n`)
  }
  process.stderr.write('naming: 标识符请写全大写缩写（sessionID / threadID / toolCallID …）\n')
  return 1
}

process.exitCode = main()
