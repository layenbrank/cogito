/**
 * 会话与身份底座：偏好 → Keyring → 令牌唤回 → 外观 → 租户订阅。
 *
 * 这是唯一**阻塞首屏**的一步：终端 / 字典 / 租户解析都假设「偏好已就绪、令牌在内存里」。
 */
import { syncActiveTenant, watchActiveTenant } from '@/features/quota/tenant.ts'
import { ensurePersist, ensureSecrets, findPref } from '@/features/persist'
import { adoptAppearance, watchAppearance } from '@/features/window/appearance'
import { hydrateAuthToken } from '@/utils/auth.ts'
import { useDictStore } from '@/stores/dict'

import type { Plugin } from './plugin.ts'

const sessionPlugin: Plugin = {
  name: 'session',
  blocking: true,
  async setup() {
    await ensurePersist()
    await ensureSecrets()
    // 刷新 / 重启后把 Keyring 里的令牌唤回内存并通知订阅者。
    // 不做这一步：令牌还在，但 session store / 租户解析在模块加载时已按「无令牌」
    // 跑完了初始化 —— 界面上就是「登录态丢了」。
    await hydrateAuthToken()
    adoptAppearance(findPref('window').appearance)
    watchAppearance()
    // 登录 / 切账号后重新解析租户，好让请求带上 `X-Tenant-ID`（网关按它算配额归属）
    watchActiveTenant()
    // 冷启动不阻塞的字典同步：本地 seed 立刻可用，远端目录等租户解析后再拉
    void startDictSync()
  }
}

function startDictSync(): Promise<void> {
  const dict = useDictStore.getState()
  return dict.bootstrap().then(function () {
    return syncActiveTenant().then(function (tenantID) {
      if (!tenantID) return
      return dict.syncRemote()
    })
  })
}

export { sessionPlugin }
