/**
 * 储藏列表（与 VS Code 的 Source Control「Stashes」视图对齐）。
 *
 * 一行一条储藏（说明 / selector / 时间），点一行**就地展开**它的文件清单，点文件看
 * 储藏当时的内容（diff 的两侧是 stash 提交与它的第一父）。行尾「⋯」给应用 / 弹出 / 删除，
 * 表头「+」直接 `git stash`（VS Code 的 `Git: Stash`），「⋯」里才是「包含未跟踪 / 自定义说明」。
 *
 * 纯 props：agent 审阅面板与 code 窗源码管理各接自己的数据源。
 */
import { Icon } from '@iconify/react/offline'
import { Button } from '@cogito/design/components/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '@cogito/design/components/dropdown-menu'
import { cn } from 'cn'
import { useRef, useState } from 'react'
import { toast } from 'sonner'

import type { StashEntry, StashFile, StashFilesResult } from '@/apis/workspace-git'
import { StashDialog } from '@/features/git-operations/stash-dialog.tsx'
import type { GitOpOutcome } from '@/features/git-operations/types.ts'

/** 点开一个储藏里的文件：两侧 oid 由宿主拿去开 diff（`baseOid` = stash^1） */
interface StashFileTarget {
  relative: string
  baseOid: string
  headOid: string
}

interface StashesSectionProps {
  stashes: readonly StashEntry[]
  isBusy?: boolean
  onStashPush: (options: {
    message?: string
    isIncludeUntracked?: boolean
  }) => Promise<GitOpOutcome>
  /** `isPop` = true 弹出（应用后丢弃），false 只应用 */
  onStashApply: (index: number, isPop: boolean) => Promise<GitOpOutcome>
  onStashDrop: (index: number) => Promise<GitOpOutcome>
  /** 展开某条储藏时读它的文件清单 */
  onLoadFiles: (selector: string) => Promise<StashFilesResult>
  onOpenFile: (target: StashFileTarget) => void
  className?: string
}

const STATUS_STYLE: Record<string, string> = {
  M: 'text-amber-600 dark:text-amber-400',
  A: 'text-emerald-600 dark:text-emerald-400',
  D: 'text-destructive',
  R: 'text-primary',
  C: 'text-primary',
  T: 'text-amber-600 dark:text-amber-400',
  U: 'text-destructive'
}

function report(outcome: GitOpOutcome) {
  if (outcome.ok) toast.success(outcome.message)
  else toast.error(outcome.message)
}

/** 储藏时间：只到「分钟 / 小时 / 天」，再久给日期 */
function formatStashTime(unixSeconds: number): string {
  if (!unixSeconds) return ''
  const delta = Math.max(0, Date.now() / 1000 - unixSeconds)
  if (delta < 60) return '刚刚'
  if (delta < 3600) return `${Math.floor(delta / 60)} 分钟前`
  if (delta < 86400) return `${Math.floor(delta / 3600)} 小时前`
  if (delta < 86400 * 30) return `${Math.floor(delta / 86400)} 天前`
  const date = new Date(unixSeconds * 1000)
  return `${date.getMonth() + 1}/${date.getDate()}`
}

function findStatusLetter(status: string): string {
  return status.trim().charAt(0).toUpperCase() || 'M'
}

function findBaseName(path: string): string {
  const index = path.lastIndexOf('/')
  return index >= 0 ? path.slice(index + 1) : path
}

function StashesSection(props: StashesSectionProps) {
  const [isOpen, updateOpen] = useState(true)
  const [isDialogOpen, setDialogOpen] = useState(false)
  const [expandedSelector, updateExpandedSelector] = useState<string | null>(null)
  const [shown, updateShown] = useState<StashFilesResult | null>(null)
  const [isFilesPending, updateFilesPending] = useState(false)
  const [filesError, updateFilesError] = useState<string | null>(null)
  /** 展开请求代次：快速点两条不同储藏时，只认最后一次的结果 */
  const requestRef = useRef(0)

  function push(options: { message?: string; isIncludeUntracked?: boolean }) {
    if (props.isBusy) return
    void props.onStashPush(options).then(report)
  }

  function collapse() {
    requestRef.current += 1
    updateExpandedSelector(null)
    updateShown(null)
    updateFilesError(null)
    updateFilesPending(false)
  }

  function toggleStash(selector: string) {
    if (expandedSelector === selector) {
      collapse()
      return
    }
    const ticket = ++requestRef.current
    updateExpandedSelector(selector)
    updateShown(null)
    updateFilesError(null)
    updateFilesPending(true)
    void props.onLoadFiles(selector).then(
      function (result) {
        if (requestRef.current !== ticket) return
        updateShown(result)
        updateFilesPending(false)
      },
      function (cause: unknown) {
        if (requestRef.current !== ticket) return
        updateFilesError(cause instanceof Error ? cause.message : '读取储藏失败')
        updateFilesPending(false)
      }
    )
  }

  /** 储藏里的文件：与「历史」里展开提交的写法一致（状态字母 + 文件名 + 增删行数） */
  function renderFile(file: StashFile) {
    const letter = findStatusLetter(file.status)
    return (
      <li key={file.path}>
        <button
          type="button"
          title={`查看 ${file.path} 的变更`}
          onClick={function () {
            props.onOpenFile({
              relative: file.path,
              baseOid: file.baseOid,
              headOid: file.headOid
            })
          }}
          className="hover:bg-muted/60 flex w-full items-center gap-2 rounded-md px-2 py-1 text-left transition-colors">
          <span
            className={cn(
              'w-4 shrink-0 text-center font-mono text-xs font-semibold',
              STATUS_STYLE[letter] ?? 'text-muted-foreground'
            )}>
            {letter}
          </span>
          <span className="text-foreground min-w-0 flex-1 truncate text-[13px] leading-snug">
            {findBaseName(file.path)}
          </span>
          <span className="flex shrink-0 items-center gap-1.5 font-mono text-xs tabular-nums">
            {file.added !== null && file.added > 0 ? (
              <span className="text-emerald-600 dark:text-emerald-400">+{file.added}</span>
            ) : null}
            {file.deleted !== null && file.deleted > 0 ? (
              <span className="text-destructive">-{file.deleted}</span>
            ) : null}
          </span>
        </button>
      </li>
    )
  }

  return (
    <section className={cn('border-border/60 border-b', props.className)}>
      <div className="hover:bg-muted/30 flex h-9 items-center gap-0.5 pe-1.5 ps-1">
        <button
          type="button"
          aria-expanded={isOpen}
          onClick={function () {
            updateOpen(!isOpen)
          }}
          className="flex min-w-0 flex-1 items-center gap-1 rounded-sm px-1.5 py-1 text-left">
          <Icon
            icon="lucide:chevron-right"
            className={cn(
              'text-muted-foreground size-3.5 shrink-0 transition-transform duration-150',
              isOpen && 'rotate-90'
            )}
          />
          <Icon
            icon="lucide:archive"
            className="text-muted-foreground size-3.5 shrink-0"
          />
          <span className="text-foreground truncate text-[13px] font-medium">储藏</span>
          <span className="bg-muted text-muted-foreground ms-1 flex h-5 min-w-5 items-center justify-center rounded-full px-1.5 text-xs font-medium tabular-nums">
            {props.stashes.length}
          </span>
        </button>

        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label="储藏当前改动"
          title="储藏当前改动（git stash，不含未跟踪文件）"
          disabled={props.isBusy}
          className="text-muted-foreground hover:text-foreground"
          onClick={function () {
            push({})
          }}>
          <Icon
            icon="lucide:plus"
            className="size-4"
          />
        </Button>

        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label="更多储藏操作"
                title="更多储藏操作"
                disabled={props.isBusy}
                className="text-muted-foreground hover:text-foreground"
              />
            }>
            <Icon
              icon="lucide:ellipsis"
              className="size-4"
            />
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="end"
            className="w-52">
            <DropdownMenuLabel>储藏当前改动</DropdownMenuLabel>
            <DropdownMenuItem onClick={function () {
              push({ isIncludeUntracked: true })
            }}>
              <Icon
                icon="lucide:archive"
                className="text-muted-foreground"
              />
              储藏（包含未跟踪）
            </DropdownMenuItem>
            <DropdownMenuItem onClick={function () {
              setDialogOpen(true)
            }}>
              <Icon
                icon="lucide:file-pen-line"
                className="text-muted-foreground"
              />
              储藏（自定义说明…）
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      {isOpen ? (
        props.stashes.length === 0 ? (
          <p className="text-muted-foreground px-3 pb-2 text-xs">
            没有储藏。表头的「+」把当前改动收进去（`git stash`）。
          </p>
        ) : (
          <ul className="list-none pb-1">
            {props.stashes.map(function (stash) {
              const isExpanded = expandedSelector === stash.selector
              return (
                <li key={stash.selector}>
                  <div className="hover:bg-muted/50 flex items-center gap-1 pe-1.5 ps-1">
                    <button
                      type="button"
                      aria-expanded={isExpanded}
                      title={stash.message || stash.selector}
                      onClick={function () {
                        toggleStash(stash.selector)
                      }}
                      className="flex min-w-0 flex-1 items-center gap-1.5 rounded-sm px-1.5 py-1.5 text-left">
                      <Icon
                        icon="lucide:chevron-right"
                        className={cn(
                          'text-muted-foreground size-3.5 shrink-0 transition-transform duration-150',
                          isExpanded && 'rotate-90'
                        )}
                      />
                      <Icon
                        icon="lucide:archive"
                        className="text-muted-foreground size-3.5 shrink-0"
                      />
                      <span className="flex min-w-0 flex-1 flex-col">
                        <span className="text-foreground truncate text-[13px] leading-snug">
                          {stash.message || '（无说明）'}
                        </span>
                        <span className="text-muted-foreground truncate font-mono text-xs">
                          {stash.selector}
                          {stash.committedAt ? ` · ${formatStashTime(stash.committedAt)}` : ''}
                        </span>
                      </span>
                    </button>
                    <DropdownMenu>
                      <DropdownMenuTrigger
                        render={
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-sm"
                            aria-label={`储藏 ${stash.selector} 的操作`}
                            disabled={props.isBusy}
                            className="text-muted-foreground hover:text-foreground shrink-0"
                          />
                        }>
                        <Icon
                          icon="lucide:ellipsis"
                          className="size-4"
                        />
                      </DropdownMenuTrigger>
                      <DropdownMenuContent
                        align="end"
                        className="w-48">
                        <DropdownMenuItem onClick={function () {
                          void props.onStashApply(stash.index, false).then(report)
                        }}>
                          <Icon
                            icon="lucide:download"
                            className="text-muted-foreground"
                          />
                          应用（保留储藏）
                        </DropdownMenuItem>
                        <DropdownMenuItem onClick={function () {
                          void props.onStashApply(stash.index, true).then(report)
                        }}>
                          <Icon
                            icon="lucide:archive-restore"
                            className="text-muted-foreground"
                          />
                          弹出（应用并删除）
                        </DropdownMenuItem>
                        <DropdownMenuSeparator />
                        <DropdownMenuItem
                          variant="destructive"
                          onClick={function () {
                            void props.onStashDrop(stash.index).then(report)
                          }}>
                          <Icon icon="lucide:trash-2" />
                          删除
                        </DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  </div>

                  {isExpanded ? (
                    <ul className="list-none pb-1.5 ps-6 pe-2">
                      {isFilesPending ? (
                        <li className="text-muted-foreground flex items-center gap-1.5 px-2 py-1 text-xs">
                          <Icon
                            icon="lucide:loader-circle"
                            className="size-3.5 shrink-0 animate-spin"
                          />
                          读取中…
                        </li>
                      ) : filesError ? (
                        <li className="text-destructive px-2 py-1 text-xs">{filesError}</li>
                      ) : shown && shown.files.length > 0 ? (
                        shown.files.map(renderFile)
                      ) : (
                        <li className="text-muted-foreground px-2 py-1 text-xs">
                          这个储藏没有改动文件
                        </li>
                      )}
                    </ul>
                  ) : null}
                </li>
              )
            })}
          </ul>
        )
      ) : null}

      <StashDialog
        open={isDialogOpen}
        onOpenChange={setDialogOpen}
        onConfirm={async function (options) {
          report(await props.onStashPush(options))
        }}
      />
    </section>
  )
}

export { StashesSection }
export type { StashFileTarget, StashesSectionProps }
