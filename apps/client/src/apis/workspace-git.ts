/**
 * 工作区 Git IPC：探测仓库、分支、变更状态、差异与常见操作。
 *
 * 这里是前端唯一的 Git 调用出口；视图层只消费这里导出的类型与函数。
 */
import { invoke } from '@tauri-apps/api/core'

import { CHANNELS } from '@/shared/ipc/channels'

interface ProbeResult {
  isRepo: boolean
  branch: string | null
}

interface BranchesResult {
  current: string
  branches: string[]
  /** `origin/feat` 这类远端分支（不含 `origin/HEAD`） */
  remotes: string[]
}

interface CheckoutResult {
  branch: string
}

interface StatusEntry {
  path: string
  /** 暂存区状态字符（`git status` 的 X） */
  indexStatus: string
  /** 工作区状态字符（Y） */
  worktreeStatus: string
}

interface StatusResult {
  branch: string
  ahead: number
  behind: number
  entries: StatusEntry[]
  /** Rust 指纹缓存命中 */
  cacheHit?: boolean
  /** 载荷与上次相同，前端可跳过替换 entries */
  unchanged?: boolean
}

type DiffMode = 'sideBySide' | 'hunks'

interface DiffMeta {
  mode: DiffMode
  isBinary: boolean
  isLarge: boolean
  isIdentical: boolean
  originalLines: number
  modifiedLines: number
  hunkCount: number
  added: number
  deleted: number
  fileBytes: number
}

interface DiffHunk {
  oldStart: number
  oldLines: number
  newStart: number
  newLines: number
  header: string
  lines: string[]
}

interface DiffHunksResult {
  hunks: DiffHunk[]
  total: number
  offset: number
}

interface DiffResult {
  /** sideBySide：Monaco DiffEditor；hunks：结构化块列表（大重写） */
  mode: DiffMode
  original: string
  modified: string
  isBinary: boolean
  isLarge: boolean
  isIdentical: boolean
  originalLines: number
  modifiedLines: number
  hunkCount: number
  added: number
  deleted: number
}

interface ActionResult {
  summary: string
}

interface UpstreamResult {
  hasUpstream: boolean
  /** 上游全名，如 `origin/main` */
  upstream: string | null
  /** 本地 HEAD 与上游 commit 的 oid：远端差异直接当 `oldOid/newOid` 用 */
  headOid: string | null
  upstreamOid: string | null
  /** 本地独有提交数（待推送） */
  ahead: number
  /** 上游独有提交数（待拉取） */
  behind: number
  /** `HEAD -> @{u}`：拉下来会变的文件 */
  behindFiles: ShowFile[]
  /** `@{u} -> HEAD`：推送会发出去的文件 */
  aheadFiles: ShowFile[]
  behindTruncated: boolean
  aheadTruncated: boolean
}

/** 一条储藏记录 */
interface StashEntry {
  /** `stash@{n}` 里的 n（0 = 最新） */
  index: number
  /** `stash@{n}` */
  selector: string
  /** 已剥掉 `On main:` / `WIP on main: 1a2b3c` 前缀的说明 */
  message: string
  /** 秒级时间戳 */
  committedAt: number
}

/** 工作区多步操作状态（变基 / 合并 / cherry-pick …）+ 储藏列表 */
interface GitState {
  /** 进行中的多步操作；空闲为 null */
  operation: string | null
  stashes: StashEntry[]
  /** 冲突未解的文件（相对仓库根） */
  conflicted: string[]
}

/** `git worktree list --porcelain` 的一条 */
interface WorktreeEntry {
  /** 工作树根（git 记录的形态，Windows 上可能是正斜杠） */
  path: string
  head: string
  /** 短分支名；游离 HEAD 为 null */
  branch: string | null
  isBare: boolean
  isDetached: boolean
  isLocked: boolean
  isPrunable: boolean
  /** 主工作树 */
  isMain: boolean
}

async function GET_GIT_PROBE(path: string) {
  return invoke<ProbeResult>(CHANNELS.WORKSPACE_GIT.PROBE, { params: { path } })
}

async function GET_GIT_BRANCHES(path: string) {
  return invoke<BranchesResult>(CHANNELS.WORKSPACE_GIT.BRANCHES, { params: { path } })
}

async function PUT_GIT_BRANCH(path: string, branch: string, fromRemote?: string | null) {
  return invoke<CheckoutResult>(CHANNELS.WORKSPACE_GIT.CHECKOUT, {
    params: { path, branch, fromRemote: fromRemote ?? null }
  })
}

async function GET_GIT_STATUS(path: string) {
  return invoke<StatusResult>(CHANNELS.WORKSPACE_GIT.STATUS, { params: { path } })
}

async function POST_GIT_INVALIDATE(path: string) {
  return invoke<ActionResult>(CHANNELS.WORKSPACE_GIT.INVALIDATE, { params: { path } })
}

/**
 * 无 oid 时的三种「本地对比」口径：
 * - worktree（缺省）：HEAD ↔ 工作区
 * - staged：HEAD ↔ 暂存区
 * - unstaged：暂存区 ↔ 工作区
 */
type DiffSide = 'worktree' | 'staged' | 'unstaged'

interface DiffRevs {
  /** 父提交 / 左侧；空串 = 空树；与 newOid 皆缺省 = 工作区 diff */
  oldOid?: string | null
  /** 目标提交 / 右侧 */
  newOid?: string | null
  /** 本地对比口径；两侧 oid 都缺省时生效 */
  side?: DiffSide
}

interface CommitHit {
  oid: string
  short: string
  subject: string
  authorName: string
  committedAt: number
  parentOid: string | null
  isHead: boolean
}

type SearchField = 'all' | 'message' | 'author' | 'hash'

interface SearchResult {
  commits: CommitHit[]
  hasMore: boolean
  scanned: number
  hitScanCap: boolean
}

interface ShowFile {
  path: string
  status: string
  added: number | null
  deleted: number | null
}

interface ShowResult {
  oid: string
  parentOid: string | null
  files: ShowFile[]
}

/** 储藏里的一个文件：两侧 oid 逐文件给（`-u` 的未跟踪文件来自储藏提交的第三父） */
interface StashFile extends ShowFile {
  baseOid: string
  headOid: string
}

interface StashFilesResult {
  oid: string
  parentOid: string | null
  untrackedOid: string | null
  files: StashFile[]
}

function withRevs(params: Record<string, unknown>, revs?: DiffRevs) {
  if (!revs) return params
  if (revs.oldOid !== undefined && revs.oldOid !== null) {
    params.oldOid = revs.oldOid
  }
  if (revs.newOid !== undefined && revs.newOid !== null) {
    params.newOid = revs.newOid
  }
  if (revs.side && revs.side !== 'worktree') {
    params.side = revs.side
  }
  return params
}

async function GET_GIT_DIFF(path: string, filePath: string, revs?: DiffRevs) {
  return invoke<DiffResult>(CHANNELS.WORKSPACE_GIT.DIFF, {
    params: withRevs({ path, filePath }, revs)
  })
}

async function GET_GIT_DIFF_META(path: string, filePath: string, revs?: DiffRevs) {
  return invoke<DiffMeta>(CHANNELS.WORKSPACE_GIT.DIFF_META, {
    params: withRevs({ path, filePath }, revs)
  })
}

async function GET_GIT_DIFF_HUNKS(path: string, filePath: string, offset = 0, limit = 40, revs?: DiffRevs) {
  return invoke<DiffHunksResult>(CHANNELS.WORKSPACE_GIT.DIFF_HUNKS, {
    params: withRevs({ path, filePath, offset, limit }, revs)
  })
}

async function GET_GIT_SEARCH(
  path: string,
  options: {
    query?: string
    field?: SearchField
    limit?: number
    cursor?: string
  } = {}
) {
  return invoke<SearchResult>(CHANNELS.WORKSPACE_GIT.SEARCH, {
    params: {
      path,
      query: options.query ?? '',
      field: options.field ?? 'all',
      limit: options.limit ?? 50,
      cursor: options.cursor
    }
  })
}

async function GET_GIT_SHOW(path: string, oid: string) {
  return invoke<ShowResult>(CHANNELS.WORKSPACE_GIT.SHOW, { params: { path, oid } })
}

async function PUT_GIT_STAGE(path: string, paths: string[]) {
  return invoke<ActionResult>(CHANNELS.WORKSPACE_GIT.STAGE, { params: { path, paths } })
}

async function PUT_GIT_UNSTAGE(path: string, paths: string[]) {
  return invoke<ActionResult>(CHANNELS.WORKSPACE_GIT.UNSTAGE, { params: { path, paths } })
}

async function DELETE_GIT_CHANGES(path: string, paths: string[], isUntracked = false) {
  return invoke<ActionResult>(CHANNELS.WORKSPACE_GIT.DISCARD, {
    params: { path, paths, isUntracked }
  })
}

async function POST_GIT_COMMIT(path: string, message: string, isStageAll: boolean) {
  return invoke<ActionResult>(CHANNELS.WORKSPACE_GIT.COMMIT, {
    params: { path, message, isStageAll }
  })
}

async function GET_GIT_UPSTREAM(path: string) {
  return invoke<UpstreamResult>(CHANNELS.WORKSPACE_GIT.UPSTREAM, { params: { path } })
}

async function POST_GIT_FETCH(path: string) {
  return invoke<ActionResult>(CHANNELS.WORKSPACE_GIT.FETCH, { params: { path } })
}

async function POST_GIT_PUSH(path: string, branch: string, isSetUpstream = false) {
  return invoke<ActionResult>(CHANNELS.WORKSPACE_GIT.PUSH, {
    params: { path, branch, isSetUpstream }
  })
}

async function POST_GIT_PULL(path: string) {
  return invoke<ActionResult>(CHANNELS.WORKSPACE_GIT.PULL, { params: { path } })
}

async function GET_GIT_STATE(path: string) {
  return invoke<GitState>(CHANNELS.WORKSPACE_GIT.STATE, { params: { path } })
}

async function POST_GIT_STASH(
  path: string,
  options: { message?: string; isIncludeUntracked?: boolean } = {}
) {
  return invoke<ActionResult>(CHANNELS.WORKSPACE_GIT.STASH_PUSH, {
    params: {
      path,
      message: options.message?.trim() || undefined,
      isIncludeUntracked: options.isIncludeUntracked ?? false
    }
  })
}

/** `isPop` 默认 true（应用后丢弃）；false = 只应用、保留储藏 */
async function PUT_GIT_STASH(path: string, index: number, isPop = true) {
  return invoke<ActionResult>(CHANNELS.WORKSPACE_GIT.STASH_APPLY, {
    params: { path, index, isPop }
  })
}

async function DELETE_GIT_STASH(path: string, index: number) {
  return invoke<ActionResult>(CHANNELS.WORKSPACE_GIT.STASH_DROP, { params: { path, index } })
}

/** 储藏里的文件清单（selector 形如 `stash@{0}`）；每个文件自带 diff 两侧的 oid */
async function GET_GIT_STASH_FILES(path: string, selector: string) {
  return invoke<StashFilesResult>(CHANNELS.WORKSPACE_GIT.STASH_FILES, {
    params: { path, selector }
  })
}

/** `upstream` 缺省 = 当前分支的上游（`git rebase` 无参数语义） */
async function POST_GIT_REBASE(path: string, upstream?: string | null, isAutostash = true) {
  return invoke<ActionResult>(CHANNELS.WORKSPACE_GIT.REBASE, {
    params: {
      path,
      upstream: upstream?.trim() || undefined,
      isAutostash
    }
  })
}

async function POST_GIT_REBASE_CONTINUE(path: string) {
  return invoke<ActionResult>(CHANNELS.WORKSPACE_GIT.REBASE_CONTINUE, { params: { path } })
}

async function DELETE_GIT_REBASE(path: string) {
  return invoke<ActionResult>(CHANNELS.WORKSPACE_GIT.REBASE_ABORT, { params: { path } })
}

async function GET_GIT_WORKTREES(path: string) {
  return invoke<WorktreeEntry[]>(CHANNELS.WORKSPACE_GIT.WORKTREE_LIST, { params: { path } })
}

async function POST_GIT_WORKTREE(
  path: string,
  options: { targetPath: string; branch?: string; isNewBranch?: boolean }
) {
  return invoke<ActionResult>(CHANNELS.WORKSPACE_GIT.WORKTREE_ADD, {
    params: {
      path,
      targetPath: options.targetPath,
      branch: options.branch?.trim() || undefined,
      isNewBranch: options.isNewBranch ?? true
    }
  })
}

async function DELETE_GIT_WORKTREE(path: string, targetPath: string, isForce = false) {
  return invoke<ActionResult>(CHANNELS.WORKSPACE_GIT.WORKTREE_REMOVE, {
    params: { path, targetPath, isForce }
  })
}

const WorkspaceGit = {
  GET_GIT_PROBE,
  GET_GIT_BRANCHES,
  PUT_GIT_BRANCH,
  GET_GIT_STATUS,
  POST_GIT_INVALIDATE,
  GET_GIT_DIFF,
  GET_GIT_DIFF_META,
  GET_GIT_DIFF_HUNKS,
  GET_GIT_SEARCH,
  GET_GIT_SHOW,
  PUT_GIT_STAGE,
  PUT_GIT_UNSTAGE,
  DELETE_GIT_CHANGES,
  POST_GIT_COMMIT,
  POST_GIT_FETCH,
  POST_GIT_PULL,
  POST_GIT_PUSH,
  GET_GIT_UPSTREAM,
  GET_GIT_STATE,
  POST_GIT_STASH,
  PUT_GIT_STASH,
  DELETE_GIT_STASH,
  GET_GIT_STASH_FILES,
  POST_GIT_REBASE,
  POST_GIT_REBASE_CONTINUE,
  DELETE_GIT_REBASE,
  GET_GIT_WORKTREES,
  POST_GIT_WORKTREE,
  DELETE_GIT_WORKTREE
}

export { WorkspaceGit }
export type {
  ProbeResult,
  BranchesResult,
  CheckoutResult,
  StatusEntry,
  StatusResult,
  DiffMode,
  DiffMeta,
  DiffHunk,
  DiffHunksResult,
  DiffResult,
  DiffRevs,
  DiffSide,
  CommitHit,
  SearchField,
  SearchResult,
  ShowFile,
  ShowResult,
  StashFile,
  StashFilesResult,
  ActionResult,
  UpstreamResult,
  StashEntry,
  GitState,
  WorktreeEntry
}
