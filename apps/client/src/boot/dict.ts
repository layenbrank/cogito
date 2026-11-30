/**
 * 状态字典：本地 seed 冷启动，远端目录等租户解析后再拉。
 *
 * 远端目录接口要求 `X-Tenant-ID`，所以顺序是「先解析租户，成功才同步」；
 * 解析失败（未登录 / 网关不通）就只用本地 seed，不报错也不阻塞。
 * 后续「登录 / 切账号 / 租户解析完成」由 `features/quota/tenant.ts` 再触发一次
 * `syncRemote`（store 内部按「租户 + 时效」去重），这里只负责冷启动这一次。
 */
import { syncActiveTenant } from '@/features/quota/tenant.ts'
import { useDictStore } from '@/stores/dict'

import type { Plugin } from './plugin.ts'

async function syncDict(): Promise<void> {
  const dict = useDictStore.getState()
  await dict.bootstrap()
  const tenantID = await syncActiveTenant()
  if (!tenantID) return
  await dict.syncRemote()
}

const dictPlugin: Plugin = {
  name: 'dict',
  setup: syncDict
}

export { dictPlugin }
