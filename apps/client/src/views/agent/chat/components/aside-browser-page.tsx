/**
 * 右栏浏览器页面占位：原生 webview 的尺寸盒与让位截图。
 */
import { Icon } from '@iconify/react/offline'
import { clsx } from 'clsx'
import type { CSSProperties, RefObject } from 'react'

import { describeDevice, type DeviceProfile } from '@/features/browser/device'

interface BrowserTabStub {
  loaded?: boolean
}

interface AsideBrowserPageProps {
  view: 'page' | 'network'
  panelRef: RefObject<HTMLDivElement | null>
  surfaceRef: RefObject<HTMLDivElement | null>
  deviceBox: CSSProperties | null
  activeDevice: DeviceProfile | null
  fit: number
  isPaused: boolean
  pauseSrc: string | null
  activeTab: BrowserTabStub | undefined
}

function AsideBrowserPage(props: AsideBrowserPageProps) {
  const {
    view,
    panelRef,
    surfaceRef,
    deviceBox,
    activeDevice,
    fit,
    isPaused,
    pauseSrc,
    activeTab
  } = props

  return (
    <>
      {/***** 页面视图：原生 webview 的占位区；浮层让位时用变暗截图占位（VS Code 同款） *****/}
      {view === 'page' ? (
        <div
          ref={panelRef}
          className="relative min-h-0 flex-1">
          {/*
            设备模式：同一个占位节点改成「居中 + 显式尺寸」的盒子。
            必须复用 DOM 节点 —— `useBrowserRect` 的 ResizeObserver 只 observe 一次，
            换节点之后尺寸变化就再也收不到了。
            `inset-3 + m-auto`：留 12px 边距（和 `usableBox` 的 DEVICE_GUTTER 对齐），
            绝对定位 + auto margin 让盒子在面板里居中。
          */}
          <div
            ref={surfaceRef}
            className={clsx(
              'absolute',
              deviceBox ? 'inset-3 m-auto rounded-sm ring-1 ring-border/70' : 'inset-0'
            )}
            style={deviceBox ?? undefined}
            data-browser-surface="">
            {deviceBox ? (
              <span className="border-border/70 bg-background/90 text-muted-foreground pointer-events-none absolute -top-5 left-0 rounded border px-1.5 py-0.5 text-xs leading-none tabular-nums">
                {describeDevice(activeDevice, fit)}
              </span>
            ) : null}
            {/*****
             * 让位层常驻：压暗要 200ms 淡入（对齐 VS Code `.browser-overlay-paused` 的
             * `transition: opacity 200ms ease-in`），节点一闪一没就没法过渡。
             * `pointer-events-none` + 常驻不影响遮挡判定（它在占位区内部，hit-test 会跳过），
             * 也不会挡交互。
             *****/}
            <div
              data-browser-pause={isPaused ? '' : undefined}
              aria-hidden
              className={clsx(
                'bg-muted pointer-events-none absolute inset-0 overflow-hidden transition-opacity duration-200 ease-in',
                isPaused ? 'opacity-100' : 'opacity-0'
              )}>
              {/*
                截图是页面的真实比例，盒子尺寸由面板 / 设备档位决定，两者可能差一截
                （拖 splitter、切设备、旧缓存帧），`object-fill` 会直接拉变形，
                `object-cover` 会裁掉页面边缘 —— 截图只能等比缩，留白也要留全。
              */}
              {pauseSrc ? (
                <img
                  src={pauseSrc}
                  alt=""
                  className="size-full object-contain"
                  draggable={false}
                />
              ) : null}
              {/* VS Code 的让位压暗是 15%（`browser.css` 的 `.browser-overlay-paused`），
                  只有通知类浮层才加到 60% 并带文字说明 —— 这里对齐同一个量级，别把页面压黑 */}
              <div className="bg-background/15 absolute inset-0" />
            </div>
          </div>
          {activeTab === undefined ? (
            <div className="text-muted-foreground pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-2 text-xs">
              <Icon
                icon="lucide:globe"
                className="size-6 opacity-60"
              />
              <span>还没有标签页，点 + 或直接输入地址</span>
              <span className="opacity-70">agent 可以读取并操作这里打开的页面</span>
            </div>
          ) : activeTab.loaded === false ? (
            /* 恢复出来的标签是「只有元数据、还没有 webview」的中间态。
               必须显性画出来：否则这块区域就是一个既没页面也没提示的空 div，
               看起来像「视图没建 / 点不动」，而实际只是在等 Rust 物化。 */
            <div className="text-muted-foreground pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-2 text-xs">
              <Icon
                icon="lucide:loader-circle"
                className="size-5 animate-spin opacity-60"
              />
              <span>正在创建浏览器视图…</span>
              <span className="opacity-70">稍等，页面会在这里出现</span>
            </div>
          ) : null}
        </div>
      ) : null}

    </>
  )
}

export { AsideBrowserPage }
