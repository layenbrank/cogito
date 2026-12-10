/**
 * 活动流的一行（替代旧的 8 种工具卡）。
 *
 * 每一行只做三件事：
 * 1. 用 `ActivityRow` 排「图标 + 动词 + 等宽对象 + 统计 + 状态」（行高 28px，全工具一致）；
 * 2. 展开时按变体给**详情**（写文件 = CodeDiff；命令 = 命令 + 输出；联网 = 来源清单；
 *    检索 = 命中段落；其余 = 参数 / 结果原文）；
 * 3. 有待审批时在行下挂 `ApprovalBar`（不弹窗、不藏在折叠里）。
 *
 * 解析全部复用已测过的纯函数（`parse-tool-result` / `tool-output`），这里不再各卡一套判断。
 */
import {
  useAui,
  useToolCallElapsed,
  type ToolCallMessagePartProps
} from '@assistant-ui/react'
import { CodeDiff } from '@cogito/design/assistant/code-diff'
import { ActivityRow } from '@cogito/design/assistant/activity-row'
import { Terminal, TerminalContent } from '@cogito/design/assistant/terminal'
import { formatToolElapsed } from '@cogito/design/assistant/tool'
import { cn } from 'cn'
import { memo, useEffect, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'

import {
  toSubagentStatus,
  toToolActivity,
  type ToolActivityMeta
} from '@/views/agent/chat/components/activity/model'
import {
  mapToolCallState,
  parseCalendarEvents,
  parseRetrievalHits,
  parseToolOutputText,
  parseWebSources,
  parseWriteCodeDiff
} from '@/views/agent/chat/components/parse-tool-result'
import { ApprovalBar } from '@/views/agent/chat/components/tool-card-approval-bar'
import { formatDetail } from '@/views/agent/chat/components/tool-card-format'
import { leaveNewThread } from '@/views/agent/chat/components/new-thread'
import { openAsideTerminal } from '@/views/agent/chat/components/open-aside-terminal'
import { toShellCommand } from '@/views/agent/chat/components/tool-output'
import { isEmbeddedTerminalTool } from '@/features/agent/tool-labels'

type RowStatus = 'running' | 'done' | 'failed' | 'waiting' | 'cancelled'

function toRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object') return null
  return value as Record<string, unknown>
}

function toRowStatus(props: ToolCallMessagePartProps): RowStatus {
  const state = mapToolCallState(props)
  if (state === 'approval-requested') return 'waiting'
  if (state === 'output-denied') return 'cancelled'
  if (state === 'output-error') return 'failed'
  if (state === 'input-available') return 'running'
  return 'done'
}

/** 结果里常见的是「序列化后的 JSON 字符串」：能解析就排版，解析不了就原样 */
function prettify(text: string): string {
  const trimmed = text.trim()
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return text
  try {
    return JSON.stringify(JSON.parse(trimmed), null, 2)
  } catch (error) {
    console.warn('[agent/activity] 结果不是合法 JSON，按原文展示', error)
    return text
  }
}

function CopyAction(props: { text: string }) {
  const [copied, setCopied] = useState(false)
  return (
    <button
      type="button"
      className="text-muted-foreground hover:text-foreground shrink-0 text-xs transition-colors"
      onClick={function () {
        void navigator.clipboard.writeText(props.text).then(function () {
          setCopied(true)
          window.setTimeout(function () {
            setCopied(false)
          }, 1200)
        })
      }}>
      {copied ? '已复制' : '复制'}
    </button>
  )
}

/** 参数 / 结果原文：`field` 浅底，不套第二层描边卡 */
function TextPanel(props: { label: string; text: string }) {
  const text = useMemo(
    function () {
      return prettify(props.text)
    },
    [props.text]
  )
  if (!text.trim()) return null
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <div className="flex min-w-0 items-center gap-2">
        <span className="text-muted-foreground text-xs font-medium">{props.label}</span>
        <span className="ms-auto flex">
          <CopyAction text={text} />
        </span>
      </div>
      <pre className="bg-foreground/4 dark:bg-foreground/6 text-foreground/85 max-h-72 overflow-auto rounded-md p-2 font-mono text-xs leading-relaxed whitespace-pre-wrap wrap-break-word">
        {text}
      </pre>
    </div>
  )
}

function readString(record: Record<string, unknown> | null, keys: readonly string[]): string {
  if (!record) return ''
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return ''
}

function RawDetails(props: { part: ToolCallMessagePartProps; outputText: string }) {
  const args = toRecord(props.part.args)
  const argsText =
    props.part.argsText?.trim() ||
    (args && Object.keys(args).length > 0 ? formatDetail(args) : '')
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <TextPanel
        label="参数"
        text={argsText}
      />
      <TextPanel
        label="结果"
        text={props.outputText || (props.part.result === undefined || props.part.result === null ? '' : formatDetail(props.part.result))}
      />
    </div>
  )
}

/** 工具结果可能是被序列化过的 JSON 字符串（MCP 文本通道） */
function toResultRecord(value: unknown): Record<string, unknown> | null {
  const record = toRecord(value)
  if (record) return record
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed.startsWith('{')) return null
  try {
    return toRecord(JSON.parse(trimmed))
  } catch (error) {
    console.warn('[agent/activity] 工具结果不是合法 JSON，按原文展示', error)
    return null
  }
}

const STATUS_PILL_CLASS: Record<string, string> = {
  muted: 'bg-muted text-muted-foreground',
  success: 'bg-success/10 text-success',
  danger: 'bg-destructive/10 text-destructive',
  warning: 'bg-warning/10 text-warning'
}

/**
 * 浏览器操作详情（对照 Codex 的 `McpToolCall` / VS Code 的工具进度）：
 * 页面标题 + 地址 + 动作（selector / value）+ 可交互元素大纲 + 正文 / 截图 + 失败原因。
 */
function BrowserDetails(props: { part: ToolCallMessagePartProps; outputText: string }) {
  const record = toResultRecord(props.part.result)
  const args = toRecord(props.part.args)
  const url = readString(record, ['url']) || readString(args, ['url'])
  const title = readString(record, ['title'])
  const reason = readString(record, ['reason'])
  const selector = readString(args, ['selector']) || readString(record, ['selector'])
  const action = readString(args, ['action']) || readString(args, ['mode'])
  const value = typeof args?.value === 'string' ? args.value : ''
  const text = readString(record, ['text'])
  // 截图两种形状：bridge 直返 `{mimeType, base64}`，或 ACP 的 `content:[{type:'image', data, mimeType}]`
  const blocks = Array.isArray(record?.content) ? record.content.map(toRecord) : []
  const image =
    blocks.find(function (block) {
      return block?.type === 'image' || typeof block?.data === 'string'
    }) ?? null
  const mime = readString(record, ['mimeType']) || readString(image, ['mimeType'])
  const base64 = readString(record, ['base64', 'data']) || readString(image, ['data', 'base64'])
  const truncated = record?.truncated === true
  const items = Array.isArray(record?.items) ? record.items : []
  const requests = Array.isArray(record?.requests)
    ? record.requests
    : Array.isArray(record?.entries)
      ? record.entries
      : []
  const total = typeof record?.total === 'number' ? record.total : items.length
  const shown = items.slice(0, 12)

  if (!url && !title && !text && !base64 && !reason && items.length === 0 && requests.length === 0) {
    return (
      <RawDetails
        part={props.part}
        outputText={props.outputText}
      />
    )
  }

  return (
    <div className="flex min-w-0 flex-col gap-2">
      {title || url ? (
        <div className="flex min-w-0 items-baseline gap-2">
          {title ? (
            <span className="text-foreground/85 min-w-0 flex-1 truncate text-xs font-medium">
              {title}
            </span>
          ) : null}
          {url ? (
            <a
              href={url}
              target="_blank"
              rel="noreferrer"
              className={cn(
                'text-muted-foreground hover:text-primary min-w-0 font-mono text-xs underline-offset-2 hover:underline',
                title ? 'shrink-0' : 'flex-1 truncate'
              )}>
              {url.replace(/^https?:\/\//i, '')}
            </a>
          ) : null}
        </div>
      ) : null}
      {action || selector || value ? (
        <div className="text-muted-foreground flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1 font-mono text-xs">
          {action ? <span className="text-foreground/75">{action}</span> : null}
          {selector ? <span className="truncate">{selector}</span> : null}
          {value ? <span className="text-foreground/60 truncate">{value}</span> : null}
        </div>
      ) : null}
      {reason ? <p className="text-destructive text-xs leading-relaxed">{reason}</p> : null}
      {shown.length > 0 ? (
        <div className="flex min-w-0 flex-col gap-1">
          <ul className="flex min-w-0 flex-col gap-1">
            {shown.map(function (item, index) {
              const row = toRecord(item)
              const tag = readString(row, ['tag'])
              const type = readString(row, ['type'])
              const label = readString(row, ['text'])
              const cssPath = readString(row, ['selector'])
              return (
                <li
                  key={`${cssPath}:${index}`}
                  className="flex min-w-0 items-baseline gap-2">
                  <span className="text-muted-foreground shrink-0 font-mono text-xs">
                    {tag}
                    {type ? `[${type}]` : ''}
                  </span>
                  <span className="text-foreground/80 min-w-0 flex-1 truncate text-xs">
                    {label || '(无文本)'}
                  </span>
                  <span
                    title={cssPath}
                    className="text-muted-foreground/70 max-w-[45%] shrink-0 truncate font-mono text-xs">
                    {cssPath}
                  </span>
                </li>
              )
            })}
          </ul>
          {total > shown.length ? (
            <span className="text-muted-foreground/70 text-xs">还有 {total - shown.length} 个元素</span>
          ) : null}
        </div>
      ) : null}
      {requests.length > 0 ? (
        <ul className="flex min-w-0 flex-col gap-1">
          {requests.slice(0, 12).map(function (request, index) {
            const row = toRecord(request)
            const method = readString(row, ['method'])
            const target = readString(row, ['url', 'path'])
            const kind = readString(row, ['kind', 'mime'])
            const status = row?.status
            const durationMs = typeof row?.durationMs === 'number' ? row.durationMs : null
            return (
              <li
                key={`${method}:${target}:${index}`}
                className="flex min-w-0 items-baseline gap-2 font-mono text-xs">
                <span className="text-foreground/75 shrink-0">{method || 'GET'}</span>
                <span className="text-muted-foreground min-w-0 flex-1 truncate">{target}</span>
                {kind ? (
                  <span className="text-muted-foreground/60 max-w-[25%] shrink-0 truncate">
                    {kind}
                  </span>
                ) : null}
                {durationMs !== null ? (
                  <span className="text-muted-foreground/70 shrink-0 tabular-nums">
                    {durationMs >= 1000
                      ? `${(durationMs / 1000).toFixed(1)}s`
                      : `${Math.round(durationMs)}ms`}
                  </span>
                ) : null}
                {typeof status === 'number' ? (
                  <span
                    className={cn(
                      'shrink-0 tabular-nums',
                      status >= 400 ? 'text-destructive' : 'text-muted-foreground'
                    )}>
                    {status}
                  </span>
                ) : null}
              </li>
            )
          })}
        </ul>
      ) : null}
      {text ? (
        <TextPanel
          label={truncated ? '正文（已截断）' : '正文'}
          text={text}
        />
      ) : null}
      {base64 && mime ? (
        <img
          alt={title || '页面截图'}
          src={`data:${mime};base64,${base64}`}
          className="border-border/60 max-h-72 w-auto max-w-full rounded-md border object-contain"
        />
      ) : null}
    </div>
  )
}

/**
 * 子任务详情（对照 VS Code 的 `ChatSubagentContentPart`）：
 * 标题 + 状态药丸 + 打开子会话 + 运行目标 / 层级 + 指令 + 摘要 / 失败原因。
 */
function SubagentDetails(props: { part: ToolCallMessagePartProps }) {
  const aui = useAui()
  const [opening, setOpening] = useState(false)
  const record = toResultRecord(props.part.result)
  const args = toRecord(props.part.args)
  const title = readString(record, ['title']) || readString(args, ['title'])
  const prompt = readString(args, ['prompt'])
  const summary = readString(record, ['summary'])
  const error = readString(record, ['error'])
  const sessionID = readString(record, ['sessionID', 'sessionId'])
  const jobID = readString(record, ['jobID', 'id']) || readString(args, ['jobID'])
  const model = readString(args, ['model']) || readString(record, ['model'])
  const depth =
    typeof record?.depth === 'number'
      ? record.depth
      : typeof args?.depth === 'number'
        ? args.depth
        : null
  const timedOut = record?.timedOut === true || record?.status === 'unknown'
  const status = toSubagentStatus(record?.status)
  const meta = [jobID, model, depth === null ? '' : `第 ${depth} 层`].filter(Boolean)

  function openSession() {
    if (!sessionID || opening) return
    setOpening(true)
    // 切到已有会话 = 放弃未落库的新会话，归属槽要清
    leaveNewThread()
    void aui.threads
      .reload()
      .then(function () {
        aui.threads.switchToThread(sessionID)
      })
      .catch(function (cause: unknown) {
        toast.error(cause instanceof Error ? cause.message : '打开子会话失败')
      })
      .finally(function () {
        setOpening(false)
      })
  }

  if (!record && !prompt) {
    return (
      <RawDetails
        part={props.part}
        outputText=""
      />
    )
  }

  return (
    <div className="border-border/60 bg-card flex min-w-0 flex-col gap-1.5 rounded-md border px-2 py-1.5">
      <div className="flex min-w-0 items-center gap-2">
        <span className="text-foreground/85 min-w-0 flex-1 truncate text-xs font-medium">
          {title || '子任务'}
        </span>
        {status ? (
          <span
            className={cn(
              'flex shrink-0 items-center gap-1 rounded-full px-1.5 py-0.5 text-xs',
              STATUS_PILL_CLASS[status.tone]
            )}>
            {status.active ? <span className="size-1.5 animate-pulse rounded-full bg-current" /> : null}
            {status.label}
          </span>
        ) : null}
        {sessionID ? (
          <button
            type="button"
            disabled={opening}
            className="text-primary shrink-0 text-xs underline-offset-2 hover:underline disabled:opacity-50"
            onClick={openSession}>
            {opening ? '打开中…' : '打开会话'}
          </button>
        ) : null}
      </div>
      {meta.length > 0 ? (
        <span className="text-muted-foreground/70 truncate font-mono text-xs">{meta.join(' · ')}</span>
      ) : null}
      {prompt ? (
        <p
          title={prompt}
          className="text-muted-foreground line-clamp-3 text-xs leading-relaxed">
          {prompt}
        </p>
      ) : null}
      {timedOut ? (
        <p className="text-warning text-xs leading-relaxed">等待超时，子任务仍在后台执行。</p>
      ) : null}
      {summary ? (
        <p className="text-foreground/75 line-clamp-6 whitespace-pre-wrap text-xs leading-relaxed">
          {summary}
        </p>
      ) : null}
      {error ? <p className="text-destructive text-xs leading-relaxed">{error}</p> : null}
    </div>
  )
}

function ActivityDetails(props: { part: ToolCallMessagePartProps; meta: ToolActivityMeta }) {
  const outputText = useMemo(
    function () {
      return parseToolOutputText(props.part.result)
    },
    [props.part.result]
  )

  if (props.meta.kind === 'edit') {
    const diff = parseWriteCodeDiff(props.part.args)
    if (diff) {
      return (
        <div className="overflow-hidden rounded-md">
          <CodeDiff
            filename={diff.filename}
            additions={diff.additions}
            deletions={diff.deletions}
            lines={diff.lines}
            cycle={0}
          />
        </div>
      )
    }
  }

  if (props.meta.kind === 'run') {
    const shell = toShellCommand(props.part.args)
    const running = mapToolCallState(props.part) === 'input-available'
    const embedded = isEmbeddedTerminalTool(props.part.toolName)
    return (
      <div className="flex min-w-0 flex-col gap-1.5">
        {shell ? (
          <div className="text-muted-foreground flex min-w-0 items-center gap-1.5 font-mono text-xs">
            <span className="text-muted-foreground/60 shrink-0">$</span>
            <span className="text-foreground/80 min-w-0 truncate">{shell.command}</span>
            {shell.workdir ? (
              <span
                title={shell.workdir}
                className="min-w-0 shrink-0 truncate opacity-70">
                {shell.workdir}
              </span>
            ) : null}
            {embedded ? (
              <button
                type="button"
                className="text-primary ms-auto shrink-0 text-xs underline-offset-2 hover:underline"
                onClick={function () {
                  openAsideTerminal({
                    command: shell.command,
                    workdir: shell.workdir ?? undefined
                  })
                }}>
                在终端打开
              </button>
            ) : null}
          </div>
        ) : null}
        {embedded ? (
          <p className="text-muted-foreground flex items-center gap-1.5 text-xs leading-relaxed">
            输出在右栏终端里，这里不重复一份。
          </p>
        ) : (
          <Terminal
            output={outputText}
            isStreaming={running}
            cwd={shell?.workdir ?? undefined}
            showPrompt={false}
            showHeader={false}>
            <TerminalContent />
          </Terminal>
        )}
      </div>
    )
  }

  if (props.meta.kind === 'browser') {
    return (
      <BrowserDetails
        part={props.part}
        outputText={outputText}
      />
    )
  }

  if (props.meta.kind === 'web') {
    const sources = parseWebSources(
      props.part.toolName,
      props.part.args,
      props.part.result,
      outputText
    )
    if (sources.length === 0 && !outputText.trim()) return null
    return (
      <div className="flex min-w-0 flex-col gap-2">
        {sources.length > 0 ? (
          <ul className="flex min-w-0 flex-col gap-1">
            {sources.map(function (source) {
              return (
                <li
                  key={source.href}
                  className="flex min-w-0 items-baseline gap-2">
                  <a
                    href={source.href}
                    target="_blank"
                    rel="noreferrer"
                    className="text-foreground/85 hover:text-primary min-w-0 truncate text-xs underline-offset-2 hover:underline">
                    {source.title}
                  </a>
                  <span className="text-muted-foreground ms-auto shrink-0 font-mono text-xs">
                    {source.domain}
                  </span>
                </li>
              )
            })}
          </ul>
        ) : null}
        <TextPanel
          label="原始结果"
          text={outputText}
        />
      </div>
    )
  }

  if (props.meta.kind === 'retrieval') {
    const hits = parseRetrievalHits(props.part.result)
    if (hits.length > 0) {
      return (
        <ul className="flex min-w-0 flex-col gap-1.5">
          {hits.map(function (hit) {
            return (
              <li
                key={hit.id}
                className="border-border/60 bg-card flex min-w-0 flex-col gap-0.5 rounded-md border px-2 py-1.5">
                <div className="flex min-w-0 items-baseline gap-2">
                  <span className="text-foreground/85 min-w-0 flex-1 truncate text-xs font-medium">
                    {hit.source}
                  </span>
                  <span className="text-muted-foreground shrink-0 font-mono text-xs tabular-nums">
                    {hit.fuzzy ? '模糊' : hit.score.toFixed(2)}
                  </span>
                </div>
                {hit.locator ? (
                  <span className="text-muted-foreground truncate font-mono text-xs">
                    {hit.locator}
                  </span>
                ) : null}
                <p className="text-muted-foreground line-clamp-3 text-xs leading-relaxed">
                  {hit.text}
                </p>
              </li>
            )
          })}
        </ul>
      )
    }
  }

  if (props.meta.kind === 'search') {
    const record = toRecord(props.part.result)
    const hits = Array.isArray(record?.hits) ? record.hits : []
    if (hits.length > 0) {
      return (
        <ul className="flex min-w-0 flex-col gap-1">
          {hits.slice(0, 12).map(function (hit, index) {
            const row = toRecord(hit)
            const path = typeof row?.path === 'string' ? row.path : ''
            const line = typeof row?.line === 'number' ? row.line : null
            const text = typeof row?.text === 'string' ? row.text : ''
            return (
              <li
                key={`${path}:${line ?? index}`}
                className="flex min-w-0 flex-col gap-0.5">
                <span className="text-muted-foreground truncate font-mono text-xs">
                  {path}
                  {line === null ? '' : `:${line}`}
                </span>
                {text ? (
                  <span className="text-foreground/75 truncate font-mono text-xs">{text}</span>
                ) : null}
              </li>
            )
          })}
        </ul>
      )
    }
  }

  if (props.meta.kind === 'subagent') {
    return <SubagentDetails part={props.part} />
  }

  if (props.meta.kind === 'read') {
    // 文件正文优先取结构里的 content / text；取不到再看原文（可能是 JSON）
    const body = readString(toResultRecord(props.part.result), ['content', 'text', 'body'])
    const content = body || outputText
    if (content.trim()) {
      return (
        <TextPanel
          label="内容"
          text={content}
        />
      )
    }
  }

  if (props.meta.kind === 'calendar') {
    const events = parseCalendarEvents(props.part.result)
    if (events.length > 0) {
      return (
        <ul className="flex min-w-0 flex-col gap-1">
          {events.slice(0, 12).map(function (event) {
            return (
              <li
                key={event.id}
                className="flex min-w-0 items-baseline gap-2">
                <span className="text-muted-foreground shrink-0 font-mono text-xs tabular-nums">
                  {event.entireDay
                    ? new Date(event.startAt).toLocaleDateString('zh-CN')
                    : new Date(event.startAt).toLocaleString('zh-CN', {
                        month: '2-digit',
                        day: '2-digit',
                        hour: '2-digit',
                        minute: '2-digit'
                      })}
                </span>
                <span className="text-foreground/80 min-w-0 flex-1 truncate text-xs">
                  {event.title}
                </span>
                {event.notes ? (
                  <span className="text-muted-foreground max-w-[40%] truncate text-xs">
                    {event.notes}
                  </span>
                ) : null}
              </li>
            )
          })}
        </ul>
      )
    }
  }

  return (
    <RawDetails
      part={props.part}
      outputText={outputText}
    />
  )
}

/** 运行中那一行的实时尾巴：取最后一行非空输出，压成单行（不抢焦点、不改变行高口径） */
const LIVE_HINT_MAX = 160

function toLiveHint(text: string): string {
  const lines = text.split('\n')
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index].replace(/\s+/g, ' ').trim()
    if (line) return line.length > LIVE_HINT_MAX ? `${line.slice(0, LIVE_HINT_MAX)}…` : line
  }
  return ''
}

function ActivityStepInner(props: ToolCallMessagePartProps) {
  const meta = useMemo(
    function () {
      return toToolActivity({
        toolName: props.toolName,
        args: props.args,
        result: props.result,
        isError: props.isError
      })
    },
    [props.toolName, props.args, props.result, props.isError]
  )
  const status = toRowStatus(props)
  const elapsedMs = useToolCallElapsed()
  const duration =
    status === 'running' || elapsedMs === undefined ? undefined : formatToolElapsed(elapsedMs)

  /**
   * 失败行要自己弹开：`defaultOpen` 只在首帧生效，而工具常常是「先跑、后失败」——
   * 光靠初值，用户只能看见一个红叉，错误正文还埋在折叠里。
   *
   * 只自动开一次：用户之后手动关掉就保持关（轮询/重渲染不再抢回来）。
   */
  const failed = status === 'failed'
  const [open, updateOpen] = useState(failed)
  const autoOpened = useRef(failed)
  useEffect(
    function () {
      if (!failed || autoOpened.current) return
      autoOpened.current = true
      updateOpen(true)
    },
    [failed]
  )

  /**
   * 跑命令时的「现在到哪了」：ACP 的 `in_progress` 产出已进 part（`isPreliminary`），
   * 收起状态只看得到一行，所以把最后一行拽到行下 —— 对齐 Copilot 的实时进度行。
   * 展开时不再重复（详情里已经有完整输出）。
   */
  const liveHint = useMemo(
    function () {
      if (!open && meta.kind === 'run' && props.isPreliminary === true) {
        return toLiveHint(parseToolOutputText(props.result))
      }
      return ''
    },
    [open, meta.kind, props.isPreliminary, props.result]
  )

  return (
    <div
      data-slot="agent-activity-step"
      data-kind={meta.kind}
      className="flex min-w-0 flex-col gap-1">
      <ActivityRow
        icon={meta.icon}
        verb={meta.verb}
        target={meta.target}
        stats={meta.stats}
        duration={duration}
        status={status}
        open={open}
        onOpenChange={updateOpen}>
        <ActivityDetails
          part={props}
          meta={meta}
        />
      </ActivityRow>
      {liveHint ? (
        <p
          data-slot="agent-activity-live"
          title={liveHint}
          className="text-muted-foreground/70 ps-6 truncate font-mono text-xs">
          {liveHint}
        </p>
      ) : null}
      <ApprovalBar
        approval={props.approval}
        args={props.args as unknown}
        result={props.result}
        toolCallId={props.toolCallId}
        toolName={props.toolName}
      />
    </div>
  )
}

function isSameStatus(
  previous: ToolCallMessagePartProps['status'],
  next: ToolCallMessagePartProps['status']
): boolean {
  if (previous === next) return true
  if (!previous || !next) return false
  const before = 'reason' in previous ? previous.reason : undefined
  const after = 'reason' in next ? next.reason : undefined
  return previous.type === next.type && before === after
}

function isSameApproval(
  previous: ToolCallMessagePartProps['approval'],
  next: ToolCallMessagePartProps['approval']
): boolean {
  if (previous === next) return true
  if (!previous || !next) return false
  return (
    previous.id === next.id &&
    previous.approved === next.approved &&
    previous.optionId === next.optionId &&
    previous.resolution === next.resolution &&
    previous.prompt === next.prompt &&
    (previous.options?.length ?? 0) === (next.options?.length ?? 0)
  )
}

/** 完成的行在后续 token 流里保持引用稳定，避免整条消息跟着重绘 */
const ActivityStep = memo(ActivityStepInner, function (previous, next) {
  return (
    previous.toolCallId === next.toolCallId &&
    previous.toolName === next.toolName &&
    previous.args === next.args &&
    previous.result === next.result &&
    previous.isError === next.isError &&
    isSameStatus(previous.status, next.status) &&
    isSameApproval(previous.approval, next.approval)
  )
})

export { ActivityStep }
