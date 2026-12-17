import { useAuiState } from '@assistant-ui/react'
import { useEffect, useMemo, useRef, useState } from 'react'

import { compareByPinnedRecency, latestTime, orderSessions } from './session-order.ts'
import type { WorkspaceBranch } from './sidebar-workspace-tree.tsx'
import {
  buildThreadItemIndex,
  findIndexedThreadItem,
  type ThreadItemSnapshot
} from './thread-items.ts'
import { useRunningThreads } from '@/features/agent/run/run-state'
import { UNGROUPED_WORKSPACE } from '@/features/agent/workspace/appearance'
import { DRAFT_THREAD_PREFIX } from '@/features/agent/session/session-key'
import { isSubagentSession } from '@/features/agent/session-list'
import { markSessionUnread } from '@/features/agent/session-unread'
import { useAgentStore, type Session } from '@/features/agent/session/history'

/**
 * 侧栏会话条目：标识 / 草稿 / 归属来自 assistant-ui 的线程列表（`threadIds` + `threadItems`），
 * 「最近活动」则**以库里的行（`stores/agent.ts` 的 `sessions`）为准**。
 *
 * 为什么不能只用列表项的 `lastMessageAt`：它来自 `list()` 返回的元数据，只在启动或
 * `threads.reload()` 时刷新，发消息不会动它。于是新建会话的第一条消息落库后（列表项
 * 已从草稿变成正式会话，但 `lastMessageAt` 还是空的）会直接沉到工作区最底；老会话收了
 * 新消息也不会浮上来。库里那一行的 `updatedAt` 由消息写入时 touch（Rust
 * `agent_message::Service::write_one` + 客户端 `toTouchSession`），两个来源取较新者才跟得上。
 *
 * 自动展开只在「出现新工作区 id」时写一次 state；依赖稳定的 id 串，
 * 避免流式时 `threadItems` 每帧换引用 → effect 与 Collapsible `onOpenChange` 互殴
 * （Maximum update depth / 页面崩溃、会话流被中断）。
 *
 * 排序规则本身在 `session-order.ts`：草稿 → 置顶 → 最近活动 → id。
 *
 * 定时任务跑出来的会话不再单列一组：带工作区的进对应工作区，没绑工作区的落「未分组」。
 * 它们与普通会话唯一差别是 id 前缀 `automation-`（记录会话，绑定时不会被误选）。
 */
interface SidebarSession {
  id: string
  title: string
  pinned: boolean
  /** 还没落库的新会话（排最前，见 `session-order.ts`） */
  draft: boolean
  workspaceID: string | null
  /** 最近活动（epoch ms），0 = 从没有过活动；两个来源都已归一，NaN 进不了比较 */
  updatedAt: number
  /** 列表插入顺序（只有草稿的排序用得上，越小越靠前） */
  order: number
  /** 这一轮仍在生成（切走的会话也会继续跑，左栏要能看出来） */
  isRunning: boolean
  /** 有未读回复（列 `agent_session.unread`）：跑完一轮但用户还没打开过 */
  unread: boolean
}

/**
 * 是不是草稿（未落库）。
 *
 * 列表项缺失时只认 id 前缀：快照还没水合就把整张列表判成草稿，只会让它们按 id 乱序挤在最上面。
 */
function isDraftThread(id: string, item: ThreadItemSnapshot | null): boolean {
  if (!item) return id.startsWith(DRAFT_THREAD_PREFIX)
  // 落库前没有 remoteId；`status === 'new'` 是同一件事的显式说法
  return item.status === 'new' || !item.remoteId
}

/**
 * 归属取列表项的 `custom.workspaceID`（`updateCustom` 会同步它），
 * 列表项缺失时回退到库里那一行 —— 刚启动、快照还没水合时也不会掉进「未分组」。
 */
function toWorkspaceID(
  custom: ThreadItemSnapshot['custom'],
  stored: Session | undefined
): string | null {
  const value = custom?.workspaceID
  if (typeof value === 'string') return value
  if (value === null) return null
  return stored?.workspaceID ?? null
}

function useSidebarBranches() {
  const workspaces = useAgentStore(function (state) {
    return state.workspaces
  })
  const workspaceFolders = useAgentStore(function (state) {
    return state.workspaceFolders
  })
  const storedSessions = useAgentStore(function (state) {
    return state.sessions
  })
  const threadIds = useAuiState(function (state) {
    return state.threads.threadIds
  })
  const threadItems = useAuiState(function (state) {
    return state.threads.threadItems
  })
  const runningThreadIDs = useRunningThreads()
  const mainThreadId = useAuiState(function (state) {
    return state.threads.mainThreadId
  })

  const [expandedKeys, updateExpandedKeys] = useState<string[]>([])
  const expandedKeySet = useMemo(
    function () {
      return new Set(expandedKeys)
    },
    [expandedKeys]
  )

  const sessions: SidebarSession[] = useMemo(
    function () {
      const storedByID = new Map<string, Session>()
      for (const stored of storedSessions) storedByID.set(stored.id, stored)
      // 一次建索引：数组形态下逐个 `.find()` 是 O(会话数²)
      const itemIndex = buildThreadItemIndex(threadItems)

      return threadIds.flatMap(function (id, index) {
        const item = findIndexedThreadItem(itemIndex, id)
        const stored = storedByID.get(item?.remoteId ?? id)
        const custom = item?.custom
        // 子代理会话不进左栏：入口在父对话的子任务卡片上（见 `session-list.ts`）
        if (isSubagentSession(stored)) return []
        return [
          {
            id,
            title: item?.title ?? '新对话',
            pinned: custom?.pinned === true,
            draft: isDraftThread(id, item),
            workspaceID: toWorkspaceID(custom, stored),
            // 列表项的时间可能停在启动那一刻；库里那一行才是活的，取较新者
            updatedAt: latestTime(
              item?.lastMessageAt ? item.lastMessageAt.getTime() : 0,
              stored?.updatedAt
            ),
            // 草稿之间按列表顺序（最新插入的在前），不拿随机 UUID 兜底
            order: index,
            isRunning: runningThreadIDs.has(id) || runningThreadIDs.has(item?.remoteId ?? id),
            unread: stored?.unread === true
          }
        ]
      })
    },
    [threadIds, threadItems, storedSessions, runningThreadIDs]
  )

  /**
   * 当前**正在看**的会话（落库 id）。
   *
   * `mainThreadId` 可能是列表项 id（草稿形如 `__LOCALID_…`），库里那一行才是 `remoteId`；
   * 未读要跟库对齐，所以统一折成 remoteId 再比。
   */
  const activeSessionID = useMemo(
    function () {
      if (!mainThreadId) return null
      const item = findIndexedThreadItem(buildThreadItemIndex(threadItems), mainThreadId)
      return item?.remoteId ?? mainThreadId
    },
    [mainThreadId, threadItems]
  )

  /** 看着的会话一律算已读：切过去、被自动切过去、会话就在眼前跑完，都走这一条 */
  useEffect(
    function () {
      if (!activeSessionID) return
      const stored = storedSessions.find(function (item) {
        return item.id === activeSessionID
      })
      if (stored?.unread) markSessionUnread(activeSessionID, false)
    },
    [activeSessionID, storedSessions]
  )

  /**
   * 「刚跑完、而且用户没看着」→ 记未读。
   *
   * 判定用「running 集合上一帧 vs 这一帧」的差分，而不是读 run-state 的 finished 集合：
   * 后者只增不减，分不清「刚刚跑完」和「早就跑完、用户看过又标成已读」，
   * 会把已读反复写回未读。首帧（上一帧为空）跳过 —— 那是启动时从 localStorage 水合
   * 出来的在跑标记，不是刚刚跑完。
   */
  const previousRunningRef = useRef<ReadonlySet<string>>(new Set())
  useEffect(
    function () {
      const previous = previousRunningRef.current
      previousRunningRef.current = runningThreadIDs
      if (previous.size === 0) return
      const storedByID = new Map(
        storedSessions.map(function (item) {
          return [item.id, item]
        })
      )
      for (const id of previous) {
        if (runningThreadIDs.has(id) || id === activeSessionID) continue
        const stored = storedByID.get(id)
        if (!stored || stored.unread) continue
        // 子代理会话不显示未读：它不在列表里，标了也没人能看到
        if (isSubagentSession(stored)) continue
        markSessionUnread(id, true)
      }
    },
    [runningThreadIDs, activeSessionID, storedSessions]
  )

  const branches: WorkspaceBranch[] = useMemo(
    function () {
      const sortedWorkspaces = workspaces.toSorted(compareByPinnedRecency)

      function findWorkspacePaths(workspaceID: string): string[] {
        return workspaceFolders
          .filter(function (folder) {
            return folder.workspaceID === workspaceID
          })
          .toSorted(function (a, b) {
            return a.sort - b.sort
          })
          .map(function (folder) {
            return folder.path
          })
      }

      // 一次归拢：原先每个工作区都过滤一遍全量会话，工作区 × 会话是平方级
      const sessionsByWorkspace = new Map<string, SidebarSession[]>()
      const ungrouped: SidebarSession[] = []
      for (const session of sessions) {
        // 自动化会话不再单列：有工作区就跟工作区走，没有就落「未分组」
        if (!session.workspaceID) {
          ungrouped.push(session)
          continue
        }
        const bucket = sessionsByWorkspace.get(session.workspaceID)
        if (bucket) bucket.push(session)
        else sessionsByWorkspace.set(session.workspaceID, [session])
      }

      const result: WorkspaceBranch[] = sortedWorkspaces.map(function (workspace) {
        return {
          id: workspace.id,
          title: workspace.title,
          icon: workspace.icon,
          color: workspace.color,
          pinned: workspace.pinned,
          paths: findWorkspacePaths(workspace.id),
          sessions: orderSessions(sessionsByWorkspace.get(workspace.id) ?? [])
        }
      })

      /*
       * 指向「已归档 / 还没加载」工作区的会话：桶没被任何分支消费，在这里并进「未分组」。
       * 以前这些会话直接消失 —— 搜索页却按同一口径把它们算成「未分组」，
       * 于是同一个会话「搜得到、左栏里没有」，看上去像丢了。
       */
      const consumed = new Set(
        sortedWorkspaces.map(function (workspace) {
          return workspace.id
        })
      )
      for (const [workspaceID, bucket] of sessionsByWorkspace) {
        if (consumed.has(workspaceID)) continue
        for (const session of bucket) ungrouped.push(session)
      }

      if (ungrouped.length > 0) {
        result.push({
          id: UNGROUPED_WORKSPACE,
          title: '未分组',
          icon: 'folder',
          color: '',
          pinned: false,
          paths: [],
          sessions: orderSessions(ungrouped)
        })
      }

      return result
    },
    [workspaces, sessions, workspaceFolders]
  )

  /** 仅 id 列表；流式更新 title/updatedAt 不会触发自动展开 effect */
  const branchIdsKey = useMemo(
    function () {
      return branches
        .map(function (branch) {
          return branch.id
        })
        .join('\0')
    },
    [branches]
  )

  const seededIdsRef = useRef<Set<string>>(new Set())

  useEffect(
    function () {
      if (!branchIdsKey) return
      const ids = branchIdsKey.split('\0').filter(Boolean)
      const missing = ids.filter(function (id) {
        return !seededIdsRef.current.has(id)
      })
      if (missing.length === 0) return

      for (const id of missing) seededIdsRef.current.add(id)

      updateExpandedKeys(function (prev) {
        const next = new Set(prev)
        let changed = false
        for (const id of missing) {
          if (!next.has(id)) {
            next.add(id)
            changed = true
          }
        }
        return changed ? Array.from(next) : prev
      })
    },
    [branchIdsKey]
  )

  return {
    branches,
    expandedKeys,
    expandedKeySet,
    updateExpandedKeys
  }
}

export { useSidebarBranches }
export type { SidebarSession }
