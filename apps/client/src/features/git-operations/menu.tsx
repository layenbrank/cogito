/**
 * Git 操作的「⋯」菜单：只留**不需要再问一次**的动作。
 *
 * - 储藏已经搬到列表里（`stashes-section.tsx`），这里不再重复；
 * - 变基不再弹「选目标分支」对话框：VS Code 的 `Git: Rebase Branch...` 是 quick pick，
 *   而最常见的「跟上游对齐」根本不用选 —— 直接 `git rebase --autostash`（目标 = `@{u}`）。
 *   冲突时面板顶上会出现「继续 / 中止」条，下面的两项用于同一条路径。
 * - 工作树仍从这里进（它是面板级的入口，不是 git 的日常动作）。
 *
 * 纯 props 驱动 —— code 窗与 agent 审阅面板各自接自己的数据源。
 */
import { Icon } from '@iconify/react/offline'
import { Button } from '@cogito/design/components/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '@cogito/design/components/dropdown-menu'
import { toast } from 'sonner'

import type { GitOpOutcome } from '@/features/git-operations/types.ts'

interface GitOperationsMenuProps {
  /** 进行中的多步操作；rebase 时才出现「继续 / 中止」 */
  operation: string | null
  /** 当前分支有没有上游：没有时「变基到上游」不可用 */
  hasUpstream?: boolean
  isBusy?: boolean
  /** 目标缺省 = 当前分支上游（`git rebase --autostash`） */
  onRebase: (upstream?: string | null) => Promise<GitOpOutcome>
  onRebaseContinue: () => Promise<GitOpOutcome>
  onRebaseAbort: () => Promise<GitOpOutcome>
  /** 工作树面板入口；不传则不渲染该项 */
  onOpenWorktrees?: () => void
}

function report(outcome: GitOpOutcome) {
  if (outcome.ok) toast.success(outcome.message)
  else toast.error(outcome.message)
}

function GitOperationsMenu(props: GitOperationsMenuProps) {
  const hasUpstream = props.hasUpstream !== false
  const isRebasing = props.operation === 'rebase'

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label="更多 Git 操作"
            title="更多 Git 操作"
            className="text-muted-foreground hover:text-foreground">
            <Icon
              icon="lucide:ellipsis"
              className="size-4"
            />
          </Button>
        }
      />
      <DropdownMenuContent
        align="end"
        className="w-60">
        <DropdownMenuGroup>
          <DropdownMenuLabel>与上游对齐</DropdownMenuLabel>
          <DropdownMenuItem
            disabled={Boolean(props.operation) || !hasUpstream || props.isBusy}
            title={
              hasUpstream
                ? '把当前分支的提交搬到上游之上（git rebase --autostash）'
                : '当前分支没有上游：先推送一次或设置上游'
            }
            onClick={function () {
              void props.onRebase(null).then(report)
            }}>
            <Icon
              icon="lucide:git-fork"
              className="text-muted-foreground"
            />
            变基到上游
          </DropdownMenuItem>
          {isRebasing ? (
            <>
              <DropdownMenuItem
                disabled={props.isBusy}
                onClick={function () {
                  void props.onRebaseContinue().then(report)
                }}>
                <Icon
                  icon="lucide:play"
                  className="text-muted-foreground"
                />
                继续变基
              </DropdownMenuItem>
              <DropdownMenuItem
                variant="destructive"
                disabled={props.isBusy}
                onClick={function () {
                  void props.onRebaseAbort().then(report)
                }}>
                <Icon icon="lucide:x" />
                中止变基
              </DropdownMenuItem>
            </>
          ) : null}
        </DropdownMenuGroup>

        {props.onOpenWorktrees ? (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem onClick={props.onOpenWorktrees}>
              <Icon
                icon="lucide:folder-tree"
                className="text-muted-foreground"
              />
              工作树…
            </DropdownMenuItem>
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

export { GitOperationsMenu }
export type { GitOperationsMenuProps }
