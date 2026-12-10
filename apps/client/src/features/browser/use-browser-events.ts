/**
 * 浏览器面板的事件与会话历史：导航、前进后退、元素拾取。
 * 视图只消费返回的灰态和历史缓存，不再直接 `listen`。
 */
import { useEffect, useRef, useState } from 'react'
import type { useAui } from '@assistant-ui/react'
import { listen } from '@tauri-apps/api/event'
import { toast } from 'sonner'

import {
  GET_BROWSER_HISTORY,
  GET_BROWSER_NAVIGATION,
  type BrowserNavigationEntry,
  type BrowserPickerActiveEvent,
  type PickedBrowserElement
} from '@/apis/browser'
import { attachPickedElement } from '@/features/browser/attach-picked-element'
import { useBrowserStore } from '@/features/browser/store'
import { recordBrowserVisit } from '@/features/browser/visit-history'

type ComposerAui = ReturnType<typeof useAui>

interface BrowserEventsInput {
  activeLabel: string | null
  omniboxOpen: boolean
  aui: ComposerAui
  pickingLabelRef: { current: string | null }
  haltPicker: (label: string | null | undefined) => void
  updatePicking: (picking: boolean) => void
}

function reportBrowserError(error: unknown) {
  toast.error(error instanceof Error ? error.message : String(error))
}

function useBrowserEvents(input: BrowserEventsInput) {
  const [canGoBack, updateCanGoBack] = useState(false)
  const [canGoForward, updateCanGoForward] = useState(false)
  const sessionHistoryRef = useRef<BrowserNavigationEntry[]>([])
  const haltRef = useRef(input.haltPicker)
  haltRef.current = input.haltPicker

  const { activeLabel, omniboxOpen, aui, pickingLabelRef, updatePicking } = input

  useEffect(function () {
    let disposed = false
    let unlisten: (() => void) | null = null
    void listen<{ label: string; url: string; sameDocument?: boolean }>(
      'browser://nav',
      function (event) {
        const sameDocument = event.payload.sameDocument === true
        const tab = useBrowserStore.getState().tabs.find(function (item) {
          return item.label === event.payload.label
        })
        useBrowserStore.getState().writeTabUrl(event.payload.label, event.payload.url, sameDocument)
        void recordBrowserVisit(event.payload.url, tab?.title)
        if (!sameDocument && pickingLabelRef.current === event.payload.label) {
          haltRef.current(event.payload.label)
          toast.message('页面已跳转，元素拾取已取消')
        }
      }
    )
      .then(function (fn) {
        if (disposed) {
          fn()
          return
        }
        unlisten = fn
      })
      .catch(reportBrowserError)
    return function () {
      disposed = true
      unlisten?.()
    }
  }, [pickingLabelRef])

  useEffect(
    function () {
      let disposed = false
      let unlisten: (() => void) | null = null
      void listen<{ label: string; canGoBack: boolean; canGoForward: boolean }>(
        'browser://history',
        function (event) {
          if (event.payload.label !== activeLabel) return
          updateCanGoBack(event.payload.canGoBack)
          updateCanGoForward(event.payload.canGoForward)
        }
      )
        .then(function (fn) {
          if (disposed) {
            fn()
            return
          }
          unlisten = fn
        })
        .catch(reportBrowserError)
      return function () {
        disposed = true
        unlisten?.()
      }
    },
    [activeLabel]
  )

  useEffect(
    function () {
      if (!activeLabel) {
        updateCanGoBack(false)
        updateCanGoForward(false)
        return
      }
      let cancelled = false
      void GET_BROWSER_HISTORY(activeLabel)
        .then(function (state) {
          if (cancelled) return
          updateCanGoBack(state.canGoBack)
          updateCanGoForward(state.canGoForward)
        })
        .catch(function (error: unknown) {
          console.warn('[aside-browser] 读历史状态失败:', error)
          if (!cancelled) {
            updateCanGoBack(false)
            updateCanGoForward(false)
          }
        })
      return function () {
        cancelled = true
      }
    },
    [activeLabel]
  )

  useEffect(
    function () {
      if (!activeLabel || !omniboxOpen) return
      let cancelled = false
      void GET_BROWSER_NAVIGATION(activeLabel)
        .then(function (entries) {
          if (cancelled) return
          sessionHistoryRef.current = entries
        })
        .catch(function (error: unknown) {
          console.warn('[aside-browser] 读会话历史失败:', error)
          if (!cancelled) sessionHistoryRef.current = []
        })
      return function () {
        cancelled = true
      }
    },
    [activeLabel, omniboxOpen]
  )

  useEffect(
    function () {
      let disposed = false
      const stops: Array<() => void> = []

      void listen<PickedBrowserElement>('browser://element-picked', function (event) {
        const picked = event.payload
        pickingLabelRef.current = null
        updatePicking(false)
        void attachPickedElement(aui, picked)
          .then(function () {
            toast.success(`已加入输入框：<${picked.tag}>`)
          })
          .catch(reportBrowserError)
      })
        .then(function (fn) {
          if (disposed) fn()
          else stops.push(fn)
        })
        .catch(reportBrowserError)

      void listen<BrowserPickerActiveEvent>('browser://element-picker-active', function (event) {
        if (event.payload.label !== (pickingLabelRef.current ?? activeLabel)) return
        updatePicking(event.payload.active)
        if (!event.payload.active) pickingLabelRef.current = null
      })
        .then(function (fn) {
          if (disposed) fn()
          else stops.push(fn)
        })
        .catch(reportBrowserError)

      return function () {
        disposed = true
        for (const stop of stops) stop()
      }
    },
    [aui, activeLabel, pickingLabelRef, updatePicking]
  )

  return { canGoBack, canGoForward, sessionHistoryRef }
}

export { useBrowserEvents }
