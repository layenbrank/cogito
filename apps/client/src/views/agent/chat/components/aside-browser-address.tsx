/**
 * 右栏浏览器地址栏：后退 / 前进 / 刷新、omnibox。
 */
import { Icon } from '@iconify/react/offline'
import { Button } from '@cogito/design/components/button'
import { OVERLAY_ELEVATION } from '@cogito/design/lib/surface'
import { webviewCoverProps } from '@cogito/design/lib/webview-cover'
import { clsx } from 'clsx'
import { cn } from 'cn'
import type { Dispatch, MutableRefObject, SetStateAction } from 'react'
import { toast } from 'sonner'

import { POST_BROWSER_HISTORY, POST_BROWSER_RELOAD } from '@/apis/browser'
import { formatAddress, isAddressDirty } from '@/features/browser/address'
import type { OmniboxSuggestion } from '@/features/browser/omnibox'

interface AsideBrowserAddressProps {
  draft: string
  activeUrl: string
  activeLabel: string | null
  activeTab: unknown
  canGoBack: boolean
  canGoForward: boolean
  omniboxOpen: boolean
  omniboxRows: OmniboxSuggestion[]
  omniboxIndex: number
  isEditingAddressRef: MutableRefObject<boolean>
  omniboxTouchedRef: MutableRefObject<boolean>
  suppressBlurRevertRef: MutableRefObject<boolean>
  omitBlurCloseRef: MutableRefObject<boolean>
  updateDraft: (value: string) => void
  updateOmniboxOpen: (open: boolean) => void
  updateOmniboxIndex: Dispatch<SetStateAction<number>>
  closeOmnibox: () => void
  submitAddress: () => void
  pickOmniboxRow: (row: OmniboxSuggestion) => void
}

function reportError(error: unknown) {
  toast.error(error instanceof Error ? error.message : String(error))
}

function AsideBrowserAddress(props: AsideBrowserAddressProps) {
  const {
    draft,
    activeUrl,
    activeLabel,
    activeTab,
    canGoBack,
    canGoForward,
    omniboxOpen,
    omniboxRows,
    omniboxIndex,
    isEditingAddressRef,
    omniboxTouchedRef,
    suppressBlurRevertRef,
    omitBlurCloseRef,
    updateDraft,
    updateOmniboxOpen,
    updateOmniboxIndex,
    closeOmnibox,
    submitAddress,
    pickOmniboxRow
  } = props

  return (
    <>
      {/***** 地址栏 *****/}
      {/*
       * base-ui 的 Button 会把 `type` 强制改成 `button`（`useRenderElement` 里
       * `getButtonProps` 覆盖 elementProps），所以 `type="submit"` 是无效的 ——
       * 回车由 input 的 `onKeyDown` 显式提交（隐式提交在 WebView2 里并不保证发生），
       * 点「前往」走显式调用，两条路径汇总到同一个 `submitAddress`。
       */}
      <form
        onSubmit={submitAddress}
        className="relative flex shrink-0 items-center gap-1 border-b px-1.5 py-1">
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label="后退"
          title="后退"
          disabled={!canGoBack}
          className="text-muted-foreground hover:text-foreground shrink-0"
          onClick={function () {
            if (!activeLabel || !canGoBack) return
            void POST_BROWSER_HISTORY(activeLabel, true).catch(reportError)
          }}>
          <Icon icon="lucide:arrow-left" />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label="前进"
          title="前进"
          disabled={!canGoForward}
          className="text-muted-foreground hover:text-foreground shrink-0"
          onClick={function () {
            if (!activeLabel || !canGoForward) return
            void POST_BROWSER_HISTORY(activeLabel, false).catch(reportError)
          }}>
          <Icon icon="lucide:arrow-right" />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label="刷新"
          title="刷新"
          disabled={activeTab === undefined}
          className="text-muted-foreground hover:text-foreground shrink-0"
          onClick={function () {
            if (!activeLabel) return
            void POST_BROWSER_RELOAD(activeLabel).catch(reportError)
          }}>
          <Icon icon="lucide:rotate-cw" />
        </Button>
        <input
          value={draft}
          role="combobox"
          aria-expanded={omniboxOpen}
          aria-autocomplete="list"
          aria-controls="aside-browser-omnibox"
          onChange={function (event) {
            updateDraft(event.target.value)
            omniboxTouchedRef.current = false
            suppressBlurRevertRef.current = false
            updateOmniboxOpen(true)
          }}
          onFocus={function (event) {
            isEditingAddressRef.current = true
            updateOmniboxOpen(true)
            // 对齐 Chrome：聚焦即全选，敲第一个字就替换整条地址
            event.currentTarget.select()
          }}
          onBlur={function () {
            if (omitBlurCloseRef.current) {
              omitBlurCloseRef.current = false
              return
            }
            isEditingAddressRef.current = false
            closeOmnibox()
            // 刚提交过的那一次失焦：目标地址可能还没回灌，回落会把用户的选择吞掉
            // （VS Code `_suppressBlurRevert` 同款）
            if (suppressBlurRevertRef.current) {
              suppressBlurRevertRef.current = false
              return
            }
            // 失焦未提交：回落到真实 URL（Chrome 也会放弃未确认编辑）
            updateDraft(formatAddress(activeUrl))
          }}
          onKeyDown={function (event) {
            // Enter 显式提交。**不要**依赖 form 的隐式提交：base-ui 的 Button 会把
            // `type` 改成 `button`，而隐式提交在 WebView2 里并不保证发生 ——
            // VS Code 的地址栏（browserUrlBarWidget）同样是自己处理 Enter。
            if (event.key === 'Enter') {
              event.preventDefault()
              submitAddress()
              return
            }
            if (event.key === 'Escape') {
              event.preventDefault()
              isEditingAddressRef.current = false
              suppressBlurRevertRef.current = true
              closeOmnibox()
              updateDraft(formatAddress(activeUrl))
              return
            }
            if (!omniboxOpen || omniboxRows.length === 0) return
            if (event.key === 'ArrowDown') {
              event.preventDefault()
              omniboxTouchedRef.current = true
              updateOmniboxIndex(function (index) {
                return (index + 1) % omniboxRows.length
              })
              return
            }
            if (event.key === 'ArrowUp') {
              event.preventDefault()
              omniboxTouchedRef.current = true
              updateOmniboxIndex(function (index) {
                return (index - 1 + omniboxRows.length) % omniboxRows.length
              })
              return
            }
          }}
          placeholder="搜索或输入网址"
          aria-label="地址栏"
          spellCheck={false}
          className="placeholder:text-muted-foreground/70 bg-muted/40 focus:bg-muted/60 h-7 min-w-0 flex-1 rounded-lg px-2.5 text-xs outline-hidden transition-colors"
        />
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label={isAddressDirty(draft, activeUrl) ? '前往' : '刷新'}
          title={isAddressDirty(draft, activeUrl) ? '前往（Enter）' : '刷新当前页（Enter）'}
          className="text-muted-foreground hover:text-foreground shrink-0"
          onClick={function () {
            submitAddress()
          }}>
          <Icon
            icon={isAddressDirty(draft, activeUrl) ? 'lucide:corner-down-left' : 'lucide:rotate-cw'}
          />
        </Button>
        {/* 建议列表是手写浮层，必须自带 `data-webview="false"`：原生子 webview 永远画在 HTML 之上，漏标记 = 整块「历史记录 / 本页历史」被页面盖住（现象：只有没开标签页时才看得到历史）。`overlay-cover.ts` 另有 hit-test 兜底，但显式标记是快路径。 */}
        {omniboxOpen && omniboxRows.length > 0 ? (
          <ul
            id="aside-browser-omnibox"
            {...webviewCoverProps()}
            role="listbox"
            className={cn(
              'bg-popover text-popover-foreground absolute top-full right-1.5 left-1.5 z-20 mt-1 max-h-56 overflow-auto rounded-md py-1',
              OVERLAY_ELEVATION
            )}>
            {omniboxRows.map(function (row, index) {
              const isActive = index === omniboxIndex
              return (
                <li
                  key={row.id}
                  role="option"
                  aria-selected={isActive}
                  className={clsx(
                    'flex cursor-pointer items-center gap-2 px-2 py-1.5 text-xs',
                    isActive ? 'bg-accent text-accent-foreground' : 'hover:bg-muted/60'
                  )}
                  onMouseDown={function (event) {
                    // 先于 blur，避免点选前 draft 被回落
                    event.preventDefault()
                    omitBlurCloseRef.current = true
                  }}
                  onClick={function () {
                    pickOmniboxRow(row)
                  }}>
                  <Icon
                    icon={row.icon}
                    className="text-muted-foreground size-3.5 shrink-0"
                  />
                  <span className="min-w-0 flex-1 truncate font-medium">{row.title}</span>
                  <span className="text-muted-foreground shrink-0 text-xs">{row.subtitle}</span>
                </li>
              )
            })}
          </ul>
        ) : null}
      </form>

    </>
  )
}

export { AsideBrowserAddress }
