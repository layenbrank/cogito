/**
 * 本轮把请求送到哪个 provider。用户点名的接入不探测、不替换。
 */
import type { ChatTarget } from '@cogito/chat/ports'
import { toast } from 'sonner'

import { parseModels } from '@/features/agent/context/model/providers'
import { isLocalKind, pickProvider, planRoute, readRouteTier } from '@/features/agent/context/model/route'
import { GET_PROVIDER_SECRET } from '@/features/persist'
import { isGatewayTarget } from '@/features/quota/gate'
import { useProviderStore, type AgentProvider } from '@/stores/provider'

/** 当前启用的 provider：优先显式选中的那个，否则取第一个启用的 */
function findActiveProvider(): AgentProvider | null {
  const state = useProviderStore.getState()
  const active = state.providers.find(function (provider) {
    return provider.id === state.activeProviderID && provider.enabled
  })
  if (active) return active
  return (
    state.providers.find(function (provider) {
      return provider.enabled
    }) ?? null
  )
}

/**
 * provider 行的模型：`model` 是指定值，缺失时取 `models` 列表首项。
 *
 * 两处都可能为空（行是手填的），空就当作「没配置好」返回 null —— 让上层给出可读的提示，
 * 而不是发一次必然失败的请求。
 */
function findActiveModel(provider: AgentProvider): string | null {
  const picked = provider.model?.trim()
  if (picked) return picked
  return parseModels(provider.models)[0] ?? null
}

/**
 * 云兜底候选：启用的、非本地 kind、且真的配了模型 —— 换过去没模型等于白跑一趟。
 *
 * 排序只认「真的能用」：先组织模型（登录即用），再存过密钥的接入，最后才按表的顺序取第一个。
 * 不这么做的话，兜底会掳到一个用户从没配过的 CLI 接入上，报错更加看不懂。
 */
async function findCloudFallback(
  providers: readonly AgentProvider[],
  excludeID: string
): Promise<AgentProvider | null> {
  const candidates = providers.filter(function (provider) {
    return (
      provider.enabled &&
      provider.id !== excludeID &&
      !isLocalKind(provider.kind) &&
      Boolean(findActiveModel(provider))
    )
  })
  if (candidates.length === 0) return null
  const gateway = candidates.find(function (provider) {
    return isGatewayTarget(provider.kind)
  })
  if (gateway) return gateway
  for (const candidate of candidates) {
    if (await GET_PROVIDER_SECRET(candidate.id)) return candidate
  }
  return candidates[0]
}

/**
 * 分层路由（S11）：**用户选中的接入优先**，只有「本轮是系统自动挑的本地 provider」才探测兜底。
 *
 * 四处刻意的克制：
 * ① 显式选择**不探测、不替换**：用户点名 DeepSeek，就不能因为本机装了 Ollama 被换走；
 * ② 探测/判定不可用（IPC 挂了、超时）**不降级**：探不出来不等于本地坏了，
 *    悄悄换云等于把这次对话送出本机；
 * ③ 兜底只挑「有模型」的非本地接入（空壳行挑不出模型，选中它连发送都会被挡）；
 * ④ 拉不到云接入就原地用本地：宁可让用户看到本地报错，也不要静默什么都不发。
 */
async function findRoutedProvider(): Promise<AgentProvider | null> {
  const state = useProviderStore.getState()
  const tier = readRouteTier()
  const picked = pickProvider({
    providers: state.providers,
    activeProviderID: state.activeProviderID,
    tier
  })
  if (!picked) return findActiveProvider()
  const provider =
    state.providers.find(function (item) {
      return item.id === picked.id
    }) ?? null
  if (!provider) return null
  // 用户自己点过（持久化的选择）就照办；只有系统给的默认值时，才允许按档位探测、兜底
  const isAutomatic = !state.activeProviderPicked
  if (!isAutomatic || tier !== 'local' || !isLocalKind(provider.kind)) return provider
  const reply = await planRoute(tier, findActiveModel(provider))
  if (!reply?.plan.degraded) return provider
  const cloud = await findCloudFallback(state.providers, provider.id)
  if (!cloud) {
    console.warn('[agent/route] 本地不可用且没有可用的云 provider：', reply.plan.reason)
    return provider
  }
  // 自动换路必须说出来：界面上还选着本地模型，实际却发给了云端，静默切换等于骗用户
  console.info('[agent/route] 本地不可用，本轮走云兜底：', reply.plan.reason)
  toast.info(`本机模型不可用（${reply.plan.reason || '连接失败'}），本轮改用 ${cloud.name}`)
  return cloud
}

function findProviderByID(providerID: string): AgentProvider | null {
  return (
    useProviderStore.getState().providers.find(function (provider) {
      return provider.id === providerID
    }) ?? null
  )
}

async function findChatTarget(): Promise<ChatTarget | null> {
  const provider = await findRoutedProvider()
  if (!provider) return null
  const model = findActiveModel(provider)
  if (!model) return null
  // providerID 用**本地行 id**：`agent_session.providerID` 存的就是它（会话归属要能在
  // 本地库里对上），goose 的 providerId（`kind`）在发起运行时再换算
  return { providerID: provider.id, model }
}

export { findChatTarget, findProviderByID }
