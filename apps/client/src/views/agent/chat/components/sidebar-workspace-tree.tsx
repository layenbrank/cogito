import { Icon } from '@iconify/react/offline'
import { Button } from '@cogito/design/components/button'
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger
} from '@cogito/design/components/collapsible'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger
} from '@cogito/design/components/dropdown-menu'
import { clsx } from 'clsx'
import { useState } from 'react'

import styles from './sidebar.module.scss'
import { SidebarSessionRow } from './sidebar-session-row.tsx'
import { UNGROUPED_WORKSPACE, findWorkspaceIcon } from '@/features/agent/workspace/appearance'
import type { SidebarSession } from './use-sidebar-branches.ts'
import { useAgentStore } from '@/features/agent/session/history'

interface WorkspaceBranch {
  id: string
  title: string
  icon: string
  color: string
  pinned: boolean
  paths: string[]
  sessions: SidebarSession[]
}

interface SidebarWorkspaceTreeProps {
  branches: WorkspaceBranch[]
  expandedKeySet: Set<string>
  activeSessionID: string | null
  activeWorkspaceID: string | null
  onExpandedKeysChange: (update: (keys: string[]) => string[]) => void
  onActivateSession: (session: SidebarSession) => void
  onInsertSession: (workspaceID: string) => void
  onRenameSession: (session: SidebarSession) => void
  onRemoveSession: (session: SidebarSession) => void
  onTogglePinned: (session: SidebarSession) => void
  onEditWorkspace: (workspaceID: string) => void
}

function SidebarWorkspaceTree(props: SidebarWorkspaceTreeProps) {
  /**
   * 正在就地确认删除的会话。用行内确认条代替居中 AlertDialog：
   * 指针不用横穿窗口、也不用先记住「刚点的是哪一条」——确认就在那一行原地出现。
   */
  const [confirmingID, updateConfirmingID] = useState<string | null>(null)

  function findWorkspaceLabel(branch: WorkspaceBranch) {
    const isUngrouped = branch.id === UNGROUPED_WORKSPACE
    return (
      <span className={styles.workspaceTitleInner}>
        {!isUngrouped && branch.color ? (
          <span
            className={styles.workspaceDot}
            style={{ background: branch.color }}
          />
        ) : null}
        <Icon
          icon={findWorkspaceIcon(branch.icon)}
          width={14}
          height={14}
        />
        <span className={styles.workspaceTitle}>{branch.title}</span>
      </span>
    )
  }

  function findWorkspaceExtra(branch: WorkspaceBranch) {
    if (branch.id === UNGROUPED_WORKSPACE) return null
    return (
      <span className={styles.workspaceActions}>
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <Button
                variant="ghost"
                size="icon-xs"
                className={styles.workspaceAction}
                aria-label="工作区菜单"
              />
            }>
            <Icon
              icon="lucide:ellipsis"
              width={16}
              height={16}
            />
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="end"
            className="w-40">
            <DropdownMenuItem
              onClick={function () {
                void useAgentStore
                  .getState()
                  .toUpdateWorkspace([{ id: branch.id, pinned: !branch.pinned }])
              }}>
              {branch.pinned ? '取消固定' : '固定'}
            </DropdownMenuItem>
            <DropdownMenuItem
              onClick={function () {
                props.onEditWorkspace(branch.id)
              }}>
              编辑
            </DropdownMenuItem>
            <DropdownMenuItem
              variant="destructive"
              onClick={function () {
                void useAgentStore
                  .getState()
                  .toUpdateWorkspace([{ id: branch.id, archivedAt: Date.now() }])
              }}>
              归档工作区
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
        <Button
          variant="ghost"
          size="icon-xs"
          className={styles.workspaceAction}
          aria-label="新建会话"
          onClick={function () {
            void props.onInsertSession(branch.id)
          }}>
          <Icon
            icon="lucide:plus"
            width={16}
            height={16}
          />
        </Button>
      </span>
    )
  }

  function findSessionChildren(branch: WorkspaceBranch) {
    if (branch.sessions.length === 0) {
      return <span className={styles.emptySession}>暂无会话</span>
    }
    return (
      <div className="flex flex-col gap-0.5">
        {branch.sessions.map(function (session) {
          return (
            <SidebarSessionRow
              key={session.id}
              branch={branch}
              session={session}
              isActive={props.activeSessionID === session.id}
              isConfirmingRemove={confirmingID === session.id}
              onActivate={function () {
                props.onActivateSession(session)
              }}
              onRename={function () {
                props.onRenameSession(session)
              }}
              onTogglePinned={function () {
                props.onTogglePinned(session)
              }}
              onRequestRemove={function () {
                updateConfirmingID(session.id)
              }}
              onCancelRemove={function () {
                updateConfirmingID(null)
              }}
              onConfirmRemove={function () {
                updateConfirmingID(null)
                props.onRemoveSession(session)
              }}
            />
          )
        })}
      </div>
    )
  }

  if (props.branches.length === 0) {
    return <p className={styles.empty}>暂无工作区，点击 + 新建</p>
  }

  return (
    <div className={styles.tree}>
      {props.branches.map(function (branch) {
        const isOpen = props.expandedKeySet.has(branch.id)
        return (
          <Collapsible
            key={branch.id}
            open={isOpen}
            onOpenChange={function (open) {
              // 与受控 open 一致时不要写 state，避免 Base UI 同步回调与自动展开互殴
              if (open === isOpen) return
              props.onExpandedKeysChange(function (keys) {
                const keySet = new Set(keys)
                if (open) {
                  return keySet.has(branch.id) ? keys : [...keys, branch.id]
                }
                if (!keySet.has(branch.id)) return keys
                return keys.filter(function (key) {
                  return key !== branch.id
                })
              })
            }}
            className={clsx(
              styles.branch,
              props.activeWorkspaceID === branch.id && styles.workspaceActive
            )}>
            <div className={styles.workspaceHeader}>
              <CollapsibleTrigger
                render={
                  <Button
                    type="button"
                    variant="ghost"
                    className={styles.workspaceTitleSlot}
                    aria-label={branch.title}
                  />
                }>
                <span className={styles.expandIcon}>
                  <Icon
                    icon={isOpen ? 'lucide:chevron-down' : 'lucide:chevron-right'}
                    width={16}
                    height={16}
                  />
                </span>
                {findWorkspaceLabel(branch)}
              </CollapsibleTrigger>
              {findWorkspaceExtra(branch)}
            </div>
            <CollapsibleContent className={styles.sessionBody}>
              {findSessionChildren(branch)}
            </CollapsibleContent>
          </Collapsible>
        )
      })}
    </div>
  )
}

export { SidebarWorkspaceTree }
export type { WorkspaceBranch }
