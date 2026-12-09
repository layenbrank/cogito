/**
 * 一个浏览器标签页（tab 条里的一项）。
 *
 * 单独成文件是因为 `useSortable` 是 hook —— 不能写在 `tabs.map()` 的回调里。
 *
 * 两个尺寸上的取舍：
 * - 宽度交给 `flex-1 basis-0`：tab 少时各自变宽（吃掉面板的空余），多了就平分，
 *   再窄就用 `min-w` 顶住并让容器横向滚动 —— 与 Chrome 一致，但不再有
 *   「因为 `flex-shrink: 0` 所以永远只有内容宽、右边全是死空间」的问题。
 * - 关闭按钮与「更多」按钮都**绝对定位**：曾经 `⋮` 常驻占位（`opacity-0` 也占
 *   24px），每个 tab 右侧白扔一截宽度。现在两者叠在同一位置，hover 时互换。
 */
import { useSortable } from '@dnd-kit/sortable'
import { CSS } from '@dnd-kit/utilities'
import { Icon } from '@iconify/react/offline'
import { Button } from '@cogito/design/components/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '@cogito/design/components/dropdown-menu'
import { clsx } from 'clsx'

import type { BrowserTab } from '@/apis/browser'
import { formatTabTitle } from '@/features/browser/address'

interface AsideBrowserTabProps {
  tab: BrowserTab
  active: boolean
  menuOpen: boolean
  canCloseOthers: boolean
  onActivate: (label: string) => void
  onClose: (label: string) => void
  onDuplicate: (label: string) => void
  onCloseOthers: (label: string) => void
  onCloseAll: () => void
  onMenuOpenChange: (label: string, open: boolean) => void
  /**
   * 刚拖完：这次 click 是那次拖拽尾随的，不能当成「激活这个标签」。
   *
   * dnd-kit 不会替我们吞掉 pointerup 之后的 click，所以由调用方在
   * `onDragStart` / `onDragEnd` 之间置位。
   */
  isClickSuppressed: () => boolean
}

function AsideBrowserTab(props: AsideBrowserTabProps) {
  const { tab } = props
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: tab.label
  })

  return (
    <div
      ref={setNodeRef}
      style={{
        transform: CSS.Translate.toString(transform),
        transition: transition ?? undefined
      }}
      className={clsx(
        // 宽度 = clamp(104, 可用宽/标签数, 240)：少时不吃满整条，多了均分，再窄就滚
        'group/tab relative flex h-7 max-w-[240px] min-w-[104px] flex-1 basis-0 items-center rounded-lg',
        props.active ? 'bg-muted' : 'hover:bg-muted/60',
        isDragging ? 'z-10 shadow-sm opacity-60' : null
      )}
      {...attributes}
      {...listeners}
      role="tab"
      aria-selected={props.active}
      onContextMenu={function (event) {
        // 右键直接开菜单（菜单锚在右侧的 ⋮ 上，位置跟着 tab 走）
        event.preventDefault()
        props.onMenuOpenChange(tab.label, true)
      }}>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        title={tab.url}
        className={clsx(
          // pr-7 给右上角那颗绝对定位按钮留位，别再额外塞一个隐形按钮占宽
          'h-7 min-w-0 flex-1 justify-start gap-1.5 rounded-lg px-2.5 pr-7 text-xs',
          props.active ? 'text-foreground' : 'text-muted-foreground'
        )}
        onClick={function () {
          if (props.isClickSuppressed()) return
          props.onActivate(tab.label)
        }}>
        {/* `loaded=false`：上次会话恢复出来的标签，点开才真正建页面 */}
        {tab.loaded === false ? (
          <span
            aria-label="尚未加载"
            title="上次会话的标签，点开才创建页面"
            className="bg-muted-foreground/50 size-1.5 shrink-0 rounded-full"
          />
        ) : null}
        <span className="min-w-0 truncate">{formatTabTitle(tab.url, tab.title)}</span>
      </Button>

      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        aria-label="关闭标签页"
        title="关闭"
        className="text-muted-foreground hover:text-foreground absolute top-0.5 right-1 size-6 group-hover/tab:opacity-0"
        onClick={function (event) {
          event.stopPropagation()
          props.onClose(tab.label)
        }}>
        <Icon
          icon="lucide:x"
          className="size-3.5"
        />
      </Button>

      <DropdownMenu
        open={props.menuOpen}
        onOpenChange={function (next) {
          props.onMenuOpenChange(tab.label, next)
        }}>
        <DropdownMenuTrigger
          render={
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label="标签页菜单"
              title="更多操作（也可右键标签）"
              className="text-muted-foreground hover:text-foreground absolute top-0.5 right-1 size-6 opacity-0 group-hover/tab:opacity-100 aria-expanded:opacity-100"
            />
          }>
          <Icon icon="lucide:ellipsis-vertical" />
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="start"
          className="w-44">
          <DropdownMenuItem
            onClick={function () {
              props.onMenuOpenChange(tab.label, false)
              props.onDuplicate(tab.label)
            }}>
            复制标签页
          </DropdownMenuItem>
          <DropdownMenuItem
            disabled={!props.canCloseOthers}
            onClick={function () {
              props.onMenuOpenChange(tab.label, false)
              props.onCloseOthers(tab.label)
            }}>
            关闭其他标签页
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            onClick={function () {
              props.onMenuOpenChange(tab.label, false)
              props.onCloseAll()
            }}>
            关闭全部标签页
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  )
}

export { AsideBrowserTab }
export type { AsideBrowserTabProps }
