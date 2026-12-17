/**
 * 左栏的一行会话：点开 / 悬停预览 / ⋯ 菜单 / 右键菜单 / 就地确认删除。
 *
 * 从 `sidebar-workspace-tree.tsx` 拆出来的原因有两个：
 * 1. 一行里塞了四种交互（激活、预览、菜单、删除确认），和「工作区折叠」不是一回事；
 * 2. 它是纯 props 的，能在探针 / 单测里单独渲染，量浮层位置与确认条排版。
 *
 * 交互口径（2026-12-13）：
 * - **悬停 450ms 出预览卡**（`PreviewCard`：有 hover 意图判定与「移进浮层不算离开」的安全区，
 *   以前用 Popover + openOnHover 是自己拼的，指针一滑过就闪）。预览卡锚在**整行**上，
 *   不是锚在标题按钮上 —— 否则它会盖住行尾的 ⋯ / 删除。
 * - **右键整行**出菜单（重命名 / 置顶 / 移除），和 VS Code 一致；行尾 ⋯ 是同一份菜单。
 * - **删除不再弹居中对话框**：点行尾垃圾桶（或菜单里的「移除会话…」）时，这一行原地变成
 *   「移除「标题」？ 取消 / 移除」。指针不用横穿窗口，也不会忘了刚点的是哪一条。
 */
import { Icon } from '@iconify/react/offline'
import { Button } from '@cogito/design/components/button'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger
} from '@cogito/design/components/context-menu'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '@cogito/design/components/dropdown-menu'
import {
  PreviewCard,
  PreviewCardContent,
  PreviewCardTrigger
} from '@cogito/design/components/preview-card'
import { clsx } from 'clsx'
import dayjs from 'dayjs'
import { useRef } from 'react'

import styles from './sidebar.module.scss'
import type { SidebarSession } from './use-sidebar-branches.ts'
import { UNGROUPED_WORKSPACE } from '@/features/agent/workspace/appearance'

interface SessionRowBranch {
  id: string
  title: string
  color: string
  paths: string[]
}

interface SidebarSessionRowProps {
  branch: SessionRowBranch
  session: SidebarSession
  isActive: boolean
  /** 这一行正在就地确认删除 */
  isConfirmingRemove: boolean
  onActivate: () => void
  onRename: () => void
  onTogglePinned: () => void
  /** 请求删除（先进入就地确认） */
  onRequestRemove: () => void
  onCancelRemove: () => void
  /** 确认之后真的删 */
  onConfirmRemove: () => void
}

/** 最近活动：会话行与浮层共用这一种写法，免得两处各编一套「几分钟前」 */
function formatActivity(at: number): string {
  if (!at) return '没有活动记录'
  const minutes = Math.floor((Date.now() - at) / 60_000)
  if (minutes < 1) return '刚刚'
  if (minutes < 60) return `${minutes} 分钟前`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours} 小时前`
  const days = Math.floor(hours / 24)
  if (days < 7) return `${days} 天前`
  return dayjs(at).format('M月D日')
}

function findSessionMenuItems(props: SidebarSessionRowProps) {
  return {
    rename: (
      <>
        <Icon
          icon="lucide:pencil"
          width={14}
          height={14}
        />
        重命名
      </>
    ),
    pin: (
      <>
        <Icon
          icon={props.session.pinned ? 'lucide:pin-off' : 'lucide:pin'}
          width={14}
          height={14}
        />
        {props.session.pinned ? '取消置顶' : '置顶'}
      </>
    ),
    remove: (
      <>
        <Icon
          icon="lucide:trash-2"
          width={14}
          height={14}
        />
        移除会话…
      </>
    )
  }
}

function SidebarSessionRow(props: SidebarSessionRowProps) {
  const rowRef = useRef<HTMLDivElement | null>(null)
  const items = findSessionMenuItems(props)

  if (props.isConfirmingRemove) {
    return (
      <div className={styles.sessionConfirm}>
        <span
          className="text-foreground min-w-0 flex-1 truncate text-xs"
          title={props.session.title}>
          移除「{props.session.title}」？
        </span>
        <Button
          variant="ghost"
          size="xs"
          className="shrink-0"
          onClick={props.onCancelRemove}>
          取消
        </Button>
        <Button
          variant="destructive"
          size="xs"
          className="shrink-0"
          autoFocus
          onClick={props.onConfirmRemove}>
          移除
        </Button>
      </div>
    )
  }

  return (
    <ContextMenu>
      <ContextMenuTrigger
        ref={rowRef}
        render={
          <div className={clsx(styles.sessionRow, props.isActive && styles.sessionActive)} />
        }>
        <PreviewCard>
          {/* 未读 / 运行中标记落在左侧缩进的空档里：所有标题因此左对齐，也不和行尾按钮抢地方 */}
          {props.session.isRunning ? (
            <span
              className={styles.sessionStatus}
              aria-label="正在生成">
              <Icon
                icon="lucide:loader-circle"
                className="text-muted-foreground size-3 animate-spin"
              />
            </span>
          ) : props.session.unread && !props.isActive ? (
            <span
              className={styles.sessionStatus}
              title="有未读回复"
              aria-label="有未读回复">
              <span className="bg-primary size-1.5 rounded-full" />
            </span>
          ) : null}
          <PreviewCardTrigger
            delay={380}
            closeDelay={120}
            // 点击切会话：挂在 Trigger 上，避免 render 合并时吞掉 Button.onClick
            onClick={props.onActivate}
            render={
              <Button
                type="button"
                variant="ghost"
                className={styles.sessionMain}
              />
            }>
            <span className={styles.sessionTitle}>{props.session.title}</span>
          </PreviewCardTrigger>
          {/* 锚在整行上：否则浮层会盖住行尾的 ⋯ 与删除 */}
          <PreviewCardContent
            anchor={rowRef}
            side="right"
            align="start"
            className={styles.hoverCard}>
            <div className="flex items-start gap-2.5 p-3">
              <span className="bg-muted text-muted-foreground flex size-7 shrink-0 items-center justify-center rounded-lg">
                <Icon
                  icon="lucide:message-square"
                  aria-hidden
                  className="size-3.5"
                />
              </span>
              <span className="flex min-w-0 flex-1 flex-col gap-1">
                <span className="text-foreground line-clamp-2 text-[13px] leading-snug font-medium">
                  {props.session.title}
                </span>
                <span className="text-muted-foreground flex min-w-0 items-center gap-1 text-xs">
                  {props.branch.id === UNGROUPED_WORKSPACE ? null : (
                    <>
                      <span
                        aria-hidden
                        className="size-1.5 shrink-0 rounded-full"
                        style={{ background: props.branch.color || 'currentColor' }}
                      />
                      <span className="max-w-28 truncate">{props.branch.title}</span>
                      <span
                        aria-hidden
                        className="opacity-40">
                        ·
                      </span>
                    </>
                  )}
                  <span className="shrink-0">{formatActivity(props.session.updatedAt)}</span>
                  {props.session.pinned ? (
                    <Icon
                      icon="lucide:pin"
                      aria-label="已置顶"
                      className="ms-auto size-3 shrink-0"
                    />
                  ) : null}
                </span>
              </span>
            </div>

            {props.branch.paths.length > 0 ? (
              <div className="border-border/60 flex flex-col gap-1 border-t px-3 py-2">
                {props.branch.paths.slice(0, 2).map(function (path) {
                  return (
                    <span
                      key={path}
                      className="text-muted-foreground flex min-w-0 items-center gap-1.5 text-xs">
                      <Icon
                        icon="lucide:folder"
                        aria-hidden
                        className="size-3 shrink-0"
                      />
                      <span className="truncate font-mono">{path}</span>
                    </span>
                  )
                })}
                {props.branch.paths.length > 2 ? (
                  <span className="text-muted-foreground/70 ps-[18px] text-xs">
                    还有 {props.branch.paths.length - 2} 个目录
                  </span>
                ) : null}
              </div>
            ) : null}
          </PreviewCardContent>
        </PreviewCard>

        <span className={styles.sessionActions}>
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button
                  variant="ghost"
                  size="icon-xs"
                  className={styles.sessionMore}
                  aria-label="会话菜单"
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
              <DropdownMenuItem onClick={props.onRename}>{items.rename}</DropdownMenuItem>
              <DropdownMenuItem onClick={props.onTogglePinned}>{items.pin}</DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                variant="destructive"
                onClick={props.onRequestRemove}>
                {items.remove}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>

          <Button
            variant="ghost"
            size="icon-xs"
            className={styles.sessionRemove}
            aria-label={`移除会话 ${props.session.title}`}
            title="移除会话"
            onClick={props.onRequestRemove}>
            <Icon
              icon="lucide:trash-2"
              width={15}
              height={15}
            />
          </Button>
        </span>
      </ContextMenuTrigger>

      <ContextMenuContent className="w-40">
        <ContextMenuItem onClick={props.onRename}>{items.rename}</ContextMenuItem>
        <ContextMenuItem onClick={props.onTogglePinned}>{items.pin}</ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuItem
          variant="destructive"
          onClick={props.onRequestRemove}>
          {items.remove}
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  )
}

export { SidebarSessionRow, formatActivity }
export type { SessionRowBranch, SidebarSessionRowProps }
