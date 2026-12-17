import { documentDir, dirname } from '@tauri-apps/api/path'
import { open, save } from '@/shared/ipc/dialog'
import {
  exists,
  mkdir,
  readDir,
  readTextFile,
  remove,
  rename,
  writeFile,
  writeTextFile,
  type DirEntry
} from '@tauri-apps/plugin-fs'

import {
  findFileName,
  findParentDir,
  isMarkdownName,
  isPathInsideRoot,
  isSamePath,
  joinPath,
  normalizeSeparators
} from '@/views/knowledge/lib/path.ts'

/** 单目录可见条目上限，超出需「加载更多」（对齐 VS Code explorer.fileLimit 思路） */
const TREE_PAGE_SIZE = 200

interface TreeEntry {
  name: string
  path: string
  isDirectory: boolean
}

/** 按绝对路径缓存已排序的目录条目，避免二次展开 / Load more 重复 readDir */
const dirListCache = new Map<string, TreeEntry[]>()

function clearDirListCache(absolutePath?: string): void {
  if (!absolutePath) {
    dirListCache.clear()
    return
  }
  const key = normalizeSeparators(absolutePath).replace(/\/+$/, '')
  dirListCache.delete(key)
}

async function findDefaultRoot(): Promise<string> {
  return documentDir()
}

async function readMarkdownFile(path: string): Promise<string> {
  return readTextFile(path)
}

async function writeMarkdownFile(path: string, content: string): Promise<void> {
  await writeTextFile(path, content)
}

async function pickOpenMarkdown(): Promise<string | null> {
  const selected = await open({
    multiple: false,
    filters: [
      {
        name: '文档 / 资料',
        extensions: ['md', 'markdown', 'mdx', 'txt', 'pdf', 'png', 'jpg', 'jpeg', 'webp', 'gif']
      },
      { name: 'Markdown', extensions: ['md', 'markdown', 'mdx'] },
      { name: '全部', extensions: ['*'] }
    ]
  })
  if (!selected || Array.isArray(selected)) return null
  return selected
}

async function pickSaveMarkdown(suggestedName = 'untitled.md'): Promise<string | null> {
  const target = await save({
    defaultPath: suggestedName,
    filters: [{ name: 'Markdown', extensions: ['md'] }]
  })
  return target
}

async function pickRootDirectory(): Promise<string | null> {
  const selected = await open({
    directory: true,
    multiple: false,
    // 必须递归授权：否则只能列根目录，展开子目录会报 forbidden path
    recursive: true
  })
  if (!selected || Array.isArray(selected)) return null
  return selected
}

/** Tauri fs 的「不在授权 scope 内」错误：重启后恢复的旧目录会命中这条 */
function isForbiddenPathError(error: unknown): boolean {
  return error instanceof Error && error.message.includes('forbidden path')
}

interface ListMarkdownEntriesOptions {
  offset?: number
  limit?: number
  /** 仅在无缓存全量列表上过滤；优先由 UI 对已加载节点做客户端过滤 */
  query?: string
}

interface ListMarkdownEntriesResult {
  entries: TreeEntry[]
  hasMore: boolean
  total: number
}

function mapDirEntry(entry: DirEntry, relative: string): TreeEntry | null {
  // 对齐 llm_wiki entry_is_visible：默认隐藏点文件；raw/sources 可含 pdf/图/剪藏等
  if (!entry.name || entry.name.startsWith('.')) return null

  if (entry.isDirectory) {
    return {
      name: entry.name,
      path: relative ? `${relative}/${entry.name}` : entry.name,
      isDirectory: true
    }
  }

  // 目录内全部普通文件都展示（不再只留 md）
  if (!entry.isFile) return null
  return {
    name: entry.name,
    path: relative ? `${relative}/${entry.name}` : entry.name,
    isDirectory: false
  }
}

function findCacheKey(absolute: string): string {
  return normalizeSeparators(absolute).replace(/\/+$/, '')
}

async function findSortedDirEntries(
  root: string,
  relative: string,
  absolute: string
): Promise<TreeEntry[]> {
  const cacheKey = findCacheKey(absolute)
  const cached = dirListCache.get(cacheKey)
  if (cached) return cached

  const dirEntries: DirEntry[] = await readDir(absolute)
  const mapped: TreeEntry[] = []
  for (const entry of dirEntries) {
    const item = mapDirEntry(entry, relative)
    if (item) mapped.push(item)
  }

  mapped.sort(function (a, b) {
    if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1
    return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })
  })

  dirListCache.set(cacheKey, mapped)
  return mapped
}

async function listMarkdownEntries(
  root: string,
  relative: string,
  options: ListMarkdownEntriesOptions = {}
): Promise<ListMarkdownEntriesResult> {
  const offset = options.offset ?? 0
  const limit = options.limit ?? TREE_PAGE_SIZE
  const query = options.query?.trim().toLowerCase() ?? ''

  const absolute = relative ? joinPath(root, relative) : root
  if (!isPathInsideRoot(root, absolute)) {
    throw new Error('Path escapes workspace root')
  }

  let mapped = await findSortedDirEntries(root, relative, absolute)

  if (query) {
    mapped = mapped.filter(function (item) {
      if (item.isDirectory) return true
      return item.name.toLowerCase().includes(query)
    })
  }

  const total = mapped.length
  const entries = mapped.slice(offset, offset + limit)
  return {
    entries,
    hasMore: offset + entries.length < total,
    total
  }
}

async function insertMarkdownFile(
  root: string,
  relativeDir: string,
  name: string,
  content = '# New note\n\n'
): Promise<string> {
  const fileName = isMarkdownName(name) ? name : `${name}.md`
  const relative = relativeDir ? `${relativeDir}/${fileName}` : fileName
  const absolute = joinPath(root, relative)
  if (!isPathInsideRoot(root, absolute)) {
    throw new Error('Path escapes workspace root')
  }
  const parent = relativeDir ? joinPath(root, relativeDir) : root
  const hasParent = await exists(parent)
  if (!hasParent) {
    await mkdir(parent, { recursive: true })
  }
  await writeTextFile(absolute, content)
  clearDirListCache(parent)
  return absolute
}

async function insertMarkdownFolder(
  root: string,
  relativeDir: string,
  name: string
): Promise<string> {
  const folderName = name.trim().replace(/[/\\]/g, '')
  if (!folderName) {
    throw new Error('Empty folder name')
  }
  const relative = relativeDir ? `${relativeDir}/${folderName}` : folderName
  const absolute = joinPath(root, relative)
  if (!isPathInsideRoot(root, absolute)) {
    throw new Error('Path escapes workspace root')
  }
  await mkdir(absolute, { recursive: false })
  const parent = relativeDir ? joinPath(root, relativeDir) : root
  clearDirListCache(parent)
  return absolute
}

async function renameMarkdownPath(fromPath: string, toPath: string, root: string): Promise<void> {
  if (!isPathInsideRoot(root, fromPath) || !isPathInsideRoot(root, toPath)) {
    throw new Error('Path escapes workspace root')
  }
  await rename(fromPath, toPath)
  clearDirListCache(findParentDir(fromPath))
  clearDirListCache(findParentDir(toPath))
}

/**
 * 把文件/文件夹移动到目标目录（拖拽用）：
 * - 目标就是当前父目录 → 原样返回
 * - 文件夹不能移进自己或自己的子目录
 * - 重名自动加 `-2` 后缀，不覆盖现有文件
 */
async function moveMarkdownPath(
  fromPath: string,
  targetDir: string,
  root: string
): Promise<string> {
  if (!isPathInsideRoot(root, fromPath) || !isPathInsideRoot(root, targetDir)) {
    throw new Error('Path escapes workspace root')
  }
  const sourceParent = findParentDir(fromPath)
  if (isSamePath(sourceParent, targetDir)) return fromPath
  if (isPathInsideRoot(fromPath, targetDir)) {
    throw new Error('Cannot move a folder into itself')
  }
  const fileName = findFileName(fromPath)
  const dot = fileName.lastIndexOf('.')
  const base = dot > 0 ? fileName.slice(0, dot) : fileName
  const ext = dot > 0 ? fileName.slice(dot) : ''
  let target = joinPath(targetDir, fileName)
  let index = 2
  while (await exists(target)) {
    if (index > 100) throw new Error('Too many duplicate names')
    target = joinPath(targetDir, `${base}-${index}${ext}`)
    index += 1
  }
  await rename(fromPath, target)
  clearDirListCache(sourceParent)
  clearDirListCache(targetDir)
  return target
}

async function removeMarkdownPath(
  path: string,
  root: string,
  options: { recursive?: boolean } = {}
): Promise<void> {
  if (!isPathInsideRoot(root, path)) {
    throw new Error('Path escapes workspace root')
  }
  await remove(path, { recursive: options.recursive ?? false })
  clearDirListCache(findParentDir(path))
}

async function ensureAssetsDir(docPath: string): Promise<string> {
  const parent = await dirname(docPath)
  const assets = joinPath(parent, 'assets')
  const hasDir = await exists(assets)
  if (!hasDir) {
    await mkdir(assets, { recursive: true })
  }
  return assets
}

async function writeBinaryBesideDoc(
  docPath: string,
  fileName: string,
  bytes: Uint8Array
): Promise<string> {
  const assets = await ensureAssetsDir(docPath)
  const absolute = joinPath(assets, fileName)
  await writeFile(absolute, bytes)
  return `assets/${fileName}`
}

function findDisplayTitle(path: string | null, isDirty: boolean): string {
  const name = path ? findFileName(path) : 'Untitled'
  return isDirty ? `${name} *` : name
}

export {
  TREE_PAGE_SIZE,
  clearDirListCache,
  findDefaultRoot,
  readMarkdownFile,
  writeMarkdownFile,
  pickOpenMarkdown,
  pickSaveMarkdown,
  pickRootDirectory,
  listMarkdownEntries,
  insertMarkdownFile,
  insertMarkdownFolder,
  renameMarkdownPath,
  moveMarkdownPath,
  removeMarkdownPath,
  ensureAssetsDir,
  writeBinaryBesideDoc,
  isForbiddenPathError,
  findDisplayTitle,
  normalizeSeparators
}

export type { TreeEntry, ListMarkdownEntriesOptions, ListMarkdownEntriesResult }
