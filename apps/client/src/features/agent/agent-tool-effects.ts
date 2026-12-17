/**
 * 工具效果的**权威缓存**：审批判定用它回答「这个工具是不是只读」。
 *
 * 数据源是 Rust 的工具目录（`tools::catalog()` 的 `effect`），与 `/internal/tools/list`、
 * MCP 侧的工具面同源。以前前端只有按名字分词这一种判据 —— `tree` / `structure` /
 * `summary` 这类名字不在读动词表里，`classifyToolEffect` 又 fail-closed 按写，
 * 于是计划模式把**真只读**的工具直接 `reject_once`，模型只看到 goose 的
 * `DECLINED_RESPONSE`（「用户拒绝」），于是放弃取证、交一份带〔待核〕的计划。
 *
 * 只缓存本地工具（`cogito_*`）。corex 与第三方 MCP 的工具不在 Rust 目录里，查不到就返回
 * `null`（未知），由审批策略决定「计划模式推卡 / 只读档按名字兜底」。
 *
 * 查表是**同步**的（审批在事件泵里跑，不能 await）：启动时预热一次；没预热到就返回
 * `null`（未知），不会阻塞或报错。
 */
import { GET_AGENT_TOOL_CATALOG } from '@/apis/agent-runtime'
import { stripServerPrefix } from '@cogito/agent-protocol/policy'

/** 工具名（已剥 server 前缀）→ 是否只读 */
let effects: ReadonlyMap<string, boolean> | null = null
let loading: Promise<boolean> | null = null
/**
 * 预热状态（诊断用）。
 *
 * `failed` 不是终态：下一次 `ensureToolEffects()` 会再试一次。启动时桥可能还没就绪，
 * 一次失败后如果永远不再试，整个进程都会退回「按名字分词」——`cogito_code_impact`
 * 这类真只读工具在计划模式下会被判成写并直接 `reject_once`，模型收不到证据就停笔。
 */
let status: 'idle' | 'loading' | 'ready' | 'failed' = 'idle'
let lastError: unknown = null

async function ensureToolEffects(): Promise<boolean> {
  if (effects) return true
  if (!loading) {
    status = 'loading'
    loading = GET_AGENT_TOOL_CATALOG()
      .then(function (rows) {
        const map = new Map<string, boolean>()
        for (const row of rows) {
          map.set(stripServerPrefix(row.name), row.effect === 'read')
        }
        effects = map
        status = 'ready'
        lastError = null
        return true
      })
      .catch(function (error: unknown) {
        // 拿不到目录只是回退到名字启发式，不该让任何流程失败；下一次运行前会重试
        status = 'failed'
        lastError = error
        console.warn('[agent/tool-effects] 读取工具目录失败，回退按名字判断:', error)
        return false
      })
      .finally(function () {
        loading = null
      })
  }
  return loading
}

function readToolEffectsStatus(): 'idle' | 'loading' | 'ready' | 'failed' {
  return status
}

function readToolEffectsError(): unknown {
  return lastError
}

/**
 * 工具是否只读。
 *
 * - `true` / `false`：目录里有这个工具，按它的 `effect`；
 * - `null`：目录**已加载**但不认识这个工具（corex、第三方 MCP）；
 * - `undefined`：目录还没加载完 —— 调用方应回退到「按名字分词」的旧口径，
 *   而不是把它当成「未知工具」（否则一次未预热的查询就会把写工具变成一张审批卡）。
 */
function readToolReadOnly(toolName: string): boolean | null | undefined {
  if (!effects) return undefined
  const hit = effects.get(stripServerPrefix(toolName))
  return hit === undefined ? null : hit
}

/** 测试 / 重置用：丢掉缓存（不动 Rust 侧） */
function resetToolEffects(): void {
  effects = null
  status = 'idle'
  lastError = null
}

/**
 * 快照当前工具效果目录（`含 server 前缀剥离后的工具名 → 是否只读`），随 run 发给宿主。
 * 未加载时返回 null（宿主回退名字启发式）。
 */
function readToolEffectMap(): Record<string, boolean> | null {
  if (!effects) return null
  const map: Record<string, boolean> = {}
  for (const [name, readOnly] of effects) map[name] = readOnly
  return map
}

export {
  ensureToolEffects,
  readToolEffectMap,
  readToolEffectsError,
  readToolEffectsStatus,
  readToolReadOnly,
  resetToolEffects
}
