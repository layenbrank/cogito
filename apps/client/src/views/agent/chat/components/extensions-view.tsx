/**
 * 右栏「扩展」的版式（纯展示，不含 ACP / store）。
 *
 * 与 `aside-context-view.tsx` 一样分家的原因：右栏只有 280…340 宽，
 * 分组头 + 卡片 + 开关要能单独渲染量排版，不必先连上 agentd。
 *
 * 之前的问题：一串 `py-1.5` 的裸行，每行副标题都写「平台」—— 同一句话重复十遍
 * 等于没说；goose 明明在 `config.yaml` 里给了 `description` 却不显示。
 * 现在副标题走 `describeExtension`（MCP 给端点、内置 / 平台给 goose 的描述），
 * 并按类型分组（只有一类时，分组头就是这堆东西的说明）。
 */
import { Icon } from '@iconify/react/offline'
import { Button } from '@cogito/design/components/button'
import { Input } from '@cogito/design/components/input'
import { Switch } from '@cogito/design/components/switch'
import { useMemo, useState } from 'react'

import {
  describeExtension,
  EXTENSION_TYPE_LABELS,
  findExtensionKey,
  findExtensionName,
  type ExtensionEntry,
  type GooseExtension
} from '@/features/agent/context/model/extension'

import { AsideEmpty, AsideHead } from './aside-section'

/** 分组顺序：用户自己接的 MCP 在前，goose 自带的在后 */
const TYPE_ORDER: readonly GooseExtension['type'][] = ['mcp', 'builtin', 'platform']

const TYPE_ICONS: Record<GooseExtension['type'], string> = {
  mcp: 'lucide:plug',
  builtin: 'lucide:box',
  platform: 'lucide:cloud'
}

interface ExtensionsViewProps {
  entries: readonly ExtensionEntry[]
  /** 当前会话已加载的 extensionKey */
  sessionKeys: ReadonlySet<string>
  isLoading: boolean
  /** 正在写配置的那一条（开关置灰） */
  busyKey: string | null
  /** 当前会话存在（决定页脚说「本次会话已在运行」还是「新会话生效」） */
  hasSession: boolean
  onToggle: (entry: ExtensionEntry) => void
  onRefresh: () => void
  onManage: () => void
  className?: string
}

function ExtensionsView(props: ExtensionsViewProps) {
  const [query, updateQuery] = useState('')
  const needle = query.trim().toLowerCase()

  const visible = useMemo(
    function () {
      if (!needle) return props.entries
      return props.entries.filter(function (entry) {
        return (
          findExtensionName(entry.extension).toLowerCase().includes(needle) ||
          describeExtension(entry.extension).toLowerCase().includes(needle)
        )
      })
    },
    [props.entries, needle]
  )

  /** 按类型分组；只有一类时也保留分组头 —— 它就是这堆东西的说明 */
  const groups = useMemo(
    function () {
      return TYPE_ORDER.map(function (type) {
        const rows = visible.filter(function (entry) {
          return entry.extension.type === type
        })
        return { type, rows }
      }).filter(function (group) {
        return group.rows.length > 0
      })
    },
    [visible]
  )

  const enabledCount = props.entries.filter(function (entry) {
    return entry.enabled
  }).length

  function renderRow(entry: ExtensionEntry) {
    const key = findExtensionKey(entry)
    const name = findExtensionName(entry.extension)
    const isInSession = props.sessionKeys.has(key)
    return (
      <li key={key}>
        <div
          data-enabled={entry.enabled ? 'true' : 'false'}
          className="border-border/60 bg-card hover:bg-muted/30 flex items-center gap-2.5 rounded-xl border px-3 py-2 shadow-xs transition-colors">
          <span className="bg-muted text-muted-foreground flex size-7 shrink-0 items-center justify-center rounded-lg">
            <Icon
              icon={TYPE_ICONS[entry.extension.type]}
              aria-hidden
              className="size-3.5"
            />
          </span>
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="flex min-w-0 items-center gap-1.5">
              <span className="text-foreground min-w-0 flex-1 truncate text-sm font-medium">
                {name}
              </span>
              {isInSession ? (
                <span className="bg-primary/10 text-primary shrink-0 rounded px-1.5 py-0.5 text-xs leading-none">
                  本次已加载
                </span>
              ) : null}
            </span>
            <span className="text-muted-foreground line-clamp-2 text-xs leading-relaxed wrap-break-word">
              {describeExtension(entry.extension)}
            </span>
          </span>
          <Switch
            aria-label={`${name} 启用`}
            title={entry.enabled ? '已启用（新会话生效）' : '已停用'}
            checked={entry.enabled}
            disabled={props.busyKey === key}
            onCheckedChange={function () {
              props.onToggle(entry)
            }}
          />
        </div>
      </li>
    )
  }

  const isEmpty = !props.isLoading && props.entries.length === 0

  return (
    <div className={`flex min-h-0 flex-1 flex-col ${props.className ?? ''}`}>
      <AsideHead
        title="扩展"
        meta={
          props.entries.length === 0 ? undefined : `已启用 ${enabledCount}/${props.entries.length}`
        }>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="text-muted-foreground hover:text-foreground"
          aria-label="重新读取扩展"
          title="重新读取扩展配置"
          disabled={props.isLoading}
          onClick={props.onRefresh}>
          <Icon
            icon={props.isLoading ? 'lucide:loader-circle' : 'lucide:refresh-cw'}
            className={props.isLoading ? 'size-4 animate-spin' : 'size-4'}
          />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="text-muted-foreground hover:text-foreground"
          aria-label="打开扩展设置"
          title="打开设置 · 扩展（增删 MCP 服务）"
          onClick={props.onManage}>
          <Icon
            icon="lucide:settings"
            className="size-4"
          />
        </Button>
      </AsideHead>

      {props.entries.length > 0 ? (
        <div className="relative shrink-0 p-2.5">
          <Icon
            icon="lucide:search"
            aria-hidden
            className="text-muted-foreground pointer-events-none absolute top-1/2 left-5 size-4 -translate-y-1/2"
          />
          <Input
            value={query}
            placeholder="搜索扩展名称或说明"
            aria-label="搜索扩展"
            className="ps-9"
            onChange={function (event) {
              updateQuery(event.target.value)
            }}
          />
        </div>
      ) : null}

      {props.isLoading && props.entries.length === 0 ? (
        <p className="text-muted-foreground flex items-center gap-1.5 px-3 py-4 text-xs">
          <Icon
            icon="lucide:loader-circle"
            className="size-3.5 animate-spin"
          />
          正在读取扩展…
        </p>
      ) : null}

      {isEmpty ? (
        <AsideEmpty
          icon="lucide:puzzle"
          title="还没有扩展"
          description="扩展（MCP 服务与 goose 内置能力）在设置里添加，开启后对新会话生效。">
          <Button
            type="button"
            className="gap-1.5 px-3"
            onClick={props.onManage}>
            <Icon
              icon="lucide:plus"
              aria-hidden
            />
            添加 MCP
          </Button>
        </AsideEmpty>
      ) : null}

      {props.entries.length > 0 ? (
        <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto overscroll-y-contain px-2.5 pb-3">
          {groups.map(function (group) {
            return (
              <section
                key={group.type}
                className="flex flex-col gap-1.5">
                <div className="flex items-center gap-1.5 px-0.5">
                  <span className="text-muted-foreground text-xs font-medium">
                    {EXTENSION_TYPE_LABELS[group.type]}
                  </span>
                  <span className="text-muted-foreground/60 text-xs tabular-nums">
                    {group.rows.length}
                  </span>
                </div>
                <ul className="flex flex-col gap-1.5">{group.rows.map(renderRow)}</ul>
              </section>
            )
          })}

          {visible.length === 0 ? (
            <p className="text-muted-foreground px-2 py-8 text-center text-xs">没有匹配的扩展</p>
          ) : null}
        </div>
      ) : null}

      {props.entries.length > 0 ? (
        <div className="border-border/60 text-muted-foreground flex shrink-0 items-center gap-2 border-t px-3 py-2 text-xs">
          <span className="truncate">
            {props.hasSession ? '开关写全局配置；本次会话已在运行' : '开关写入全局配置，新会话生效'}
          </span>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="text-muted-foreground hover:text-foreground ms-auto h-7 shrink-0 gap-1 px-2 text-xs"
            onClick={props.onManage}>
            <Icon
              icon="lucide:plus"
              className="size-3.5"
            />
            添加 MCP
          </Button>
        </div>
      ) : null}
    </div>
  )
}

export { ExtensionsView }
export type { ExtensionsViewProps }
