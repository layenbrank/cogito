import { createRoot } from 'react-dom/client'
import 'reflect-metadata'

import App from '@/App.tsx'
import { bootDesktop, bootEmbedded, reportCrashes } from '@/boot'
import { prepareShell } from '@/boot/diag.ts'
import { BootstrapFailure } from '@/components/fallback/bootstrap-failure.tsx'
import { ErrorBoundary } from '@/components/fallback/ErrorBoundary.tsx'
import { reportUnknown } from '@/utils/exception-report.ts'
import '@/styles/tailwind.css'
import '@/styles/index.scss'

/** React 生成 DOM id 的前缀，避免与页面既有 id 冲突 */
const IDENTIFIER_PREFIX = 'cogito'

// 认壳模式（右栏自载 / `?embedded=1`）：渲染分支与启动装配都据此决定
const { embedded } = prepareShell()

const rootElement = document.getElementById('root') as HTMLElement
const appRoot = createRoot(rootElement, {
  onCaughtError(error) {
    // 只打日志：ErrorBoundary / CaptureErrorBoundary / OverlayBoundary 已 reportUnknown
    console.error('Root caught an error:', error)
  },
  onUncaughtError(error) {
    console.error('Root caught an uncaught error:', error)
    reportUnknown(error, { kind: 'react.onUncaughtError' }, 'fatal')
  },
  onRecoverableError(error) {
    console.error('Root caught a recoverable error:', error)
    reportUnknown(error, { kind: 'react.onRecoverableError' }, 'warning')
  },
  identifierPrefix: IDENTIFIER_PREFIX
})

function renderApp() {
  appRoot.render(
    <ErrorBoundary
      boundaryId="root"
      title="界面加载失败">
      <App />
    </ErrorBoundary>
  )
}

async function bootstrap() {
  if (embedded) {
    await bootEmbedded()
    renderApp()
    return
  }

  try {
    await bootDesktop()
    // 最外层边界：`App` 函数体里的 hook（useKeyboard / useCaptureCommands /
    // useAutomationRunner）在 App 内部，只有从外面再包一层才能兜住它们的抛错。
    renderApp()
    // 崩溃补报在首屏之后（读磁盘 + 发 HTTP，不能拖慢启动）
    reportCrashes()
  } catch (error) {
    // bootstrap 失败绝不能白屏：渲染极简致命页 + 上报
    console.error('[boot] 初始化失败', error)
    reportUnknown(error, { kind: 'bootstrap' }, 'fatal')
    appRoot.render(<BootstrapFailure error={error} />)
  }
}

void bootstrap()
