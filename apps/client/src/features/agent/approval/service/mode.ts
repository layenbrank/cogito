/**
 * 审批档的读写与运行期覆盖。
 *
 * 取值落 agent.json；同步到 goose 时必须同时：设会话 `mode`（`auto` 档会无条件放行，
 * 单改 permission.yaml 无效）与批量写 `tools/permissions` 作为细粒度覆盖。
 */
import { notifyScope, readScopeThread, subscribeScope } from '@/features/agent/thread-scope'
import { findPref, patchPref } from '@/features/persist'
import type { ApprovalMode } from '@/features/persist'

import { APPROVAL_META, TRANSIENT_THREAD_PREFIX } from '../constant'
import { isApprovalMode } from '../schema'

function findApprovalPolicy(value: string) {
  return isApprovalMode(value) ? APPROVAL_META[value] : null
}

/**
 * 最近一次写入的档位：内存里先落地，**UI 与后台续跑都要立刻看到**。
 *
 * `patchPref` 第一个 `await` 把 cache 更新推到微任务，而 `notifyScope()` 是同步的
 * —— 直接 `void patchPref(...)` 再 `notifyScope()` 只会让订阅者读到上一次的值，
 * 界面就停在旧档（第一次点「自动审批」，开关还显示「询问审批」）。
 * 所以先写这里、同步通知，落盘异步进行。
 *
 * `null` = 明确清除（回落到全局默认），与「没有记录」区分开。
 */
const pendingApproval = new Map<string, ApprovalMode | null>()

/**
 * 还没有会话时改的「下一个新会话的默认值」。
 *
 * 与 `pendingApproval` 同理：先写内存（UI 立即正确），落盘完成后清掉。
 */
let pendingDefaultApproval: ApprovalMode | null = null

/** 一次性任务会话的审批档只放内存，不落 `agent.json` */
function isTransientThread(threadID: string): boolean {
  return threadID.startsWith(TRANSIENT_THREAD_PREFIX)
}

/**
 * 落盘串行化：连点两次审批档时，**后点的必须后落盘**。
 *
 * 以前两次 `patchPref` 并发，谁先回来谁算数：界面显示第二次的档位，库里留的却是
 * 第一次的，重启后又变回去。
 */
let approvalWriteQueue: Promise<void> = Promise.resolve()

function enqueueApprovalWrite(build: () => Promise<void>): void {
  const next = approvalWriteQueue.then(build, build)
  // 前一次失败不该堵住后面的写入
  approvalWriteQueue = next.catch(function () {
    return undefined
  })
}

/** 按指定会话读（目标推进的后台续跑不在当前 UI 线程上下文里） */
function readApprovalModeFor(threadID: string): ApprovalMode {
  const pending = pendingApproval.get(threadID)
  const pref = findPref('agent')
  // `null` = 运行期覆盖已撤掉，**回落这个会话自己的持久档**：
  // 直接返回全局默认会让绑定会话（fixed）里用户选过的档在一次任务后被默默换掉。
  if (pending === undefined || pending === null) {
    return pref.approvalByThread[threadID] ?? pref.approvalMode
  }
  return pending
}

function readApprovalMode(): ApprovalMode {
  const threadID = readScopeThread()
  // 会话级：有记录用记录；**新会话没有记录就回落到默认值** —— 不沿用上一个会话的选择
  if (!threadID) return pendingDefaultApproval ?? findPref('agent').approvalMode
  return readApprovalModeFor(threadID)
}

/** 按指定会话写：多会话并发推进时不能互相污染 */
function writeApprovalModeFor(threadID: string, mode: ApprovalMode): void {
  if (pendingApproval.get(threadID) === mode) return
  pendingApproval.set(threadID, mode)
  notifyScope()
  // 一次性任务会话：档位只放内存，别为它写盘
  if (isTransientThread(threadID)) return
  enqueueApprovalWrite(function () {
    const pref = findPref('agent')
    return patchPref('agent', {
      approvalByThread: { ...pref.approvalByThread, [threadID]: mode }
    }).then(function () {
      // 期间又被改成别的档就留着，别把更新的值清掉
      if (pendingApproval.get(threadID) === mode) pendingApproval.delete(threadID)
    })
  })
}

/** 清除会话偏好（回落全局默认）；一次性任务会话从来没落过盘 */
function clearApprovalModeFor(threadID: string): void {
  if (pendingApproval.get(threadID) === null) return
  pendingApproval.set(threadID, null)
  notifyScope()
  if (isTransientThread(threadID)) return
  const pref = findPref('agent')
  if (!(threadID in pref.approvalByThread)) {
    pendingApproval.delete(threadID)
    return
  }
  enqueueApprovalWrite(function () {
    // 轮到自己时再读：前一次写入可能刚把这个会话的记录改了
    const current = findPref('agent')
    const next = { ...current.approvalByThread }
    delete next[threadID]
    return patchPref('agent', { approvalByThread: next }).then(function () {
      if (pendingApproval.get(threadID) === null) pendingApproval.delete(threadID)
    })
  })
}

function writeApprovalMode(mode: ApprovalMode): void {
  const threadID = readScopeThread()
  if (!threadID) {
    // 还没有会话（首条消息发出前）：只改「下一个新会话」的默认值
    pendingDefaultApproval = mode
    enqueueApprovalWrite(function () {
      return patchPref('agent', { approvalMode: mode }).then(function () {
        if (pendingDefaultApproval === mode) pendingDefaultApproval = null
      })
    })
    notifyScope()
    return
  }
  writeApprovalModeFor(threadID, mode)
}

/** 供 `useSyncExternalStore` 订阅：切会话 / 改审批档都会触发 */
function subscribeApproval(listener: () => void): () => void {
  return subscribeScope(listener)
}

/**
 * 只放内存的**运行期**审批覆盖（任务 / 一次性流程用）。
 *
 * 与 `writeApprovalModeFor` 的区别：不写 `agent.json`。任务把用户会话的审批档改成
 * 任务档再清掉的行为，会静默重置用户自己的选择；运行期覆盖在 `clear` 后自然回落。
 */
function applyTransientApproval(threadID: string, mode: ApprovalMode): void {
  const id = threadID.trim()
  if (!id) return
  pendingApproval.set(id, mode)
  notifyScope()
}

/**
 * 撤掉运行期覆盖，**不动持久化偏好**。
 *
 * `applyTransientApproval` 期间若调 `clearApprovalModeFor`，会把用户给这个会话选过的
 * 审批档从 `agent.json` 里删掉 —— 用户跑一次定时任务就永久丢失自己的选择。
 */
function releaseTransientApproval(threadID: string): void {
  const id = threadID.trim()
  if (!id) return
  if (pendingApproval.delete(id)) notifyScope()
}

export {
  applyTransientApproval,
  clearApprovalModeFor,
  findApprovalPolicy,
  readApprovalMode,
  readApprovalModeFor,
  releaseTransientApproval,
  subscribeApproval,
  writeApprovalMode,
  writeApprovalModeFor
}
