/**
 * 右栏「提示词」：提示词库的列表 + 编辑。
 *
 * 以前是弹窗：对话框把正文挤在一小块里，一边写一边还要盖住输入框；
 * 而提示词本来就是「写消息时想起来」的东西，右栏常开、足够宽，
 * 列表与正文能同时看，编辑完直接接着用。
 *
 * 只做库的增删改：插入仍然走输入框里的 `::`（别处再开一个「用这条」会让同一件事有两个入口）。
 */
import { parsePromptVariables } from '@cogito/design/assistant/prompt-vars'
import { Button } from '@cogito/design/components/button'
import { Input } from '@cogito/design/components/input'
import { Textarea } from '@cogito/design/components/textarea'
import { Icon } from '@iconify/react/offline'
import { clsx } from 'clsx'
import { useState } from 'react'

import {
  createPrompt,
  deletePrompt,
  findPrompt,
  updatePrompt,
  usePrompts,
  type SavedPrompt
} from '@/features/prompts'

import { AsideEmpty, AsideHead } from './aside-section'

interface Draft {
  title: string
  body: string
}

const EMPTY_DRAFT: Draft = { title: '', body: '' }

/** 列表第二行：正文压成一行，空行不占位 */
function toExcerpt(body: string): string {
  return body.replace(/\s+/g, ' ').trim()
}

const AsidePrompts = function AsidePrompts() {
  const prompts = usePrompts()
  const [query, updateQuery] = useState('')
  /** `id === null` 表示新建：还没落盘，正文空着也是合法的中间态 */
  const [editing, updateEditing] = useState<{ id: string | null } | null>(null)
  const [draft, updateDraft] = useState<Draft>(EMPTY_DRAFT)
  const [pendingDeleteID, updatePendingDelete] = useState<string | null>(null)
  const [isSaving, updateSaving] = useState(false)

  function openPrompt(prompt: SavedPrompt) {
    updateEditing({ id: prompt.id })
    updateDraft({ title: prompt.title, body: prompt.body })
    updatePendingDelete(null)
  }

  function openCreate() {
    // 搜索词留着会把刚建的那条挡在列表外，进新建就等于回全表
    updateQuery('')
    updateEditing({ id: null })
    updateDraft(EMPTY_DRAFT)
    updatePendingDelete(null)
  }

  function backToList() {
    updateEditing(null)
    updateDraft(EMPTY_DRAFT)
    updatePendingDelete(null)
  }

  async function save() {
    if (!draft.body.trim() || isSaving) return
    updateSaving(true)
    try {
      if (editing?.id === null) {
        const created = await createPrompt(draft)
        if (created) {
          updateEditing({ id: created.id })
          updateDraft({ title: created.title, body: created.body })
        }
        return
      }
      if (editing?.id) {
        const updated = await updatePrompt(editing.id, draft)
        if (updated) updateDraft({ title: updated.title, body: updated.body })
      }
    } finally {
      updateSaving(false)
    }
  }

  async function remove(id: string) {
    if (pendingDeleteID !== id) {
      updatePendingDelete(id)
      return
    }
    await deletePrompt(id)
    backToList()
  }

  function renderList() {
    const needle = query.trim().toLowerCase()
    const visible = needle
      ? prompts.filter(function (prompt) {
          return (
            prompt.title.toLowerCase().includes(needle) ||
            prompt.body.toLowerCase().includes(needle)
          )
        })
      : prompts

    const total = prompts.length
    const meta = total === 0 ? undefined : needle ? `${visible.length}/${total} 条` : `${total} 条`

    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <AsideHead
          title="提示词"
          meta={meta}>
          <Button
            type="button"
            className="gap-1.5 px-3"
            onClick={openCreate}>
            <Icon
              icon="lucide:plus"
              aria-hidden
            />
            新建
          </Button>
        </AsideHead>

        <div className="relative shrink-0 p-2.5">
          <Icon
            icon="lucide:search"
            aria-hidden
            className="text-muted-foreground pointer-events-none absolute top-1/2 left-5 size-4 -translate-y-1/2"
          />
          <Input
            value={query}
            placeholder="搜索标题或正文"
            aria-label="搜索提示词"
            className="ps-9"
            onChange={function (event) {
              updateQuery(event.target.value)
            }}
          />
        </div>

        {prompts.length === 0 ? (
          <AsideEmpty
            icon="lucide:bookmark"
            title="还没有提示词"
            description="在输入框打 :: 就能挑一条插入；这里管模板本身，{name} 留成文本，插进去再填。">
            <Button
              type="button"
              className="gap-1.5 px-3"
              onClick={openCreate}>
              <Icon
                icon="lucide:plus"
                aria-hidden
              />
              新建提示词
            </Button>
          </AsideEmpty>
        ) : (
          <div className="flex min-h-0 flex-1 flex-col gap-1.5 overflow-y-auto overscroll-y-contain px-2.5 pb-3">
            {visible.map(function (prompt) {
              const count = parsePromptVariables(prompt.body).length
              return (
                <button
                  key={prompt.id}
                  type="button"
                  className="group border-border/60 bg-card hover:border-primary/30 hover:bg-muted/30 flex w-full items-start gap-2.5 rounded-xl border px-3 py-2.5 text-start shadow-xs transition-[background-color,border-color]"
                  title={prompt.title}
                  onClick={function () {
                    openPrompt(prompt)
                  }}>
                  <span className="bg-muted text-muted-foreground mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg">
                    <Icon
                      icon="lucide:bookmark"
                      aria-hidden
                      className="size-3.5"
                    />
                  </span>
                  <span className="flex min-w-0 flex-1 flex-col gap-1">
                    <span className="flex min-w-0 items-center gap-2">
                      <span className="text-foreground min-w-0 flex-1 truncate text-sm font-medium">
                        {prompt.title}
                      </span>
                      {count > 0 ? (
                        <span className="bg-foreground/[0.06] text-muted-foreground shrink-0 rounded px-1.5 py-0.5 font-mono text-xs leading-none">
                          {count} 变量
                        </span>
                      ) : null}
                    </span>
                    <span className="text-muted-foreground w-full truncate text-xs leading-relaxed">
                      {toExcerpt(prompt.body)}
                    </span>
                  </span>
                  <Icon
                    icon="lucide:chevron-right"
                    aria-hidden
                    className="text-muted-foreground/50 group-hover:text-muted-foreground mt-1 size-4 shrink-0 transition-colors"
                  />
                </button>
              )
            })}

            {visible.length === 0 ? (
              <p className="text-muted-foreground px-2 py-8 text-center text-xs">
                没有匹配的提示词
              </p>
            ) : null}
          </div>
        )}
      </div>
    )
  }

  function renderEditor() {
    const isNew = editing?.id === null
    const original = editing?.id ? findPrompt(editing.id) : null
    const isDirty =
      isNew || !original || original.title !== draft.title || original.body !== draft.body
    const variables = parsePromptVariables(draft.body)
    const canSave = draft.body.trim().length > 0 && !isSaving
    /** 新建时正文一开写就算未保存；已有的按与原值比较 */
    const isUnsaved = isNew ? draft.body.trim().length > 0 : isDirty

    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <div className="border-border/60 flex h-11 shrink-0 items-center gap-2 border-b pe-3 ps-2">
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="text-muted-foreground hover:text-foreground shrink-0"
            aria-label="返回提示词列表"
            title="返回列表"
            onClick={backToList}>
            <Icon
              icon="lucide:chevron-left"
              className="size-4"
            />
          </Button>
          <h2 className="text-foreground min-w-0 flex-1 truncate text-sm font-semibold">
            {isNew ? '新建提示词' : '编辑提示词'}
          </h2>
          {isUnsaved ? (
            <span className="bg-foreground/[0.06] text-muted-foreground shrink-0 rounded-full px-2 py-0.5 text-xs">
              未保存
            </span>
          ) : null}
        </div>

        <div className="flex min-h-0 flex-1 flex-col gap-2.5 p-3">
          <Input
            value={draft.title}
            placeholder="标题（留空取正文第一行）"
            aria-label="提示词标题"
            onChange={function (event) {
              updateDraft(function (previous) {
                return { ...previous, title: event.target.value }
              })
            }}
          />
          <Textarea
            value={draft.body}
            placeholder="模板正文；变量写成 {branch} 这种形式"
            aria-label="提示词正文"
            title="Ctrl/Cmd + Enter 保存"
            className="field-sizing-fixed min-h-0 flex-1 resize-none font-mono text-sm leading-relaxed"
            onChange={function (event) {
              updateDraft(function (previous) {
                return { ...previous, body: event.target.value }
              })
            }}
            onKeyDown={function (event) {
              if (event.key !== 'Enter' || !(event.metaKey || event.ctrlKey)) return
              event.preventDefault()
              void save()
            }}
          />
          <div className="flex shrink-0 flex-wrap items-center gap-1.5 text-xs">
            {variables.length === 0 ? (
              <span className="text-muted-foreground">没有变量</span>
            ) : (
              <>
                <span className="text-muted-foreground">{variables.length} 个变量</span>
                {variables.map(function (name) {
                  return (
                    <span
                      key={name}
                      className="bg-foreground/[0.06] text-foreground/80 rounded px-1.5 py-0.5 font-mono">
                      {'{' + name + '}'}
                    </span>
                  )
                })}
              </>
            )}
          </div>
        </div>

        <div
          className={clsx(
            'border-border/60 flex shrink-0 items-center gap-2 border-t px-3 py-2.5',
            editing?.id ? 'justify-between' : 'justify-end'
          )}>
          {editing?.id ? (
            <Button
              type="button"
              variant={pendingDeleteID === editing.id ? 'destructive' : 'ghost'}
              className={clsx(
                'gap-1.5 px-2.5',
                pendingDeleteID !== editing.id && 'text-muted-foreground hover:text-destructive'
              )}
              onClick={function () {
                void remove(editing.id as string)
              }}>
              <Icon
                icon="lucide:trash-2"
                aria-hidden
              />
              {pendingDeleteID === editing.id ? '确认删除' : '删除'}
            </Button>
          ) : null}
          <Button
            type="button"
            className="gap-1.5 px-3"
            disabled={!canSave || (!isNew && !isDirty)}
            onClick={function () {
              void save()
            }}>
            <Icon
              icon="lucide:check"
              aria-hidden
            />
            保存
          </Button>
        </div>
      </div>
    )
  }

  return editing ? renderEditor() : renderList()
}

export { AsidePrompts }
