/**
 * 路由表与 `router` 单例。
 *
 * 同一个模块在两边被用到，这是**故意**的：
 * - `App.tsx` **静态**引入 `router`（`RouterProvider` 首帧就要它，不能异步）；
 * - `features/**` 里 5 处（command-bar / magnetic-tile / agent 的跳转与交接）**动态**引入，
 *   为的是打断 `routers → views → features → routers` 的环。
 *
 * 因此 Vite/rolldown 构建会报一条 `INEFFECTIVE_DYNAMIC_IMPORT`——「动态化不了」在这里是
 * 预期结果（我们从没想让这个模块被拆出去），不是待修的坏味道。反过来把 5 处改成静态引入
 * 才会真的闭出环。
 */
import { lazy } from 'react'
import { Navigate, createBrowserRouter, useLocation, type RouteObject } from 'react-router-dom'
import { AppHost } from '@/features/magnetic-tile/host'
import { WorkspaceShell } from '@/features/magnetic-tile/workspace-shell'
import { OverlayGuard } from '@/views/overlay/overlay-guard'
import { RouteTransition } from '@/routers/transition.tsx'
import { RouteErrorElement } from '@/routers/error-element.tsx'

/** agent 窗口的布局路由（出口）；聊天 / 设置是它的子页，互斥渲染（任务在右栏面板里） */
const Agent = lazy(function () {
  return import('@/views/agent/agent.tsx')
})

const AgentChat = lazy(function () {
  return import('@/views/agent/chat/chat.tsx')
})

const AgentSettings = lazy(function () {
  return import('@/views/agent/settings/settings.tsx')
})

/** `/agent` 重定向到默认子页，查询串随身带（磁贴记录上的 url 走 `?url=`） */
function AgentIndex() {
  const location = useLocation()
  return (
    <Navigate
      replace
      to={{ pathname: 'chat', search: location.search }}
    />
  )
}

/** `/overview` 路由占位：墙面由 WorkspaceShell Activity 渲染，此处只匹配 URL */
function OverviewRouteSlot() {
  return null
}

/** 磁贴窗口：每个组件一个路由，与 `views/<component>` 一一对应（见 activate.ts） */
const Bookmark = lazy(function () {
  return import('@/views/bookmark/bookmark.tsx')
})

const Calendar = lazy(function () {
  return import('@/views/calendar/calendar.tsx')
})

const Clipchamp = lazy(function () {
  return import('@/views/clipchamp/clipchamp.tsx')
})

const Clock = lazy(function () {
  return import('@/views/clock/clock.tsx')
})

const Code = lazy(function () {
  return import('@/views/code/code.tsx')
})

const Collection = lazy(function () {
  return import('@/views/collection/collection.tsx')
})

const Countdown = lazy(function () {
  return import('@/views/countdown/countdown.tsx')
})

const Directive = lazy(function () {
  return import('@/views/directive/directive.tsx')
})

const DirectiveLibraryPage = lazy(function () {
  return import('@/views/directive/directive.tsx').then(function (mod) {
    return { default: mod.DirectiveLibraryPage }
  })
})

const DirectiveWorkspacePage = lazy(function () {
  return import('@/views/directive/directive.tsx').then(function (mod) {
    return { default: mod.DirectiveWorkspacePage }
  })
})

const Example = lazy(function () {
  return import('@/views/example/example.tsx')
})

const Gallery = lazy(function () {
  return import('@/views/gallery/gallery-page.tsx')
})

const Capture = lazy(function () {
  return import('@/views/capture/capture.tsx')
})

/** 捕获子路由占位：URL 可深链，内容由 Capture 布局按 kind 渲染 */
function CaptureLeaf() {
  return null
}

const Knowledge = lazy(function () {
  return import('@/views/knowledge/knowledge.tsx')
})

const Marketplace = lazy(function () {
  return import('@/views/marketplace/marketplace.tsx')
})

const Morph = lazy(function () {
  return import('@/views/morph/morph.tsx')
})

const Settings = lazy(function () {
  return import('@/views/settings/settings.tsx')
})

const Signboard = lazy(function () {
  return import('@/views/signboard/signboard.tsx')
})

const Wallpaper = lazy(function () {
  return import('@/views/wallpaper/wallpaper.tsx')
})

/** 开发期磁贴样式矩阵（/preview/tiles）；DEV 为 false 时路由与 chunk 都不进场 */
const TilesPreview = lazy(function () {
  return import('@/views/preview/tiles-preview.tsx')
})

/**
 * AppHost → WorkspaceShell（磁贴墙 Activity 常驻）→ RouteTransition（应用页转场）。
 * `/overview` 由 WorkspaceShell 渲染，outlet 只挂应用页，避免双挂 / 整墙 remount。
 */
const routes: RouteObject[] = [
  {
    element: <AppHost />,
    errorElement: <RouteErrorElement />,
    children: [
      // 磁贴样式目检页：不进 WorkspaceShell（不铺墙、不挂应用路由），独立铺满窗口
      ...(import.meta.env.DEV
        ? [
            {
              path: '/preview/tiles',
              element: <TilesPreview />
            } satisfies RouteObject
          ]
        : []),
      {
        element: <WorkspaceShell />,
        errorElement: <RouteErrorElement />,
        children: [
          {
            element: <RouteTransition />,
            errorElement: <RouteErrorElement />,
            children: [
              {
                path: '/',
                element: (
                  <Navigate
                    replace
                    to={'/overview'}
                  />
                )
              },
              {
                path: '/overview',
                element: <OverviewRouteSlot />
              },
              {
                path: '/overlay',
                element: <OverlayGuard />
              },
              {
                path: '/agent',
                element: <Agent />,
                children: [
                  { index: true, element: <AgentIndex /> },
                  { path: 'chat', element: <AgentChat /> },
                  { path: 'settings', element: <AgentSettings /> },
                  // 任务已并入右栏面板（aside-tasks.tsx）：旧深链重定向到聊天，避免书签 / 磁贴 404
                  { path: 'tasks', element: <Navigate replace to="/agent/chat" /> }
                ]
              },
              { path: '/bookmark', element: <Bookmark /> },
              { path: '/calendar', element: <Calendar /> },
              { path: '/clipchamp', element: <Clipchamp /> },
              { path: '/clock', element: <Clock /> },
              { path: '/code', element: <Code /> },
              { path: '/collection', element: <Collection /> },
              { path: '/countdown', element: <Countdown /> },
              {
                path: '/directive',
                element: <Directive />,
                children: [
                  { index: true, element: <DirectiveLibraryPage /> },
                  { path: ':name', element: <DirectiveWorkspacePage /> }
                ]
              },
              { path: '/example', element: <Example /> },
              { path: '/gallery', element: <Gallery /> },
              {
                path: '/capture',
                element: <Capture />,
                children: [
                  // 叶仅占位保 URL；网格由 Capture 布局按 kind 渲染，避免 Outlet 卸壳
                  { index: true, element: <CaptureLeaf /> },
                  { path: 'recording', element: <CaptureLeaf /> }
                ]
              },
              { path: '/knowledge', element: <Knowledge /> },
              { path: '/marketplace', element: <Marketplace /> },
              { path: '/morph', element: <Morph /> },
              { path: '/navigation', element: <Navigate replace to="/overview" /> },
              { path: '/settings', element: <Settings /> },
              { path: '/signboard', element: <Signboard /> },
              { path: '/wallpaper', element: <Wallpaper /> }
            ]
          }
        ]
      }
    ]
  }
]

export const router = createBrowserRouter(routes)

export { routes }
