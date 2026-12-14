/**
 * 悬停预览卡（Base UI `PreviewCard`）。
 *
 * 与 `popover.tsx` 的区别：Popover 是「点开」的浮层，`openOnHover` 只是附加能力，
 * 没有 hover 意图判定 —— 指针掠过、移向浮层本身都会被当成离开，浮层闪个不停。
 * PreviewCard 专门做这个：`delay` 等意图、`closeDelay` 给指针移进浮层的余量、
 * 内置安全三角（从触发器斜着移向浮层不会被判成离开）、触屏长按、Esc 关闭。
 *
 * 外壳与 `PopoverContent` 同源（`OVERLAY_SHELL`），免得多出一种浮层长相。
 */
import * as React from 'react'
import { PreviewCard as PreviewCardPrimitive } from '@base-ui/react/preview-card'
import { cn } from 'cn'

import { OVERLAY_SHELL } from '../lib/surface'
import { webviewCoverProps } from '../lib/webview-cover'

function PreviewCard({ ...props }: PreviewCardPrimitive.Root.Props) {
  return (
    <PreviewCardPrimitive.Root
      data-slot="preview-card"
      {...props}
    />
  )
}

function PreviewCardTrigger({ ...props }: PreviewCardPrimitive.Trigger.Props) {
  return (
    <PreviewCardPrimitive.Trigger
      data-slot="preview-card-trigger"
      {...props}
    />
  )
}

function PreviewCardContent({
  className,
  align = 'center',
  alignOffset = 0,
  side = 'bottom',
  sideOffset = 8,
  anchor,
  ...props
}: PreviewCardPrimitive.Popup.Props &
  Pick<
    PreviewCardPrimitive.Positioner.Props,
    'align' | 'alignOffset' | 'side' | 'sideOffset' | 'anchor'
  >) {
  return (
    <PreviewCardPrimitive.Portal>
      <PreviewCardPrimitive.Positioner
        align={align}
        alignOffset={alignOffset}
        side={side}
        sideOffset={sideOffset}
        anchor={anchor}
        className="isolate z-50">
        <PreviewCardPrimitive.Popup
          data-slot="preview-card-content"
          {...webviewCoverProps()}
          className={cn(
            OVERLAY_SHELL,
            'z-50 flex w-64 origin-(--transform-origin) flex-col text-sm outline-none',
            className
          )}
          {...props}
        />
      </PreviewCardPrimitive.Positioner>
    </PreviewCardPrimitive.Portal>
  )
}

export { PreviewCard, PreviewCardContent, PreviewCardTrigger }
