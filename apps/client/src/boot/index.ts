/**
 * 启动装配表。
 *
 * 加一个插件 = 写一个 `Plugin` 然后放进下面两张表之一；顺序即装配顺序。
 * `blocking` 的插件串行 await（失败进致命页），其余装完即走。
 */
import { reportPendingCrashes } from '@/lib/diagnostics/crash-report.ts'

import { agentPlugin, termPlugin } from './agent.ts'
import { diagPlugin } from './diag.ts'
import { dictPlugin } from './dict.ts'
import { iconsPlugin } from './icons.ts'
import { runPlugins, type Plugin } from './plugin.ts'
import { sessionPlugin } from './session.ts'
import { spacePlugin } from './space.ts'
import { mirrorPlugin, viewPlugin } from './view.ts'

/** 桌面主窗：图标 → 诊断 → 会话底座（阻塞）→ 运行时订阅 → 空间 → 字典 → 墙面对外发布 */
const DESKTOP: readonly Plugin[] = [
  iconsPlugin,
  diagPlugin,
  sessionPlugin,
  termPlugin,
  agentPlugin,
  spacePlugin,
  dictPlugin,
  viewPlugin
]

/**
 * 嵌套壳（右栏自载 / `?embedded=1`）：没有任何 IPC。
 * 只装诊断（日志桥会自己跳过）与只读快照，其余主窗插件一律不跑，免得刷屏 ACL 报错。
 */
const EMBEDDED: readonly Plugin[] = [iconsPlugin, diagPlugin, mirrorPlugin]

function bootDesktop(): Promise<void> {
  return runPlugins(DESKTOP)
}

function bootEmbedded(): Promise<void> {
  return runPlugins(EMBEDDED)
}

/** 崩溃补报放在首屏之后：读磁盘 + 发 HTTP，绝不能拖慢启动 */
function reportCrashes(): void {
  void reportPendingCrashes()
    .then(function (result) {
      if (result.reported > 0 || result.kept > 0) {
        console.info('[boot] 崩溃补报', result)
      }
    })
    .catch(function (error: unknown) {
      console.warn('[boot] 崩溃补报失败', error)
    })
}

export { bootDesktop, bootEmbedded, reportCrashes }
