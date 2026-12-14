/**
 * 右键菜单（Base UI `ContextMenu`，与 `dropdown-menu.tsx` 同一套外壳与条目样式）。
 *
 * 为什么单独一个文件而不是给 DropdownMenu 加个 `onContextMenu`：右键菜单的定位语义不同 ——
 * 菜单贴在**指针**处、由 `ContextMenuTrigger`（一个 div 包围盒）承接 `contextmenu` 事件，
 * 键盘（Shift+F10 / 上下文菜单键）与长按也走同一条路径。把菜单项样式从这里统一导出，
 * 免得调用方各写一份 hover / destructive 配色。
 *
 * registry 未收录 `context-menu`（base 语言），这里按 `dropdown-menu.tsx` 的写法自写薄封装。
 */
import * as React from 'react'
import { ContextMenu as ContextMenuPrimitive } from '@base-ui/react/context-menu'
import { cn } from 'cn'

import { OVERLAY_SHELL } from '../lib/surface'
import { webviewCoverProps } from '../lib/webview-cover'

function ContextMenu({ ...props }: ContextMenuPrimitive.Root.Props) {
  return (
    <ContextMenuPrimitive.Root
      data-slot="context-menu"
      {...props}
    />
  )
}

function ContextMenuTrigger({ ...props }: ContextMenuPrimitive.Trigger.Props) {
  return (
    <ContextMenuPrimitive.Trigger
      data-slot="context-menu-trigger"
      {...props}
    />
  )
}

function ContextMenuContent({
  className,
  portal = true,
  container,
  sideOffset = 2,
  ...props
}: ContextMenuPrimitive.Popup.Props & {
  portal?: boolean
  container?: HTMLElement | null
  sideOffset?: number
}) {
  const positioned = (
    <ContextMenuPrimitive.Positioner
      className="isolate z-50 outline-none"
      sideOffset={sideOffset}>
      <ContextMenuPrimitive.Popup
        data-slot="context-menu-content"
        {...webviewCoverProps()}
        className={cn(
          OVERLAY_SHELL,
          'z-50 max-h-(--available-height) min-w-40 origin-(--transform-origin) overflow-x-hidden overflow-y-auto p-1 outline-none',
          className
        )}
        {...props}
      />
    </ContextMenuPrimitive.Positioner>
  )
  if (portal) {
    return <ContextMenuPrimitive.Portal>{positioned}</ContextMenuPrimitive.Portal>
  }
  return (
    <ContextMenuPrimitive.Portal container={container ?? undefined}>
      {positioned}
    </ContextMenuPrimitive.Portal>
  )
}

function ContextMenuItem({
  className,
  variant = 'default',
  nativeButton,
  render,
  ...props
}: ContextMenuPrimitive.Item.Props & {
  variant?: 'default' | 'destructive'
}) {
  const resolvedNativeButton =
    nativeButton ?? (render !== null && render !== undefined ? true : false)
  return (
    <ContextMenuPrimitive.Item
      data-slot="context-menu-item"
      data-variant={variant}
      className={cn(
        "group/context-menu-item relative flex cursor-pointer items-center gap-1.5 rounded-md px-1.5 py-1 text-sm outline-hidden select-none data-highlighted:bg-accent data-highlighted:text-accent-foreground not-data-[variant=destructive]:data-highlighted:**:text-accent-foreground data-[variant=destructive]:text-destructive data-[variant=destructive]:data-highlighted:bg-destructive/10 data-[variant=destructive]:data-highlighted:text-destructive dark:data-[variant=destructive]:data-highlighted:bg-destructive/20 data-disabled:pointer-events-none data-disabled:cursor-not-allowed data-disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4 data-[variant=destructive]:*:[svg]:text-destructive",
        className
      )}
      {...props}
      render={render}
      nativeButton={resolvedNativeButton}
    />
  )
}

function ContextMenuLabel({ className, ...props }: ContextMenuPrimitive.GroupLabel.Props) {
  return (
    <ContextMenuPrimitive.GroupLabel
      data-slot="context-menu-label"
      className={cn('text-muted-foreground px-1.5 py-1 text-xs font-medium', className)}
      {...props}
    />
  )
}

function ContextMenuSeparator({ className, ...props }: ContextMenuPrimitive.Separator.Props) {
  return (
    <ContextMenuPrimitive.Separator
      data-slot="context-menu-separator"
      className={cn('-mx-1 my-1 h-px bg-border', className)}
      {...props}
    />
  )
}

function ContextMenuShortcut({ className, ...props }: React.ComponentProps<'span'>) {
  return (
    <span
      data-slot="context-menu-shortcut"
      className={cn(
        'text-muted-foreground ms-auto text-xs tracking-widest group-data-highlighted/context-menu-item:text-accent-foreground',
        className
      )}
      {...props}
    />
  )
}

export {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuLabel,
  ContextMenuSeparator,
  ContextMenuShortcut,
  ContextMenuTrigger
}
