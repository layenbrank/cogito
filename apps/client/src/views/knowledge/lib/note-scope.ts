/**
 * 笔记区范围：用户笔记统一落在 raw/sources；侧栏默认只展示这一支。
 *
 * 隐藏只是显示过滤：Wiki 页、说明书与后台索引仍照常存在，打开全部文件夹后可见。
 */
const NOTES_ROOT_REL = 'raw/sources'
const NOTES_PREFIX = `${NOTES_ROOT_REL}/`

function normalizeRelativePath(relativePath: string): string {
  return relativePath
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .replace(/\/+$/, '')
}

function isNoteSourcePath(relativePath: string): boolean {
  const normalized = normalizeRelativePath(relativePath)
  if (!normalized) return false
  return normalized === NOTES_ROOT_REL || normalized.startsWith(NOTES_PREFIX)
}

function findNoteTargetDir(relativeDir?: string | null): string {
  const normalized = normalizeRelativePath(relativeDir ?? '')
  if (!normalized || normalized === '.') return NOTES_ROOT_REL
  if (isNoteSourcePath(normalized)) return normalized
  return NOTES_ROOT_REL
}

function toNoteDisplayPath(relativePath: string): string {
  const normalized = normalizeRelativePath(relativePath)
  if (normalized === NOTES_ROOT_REL) return ''
  if (normalized.startsWith(NOTES_PREFIX)) return normalized.slice(NOTES_PREFIX.length)
  return normalized
}

function filterByNoteScope<T extends { relPath: string }>(
  items: readonly T[],
  showAllFolders: boolean
): T[] {
  if (showAllFolders) return [...items]
  return items.filter(function (item) {
    return isNoteSourcePath(item.relPath)
  })
}

export {
  NOTES_PREFIX,
  NOTES_ROOT_REL,
  filterByNoteScope,
  findNoteTargetDir,
  isNoteSourcePath,
  normalizeRelativePath,
  toNoteDisplayPath
}
