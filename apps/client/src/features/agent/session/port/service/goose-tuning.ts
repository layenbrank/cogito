/**
 * 一轮开始前写进 goose 的软参数：自动压缩、温度、思考档、本次运行的 provider / model。
 * 失败只 warn，不挡发送。键名来自 `port/session/constant`，通道是 agentd 白名单 `invokeGoose`。
 */
import {
  AUTO_COMPACT_RANGE,
  AUTO_COMPACT_THRESHOLD,
  CONFIG_AUTO_COMPACT_THRESHOLD,
  CONFIG_TEMPERATURE,
  CONFIG_THINKING_EFFORT,
  GOOSE_CONFIG_READ,
  GOOSE_CONFIG_UPSERT,
  GOOSE_DEFAULTS_SAVE,
  GOOSE_SESSION_SET_CONFIG_OPTION,
  GOOSE_THINKING_CONFIG_ID
} from '@/features/agent/session/port/constant'
import { findModelKey, findModelPref } from '@/features/agent/context/model/model-prefs'
import { recordThinkingApplied } from '@/features/agent/context/model/thinking-capability'
import { resolveThinkingValue } from '@/features/agent/context/model/thinking-effort-map'
import { toGooseTemperature } from '@/features/agent/context/model/tuning'
import { readThinkingLevelFor } from '@/features/agent/thinking-level'
import { invokeGoose } from '@/features/agent/transport/agentd-rpc'
import type { ThinkingLevel } from '@/features/persist'

import { waitGooseReady } from './readiness'
import { sessionByThread } from './thread-record'

/** 上一次写进 goose 全局键的值：没变就不重复 upsert */

let lastThinkingEffort: string | null = null

/**

 * 自动压缩阈值：没配过就写 Desktop 默认 0.8。
 *
 * `aside-context` 一直在告诉用户「达到阈值会自动压缩」，但那个阈值在本仓
 * **从未被写过**（`goose-providers.ts` 里的 `ensureAutoCompactThreshold` 没有调用方，
 * 且它依赖已经被移除的直连 ACP）。于是 goose 只能用它自己的默认值，界面上那句
 * 承诺与实际行为不对应。这里走 agentd 的白名单通道补一次，成功一次就不再写。
 */

let autoCompactEnsured = false

async function ensureGooseAutoCompact(): Promise<void> {
  if (autoCompactEnsured) return
  try {
    const current = await invokeGoose<{ value?: unknown } | null>(GOOSE_CONFIG_READ, {
      key: CONFIG_AUTO_COMPACT_THRESHOLD,
      isSecret: false
    })
    const value = typeof current?.value === 'number' ? current.value : 0
    if (!(value > 0 && value <= 1)) {
      await invokeGoose(GOOSE_CONFIG_UPSERT, {
        key: CONFIG_AUTO_COMPACT_THRESHOLD,
        value: AUTO_COMPACT_THRESHOLD,
        isSecret: false
      })
    }
    autoCompactEnsured = true
  } catch (error) {
    // 软参数：写不进去不影响这一轮，下一轮再试
    console.warn('[agent/session] 自动压缩阈值同步跳过:', error)
  }
}

/**

 * 读 goose 当前的自动压缩阈值。
 *
 * 读不到（旧库 / goose 未就绪）返回 `null` —— UI 那时显示默认值，而不是编一个 0。
 */

async function readGooseAutoCompactThreshold(): Promise<number | null> {
  try {
    const current = await invokeGoose<{ value?: unknown } | null>(GOOSE_CONFIG_READ, {
      key: CONFIG_AUTO_COMPACT_THRESHOLD,
      isSecret: false
    })
    const raw = current?.value
    const value = typeof raw === 'number' ? raw : Number(raw)
    return Number.isFinite(value) && value > 0 && value <= 1 ? value : null
  } catch (error) {
    console.warn('[agent/session] 读取自动压缩阈值失败:', error)
    return null
  }
}

/**

 * 写自动压缩阈值。
 *
 * 值落 goose 全局配置（不是本地偏好）：那是 goose 真正读的键，只写本地会出现
 * 「界面改了、行为没变」。写成功后标记「已显式配置」，下一轮不必再补默认值。
 */

async function writeGooseAutoCompactThreshold(value: number): Promise<number> {
  const next = Math.min(AUTO_COMPACT_RANGE.max, Math.max(AUTO_COMPACT_RANGE.min, Number(value)))
  await waitGooseReady()
  await invokeGoose(GOOSE_CONFIG_UPSERT, {
    key: CONFIG_AUTO_COMPACT_THRESHOLD,
    value: next,
    isSecret: false
  })
  autoCompactEnsured = true
  return next
}

/**

 * 温度写进 goose 全局配置（对新会话生效）。
 * 界面滑杆是 0–2，goose 只收 0–1 —— 钳制在 `toGooseTemperature` 里做。
 */

async function applyGooseTemperature(temperature: number): Promise<void> {
  try {
    await waitGooseReady()
    await invokeGoose(GOOSE_CONFIG_UPSERT, {
      key: CONFIG_TEMPERATURE,
      value: toGooseTemperature(temperature),
      isSecret: false
    })
  } catch (error) {
    console.warn('[agent/session] 温度同步跳过:', error)
  }
}

/**

 * 把某个模型的思考档位落到 goose。
 *
 * 两条路都要走，缺一条就会「界面变了、模型没变」：
 * - 全局键 `GOOSE_THINKING_EFFORT`（对**新**会话生效）；
 * - 已开会话 `configOptions` 里的 thinking 选择项（**本轮**就生效），并把可选值记进
 *   `thinking-capability` —— 那是「这个模型能调到哪几档」唯一的真凭据。
 *
 * 软参数不挡发送：失败只 warn 并返回 null。
 */

async function applyGooseThinking(
  threadID: string,
  providerID: string,
  modelID?: string | null,
  override?: ThinkingLevel | null
): Promise<string | null> {
  const model = modelID?.trim() ?? ''
  const key = findModelKey(providerID, model)
  try {
    const level =
      override ?? readThinkingLevelFor(threadID) ?? findModelPref(providerID, model).thinking
    await waitGooseReady()
    const record = sessionByThread.get(threadID.trim())
    const sessionId = record?.sessionID ?? null
    // 可选值目前只能靠「试一下」：goose 不会主动把 configOptions 推给我们，
    // 而为了读它去改一次 mode 是有副作用的错做法。拿不到就让 `resolveThinkingValue`
    // 按全局档位直出（那对新会话一定生效）。
    const available: string[] | null = null
    const dispatch = resolveThinkingValue(level, available)
    if (lastThinkingEffort !== level) {
      await invokeGoose(GOOSE_CONFIG_UPSERT, {
        key: CONFIG_THINKING_EFFORT,
        value: level,
        isSecret: false
      })
      lastThinkingEffort = level
    }
    // 会话内立刻生效：模型没有这个选项时 goose 会拒，按软参数处理（不拦发送）
    let sessionApplied = false
    if (sessionId) {
      try {
        await invokeGoose(GOOSE_SESSION_SET_CONFIG_OPTION, {
          sessionId,
          configId: GOOSE_THINKING_CONFIG_ID,
          value: dispatch.value
        })
        sessionApplied = true
      } catch (error) {
        console.info('[agent/session] 本会话不支持 thinking_effort，只写了全局键:', error)
      }
    }
    // 作用域只由「这一值到底写进了哪一层」决定：会话拒了还报 session，
    // 界面就会说「本轮已生效」，而实际只有下一轮（新会话）才会变。
    const applied = dispatch.matched ? dispatch.value : level
    recordThinkingApplied(key, applied, sessionApplied ? 'session' : 'global')
    return applied
  } catch (error) {
    console.warn('[agent/session] 思考强度同步跳过:', error)
    return null
  }
}

async function applyThinkingToOpenSessions(
  providerID: string,
  modelID?: string | null
): Promise<void> {
  const model = modelID?.trim() ?? ''
  const targets: string[] = []
  for (const thread of sessionByThread.values()) {
    // 会话表里没有 provider/model 缓存：按「全都推一遍」处理（幂等，且不会漏）
    targets.push(thread.threadID)
  }
  if (targets.length === 0) {
    await applyGooseThinking('', providerID, model)
    return
  }
  const settled = await Promise.allSettled(
    targets.map(function (threadID) {
      return applyGooseThinking(threadID, providerID, model)
    })
  )
  for (const result of settled) {
    if (result.status === 'rejected') {
      console.warn('[agent/session] 思考强度同步失败:', result.reason)
    }
  }
}

/** 切换 provider / model：写 goose defaults（对已开会话的切换在下一次 run 时随 mode 生效） */

async function switchGooseProviderModel(
  providerID: string,
  modelID: string | undefined
): Promise<void> {
  await waitGooseReady()
  try {
    await invokeGoose(GOOSE_DEFAULTS_SAVE, { providerId: providerID, modelId: modelID ?? null })
  } catch (error) {
    console.warn('[agent/session] defaultsSave 跳过:', error)
  }
}

/** 上一次已写进 defaults 的运行目标：同目标不重复写（写 defaults 对用户是可见副作用） */

let lastRunTarget = ''

/**

 * 把**本轮显式指定的** provider / model 落到 goose defaults。
 *
 * 为什么不是「发个参数给 agentd 就完了」：agentd 的 run input 里没有模型字段，goose 建会话
 * 时读的是自己的 defaults。内联改写 / 子代理 / 目标首轮这些场景**本轮就要新建会话**，
 * 不先写 defaults 就会用用户当前的默认模型 —— 调用方传进来的 provider 白传（F-014）。
 *
 * 已开的会话不会因此换模型（goose 的会话级 model 配置项还没接），这里只保证「这一轮
 * 要新建的会话」按指定目标创建。失败只 warn：模型是软参数，不挡发送。
 */

async function applyRunTarget(providerID: string, modelID?: string): Promise<void> {
  const provider = providerID.trim()
  if (!provider) return
  const model = modelID?.trim() ?? ''
  const key = `${provider}|${model}`
  if (key === lastRunTarget) return
  lastRunTarget = key
  await switchGooseProviderModel(provider, model || undefined)
}

export {
  applyGooseTemperature,
  applyGooseThinking,
  applyRunTarget,
  applyThinkingToOpenSessions,
  AUTO_COMPACT_RANGE,
  ensureGooseAutoCompact,
  readGooseAutoCompactThreshold,
  switchGooseProviderModel,
  writeGooseAutoCompactThreshold
}
