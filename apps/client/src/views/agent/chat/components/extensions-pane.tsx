/**
 * 右栏「扩展」：直接列出 goose 的扩展（MCP / 内置 / 平台）并就地开关。
 *
 * 原来长在输入区 `+` 面板里 —— `+` 拆掉后，这是它唯一没有别处入口的一块，
 * 所以整体搬到右栏，能力不变。
 *
 * 写的是全局配置（`config/extensions/*`），对新会话生效；
 * 已开会话的启停仍按 goose 的语义在设置页里调（`session/extensions/*`）。
 *
 * 这里只管数据与写入（读取 / 乐观切换 / 回滚）；排版在 `extensions-view.tsx`，
 * 窄栏排版可以单独渲染量尺寸（见那边文件头）。
 */
import { useEffect, useState } from 'react'
import { toast } from 'sonner'

import { findAcpHandle } from '@/features/agent/transport/agentd-connection'
import {
  fetchConfigExtensions,
  fetchSessionExtensions,
  writeConfigExtensionEnabled
} from '@/features/agent/backends/local/goose-extensions'
import { findThreadAcpSessionID, waitGooseReady } from '@/features/agent/session/port'
import {
  findExtensionKey,
  findExtensionName,
  type ExtensionEntry
} from '@/features/agent/context/model/extension'
import { useAgentStore } from '@/features/agent/session/history'

import { ExtensionsView } from './extensions-view'

function ExtensionsPane(props: { active: boolean; onManage: () => void }) {
  const [entries, updateEntries] = useState<ExtensionEntry[]>([])
  /** 当前会话已加载的 extensionKey；用于区分「仅配置」与「本次可用」 */
  const [sessionKeys, updateSessionKeys] = useState<ReadonlySet<string>>(new Set())
  const [isLoading, updateLoading] = useState(false)
  const [busyKey, updateBusyKey] = useState<string | null>(null)
  const [revision, updateRevision] = useState(0)

  const activeSessionID = useAgentStore(function (state) {
    return state.activeSessionID
  })
  const acpSessionID = activeSessionID ? findThreadAcpSessionID(activeSessionID) : null

  useEffect(
    function () {
      if (!props.active) return
      let cancelled = false
      async function load() {
        try {
          updateLoading(true)
          await waitGooseReady()
          const handle = await findAcpHandle()
          const snapshot = await fetchConfigExtensions(handle.connection)
          const inSession = acpSessionID
            ? await fetchSessionExtensions(handle.connection, acpSessionID)
            : []
          if (cancelled) return
          updateEntries(snapshot.extensions)
          updateSessionKeys(
            new Set(
              inSession.map(function (item) {
                return item.extensionKey
              })
            )
          )
        } catch (error) {
          console.warn('[composer-extensions] 读取扩展失败:', error)
          if (cancelled) return
          updateEntries([])
          updateSessionKeys(new Set())
        } finally {
          if (!cancelled) updateLoading(false)
        }
      }
      void load()
      return function () {
        cancelled = true
      }
    },
    [props.active, acpSessionID, revision]
  )

  async function toggle(entry: ExtensionEntry) {
    const key = findExtensionKey(entry)
    const next = !entry.enabled
    updateBusyKey(key)
    // 乐观切换，失败回滚
    updateEntries(function (prev) {
      return prev.map(function (item) {
        return item === entry ? { ...item, enabled: next } : item
      })
    })
    try {
      await waitGooseReady()
      const handle = await findAcpHandle()
      await writeConfigExtensionEnabled(handle.connection, key, next)
      toast.success(
        `${next ? '已启用' : '已停用'}「${findExtensionName(entry.extension)}」（新会话生效）`
      )
    } catch (error) {
      console.warn('[composer-extensions] 切换扩展失败:', error)
      toast.error(error instanceof Error ? error.message : '切换扩展失败')
      updateRevision(function (value) {
        return value + 1
      })
    } finally {
      updateBusyKey(null)
    }
  }

  return (
    <ExtensionsView
      entries={entries}
      sessionKeys={sessionKeys}
      isLoading={isLoading}
      busyKey={busyKey}
      hasSession={Boolean(acpSessionID)}
      onToggle={function (entry) {
        void toggle(entry)
      }}
      onRefresh={function () {
        updateRevision(revision + 1)
      }}
      onManage={props.onManage}
    />
  )
}

export { ExtensionsPane }
