import { Icon } from '@iconify/react/offline'
import { Button } from '@cogito/design/components/button'
import { Input } from '@cogito/design/components/input'
import { cn } from 'cn'
import { useState } from 'react'

import { useKnowledgeStore } from '@/stores/knowledge'
import { joinFrontMatter, parseFrontMatter } from '@/views/knowledge/lib/front-matter.ts'
import {
  parseFrontMatterEntries,
  parseTagList,
  setFrontMatterEntry,
  unquoteYamlValue
} from '@/views/knowledge/lib/front-matter-edit.ts'
import { useSurfaceStore } from '@/views/knowledge/surface/store.ts'

function commitFrontMatter(nextFrontMatter: string): void {
  const store = useKnowledgeStore.getState()
  const body = parseFrontMatter(store.markdown).body
  const nextMarkdown = joinFrontMatter(nextFrontMatter || null, body)
  store.toUpdateFrontMatter(nextFrontMatter || null)
  store.toUpdateMarkdown(nextMarkdown)
}

function filterByTag(tag: string): void {
  const state = useKnowledgeStore.getState()
  state.toSetFileQuery(tag)
  useSurfaceStore.getState().toOpen('wiki')
  window.requestAnimationFrame(function () {
    window.dispatchEvent(new Event('knowledge:focus-search'))
  })
}

function PropertyRow(props: {
  entry: { key: string; value: string }
  onCommit: (key: string, value: string) => void
}) {
  const display = unquoteYamlValue(props.entry.value)
  const [draft, setDraft] = useState(display)
  const [isEditing, setIsEditing] = useState(false)
  const tags = props.entry.key === 'tags' ? parseTagList(props.entry.value) : []

  function finish(commit: boolean) {
    setIsEditing(false)
    if (!commit) {
      setDraft(display)
      return
    }
    if (draft.trim() === display.trim()) return
    props.onCommit(props.entry.key, draft.trim())
  }

  return (
    <div className="group flex items-start gap-1.5 px-2 py-1 text-xs">
      <span className="text-muted-foreground w-16 shrink-0 truncate pt-1 text-right">
        {props.entry.key}
      </span>
      <div className="min-w-0 flex-1">
        {tags.length > 0 ? (
          <div className="mb-1 flex flex-wrap gap-1">
            {tags.map(function (tag) {
              return (
                <button
                  key={tag}
                  type="button"
                  className="bg-primary/10 text-primary hover:bg-primary/20 rounded px-1.5 py-0.5 text-xs"
                  onClick={function () {
                    filterByTag(tag)
                  }}>
                  {tag}
                </button>
              )
            })}
          </div>
        ) : null}
        {isEditing ? (
          <Input
            autoFocus
            value={draft}
            className="h-6 px-1.5 text-xs"
            onChange={function (event) {
              setDraft(event.target.value)
            }}
            onBlur={function () {
              finish(true)
            }}
            onKeyDown={function (event) {
              if (event.nativeEvent.isComposing) return
              if (event.key === 'Enter') {
                event.preventDefault()
                finish(true)
              }
              if (event.key === 'Escape') {
                event.preventDefault()
                finish(false)
              }
            }}
          />
        ) : (
          <button
            type="button"
            className={cn(
              'hover:bg-muted/50 block w-full truncate rounded px-1.5 py-1 text-left transition-colors',
              !display && 'text-muted-foreground'
            )}
            title="点击编辑"
            onClick={function () {
              setIsEditing(true)
            }}>
            {display || '—'}
          </button>
        )}
      </div>
    </div>
  )
}

function PropertiesPanel() {
  const frontMatter = useKnowledgeStore(function (state) {
    return state.frontMatter
  })
  const entries = parseFrontMatterEntries(frontMatter)
  const [isAdding, setIsAdding] = useState(false)
  const [newKey, setNewKey] = useState('')
  const [newValue, setNewValue] = useState('')
  const [isOpen, setIsOpen] = useState(true)

  function commitField(key: string, value: string) {
    const next = setFrontMatterEntry(frontMatter, key, value)
    commitFrontMatter(next)
  }

  function addProperty() {
    const key = newKey.trim()
    if (!key) return
    commitField(key, newValue.trim())
    setNewKey('')
    setNewValue('')
    setIsAdding(false)
  }

  if (entries.length === 0 && !isAdding) {
    return (
      <div className="border-border/60 shrink-0 border-b px-2 py-1.5">
        <button
          type="button"
          className="text-muted-foreground hover:text-foreground inline-flex items-center gap-1 rounded px-1 py-0.5 text-xs"
          onClick={function () {
            setIsAdding(true)
          }}>
          <Icon
            icon="lucide:plus"
            className="size-3"
          />
          添加属性
        </button>
      </div>
    )
  }

  return (
    <div className="border-border/60 shrink-0 border-b">
      <button
        type="button"
        className="text-muted-foreground hover:text-foreground flex w-full items-center gap-1 px-2 py-1.5 text-xs font-medium"
        onClick={function () {
          setIsOpen(function (prev) {
            return !prev
          })
        }}>
        <Icon
          icon={isOpen ? 'lucide:chevron-down' : 'lucide:chevron-right'}
          className="size-3"
        />
        属性
        <span className="ml-auto font-normal opacity-70">{entries.length}</span>
      </button>
      {isOpen ? (
        <div className="pb-1">
          {entries.map(function (entry) {
            return (
              <PropertyRow
                key={entry.key}
                entry={entry}
                onCommit={commitField}
              />
            )
          })}
          {isAdding ? (
            <div className="flex items-center gap-1 px-2 py-1">
              <Input
                autoFocus
                value={newKey}
                placeholder="字段名"
                className="h-6 w-20 px-1.5 text-xs"
                onChange={function (event) {
                  setNewKey(event.target.value)
                }}
                onKeyDown={function (event) {
                  if (event.key === 'Escape') setIsAdding(false)
                }}
              />
              <Input
                value={newValue}
                placeholder="值"
                className="h-6 min-w-0 flex-1 px-1.5 text-xs"
                onChange={function (event) {
                  setNewValue(event.target.value)
                }}
                onKeyDown={function (event) {
                  if (event.nativeEvent.isComposing) return
                  if (event.key === 'Enter') {
                    event.preventDefault()
                    addProperty()
                  }
                  if (event.key === 'Escape') setIsAdding(false)
                }}
              />
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="h-6 shrink-0 px-1.5 text-xs"
                onClick={addProperty}>
                确定
              </Button>
            </div>
          ) : (
            <button
              type="button"
              className="text-muted-foreground hover:text-foreground ml-2 inline-flex items-center gap-1 px-1 py-0.5 text-xs"
              onClick={function () {
                setIsAdding(true)
              }}>
              <Icon
                icon="lucide:plus"
                className="size-3"
              />
              添加属性
            </button>
          )}
        </div>
      ) : null}
    </div>
  )
}

export { PropertiesPanel }
