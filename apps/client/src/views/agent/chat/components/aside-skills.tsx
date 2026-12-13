/**
 * 右栏「技能」：按**工作区所有文件夹**识别 SKILL.md（不是只看当前那个文件夹）。
 *
 * 技能是跟着工作区走的：`folderPaths` 里每个文件夹都会被扫一遍，所以在 `api/` 里干活
 * 也能看到 `docs/` 里的技能。引用时路径必须按会话 cwd（主文件夹）折算 ——
 * 非主文件夹里的技能给相对路径，agent 在主文件夹里根本解析不到（`toAgentPath`）。
 */
import type { useAui } from '@assistant-ui/react'
import { Icon } from '@iconify/react/offline'
import { Button } from '@cogito/design/components/button'
import { Input } from '@cogito/design/components/input'
import { clsx } from 'clsx'
import { useEffect, useState } from 'react'
import { toast } from 'sonner'

import { attachWorkspaceFile } from '@/features/agent/attachment.ts'
import { useActiveWorkspace } from '@/features/agent/workspace/active.ts'
import { findOwningRoot, toAgentPath } from '@/features/agent/workspace/paths.ts'
import { WorkspaceSkills, type WorkspaceSkill } from '@/apis/workspace-skills'
import { findBaseName } from '@/features/agent/present/workspace-relative-path'

import { AsideEmpty, AsideHead } from './aside-section'

type ComposerAui = ReturnType<typeof useAui>

interface AsideSkillsProps {
  aui: ComposerAui
  className?: string
}

const AsideSkills = function AsideSkills(props: AsideSkillsProps) {
  const { folderPaths, primaryRootPath } = useActiveWorkspace()
  const [skills, updateSkills] = useState<WorkspaceSkill[]>([])
  const [query, updateQuery] = useState('')
  const [isLoading, updateLoading] = useState(false)
  /** 手动重扫（新加了 SKILL.md 又不想切页签时用） */
  const [reloadKey, updateReloadKey] = useState(0)
  // 数组引用每次渲染都可能变：用拼接串做依赖，避免无谓重扫
  const folderKey = folderPaths.join('\n')

  useEffect(
    function () {
      let cancelled = false
      async function load() {
        try {
          updateLoading(true)
          // 多文件夹口径：整个工作区一起扫，不是只扫当前文件夹
          const rows = await WorkspaceSkills.GET_WORKSPACE_SKILLS(folderKey ? folderKey.split('\n') : [])
          if (!cancelled) updateSkills(rows)
        } catch (cause) {
          console.warn('[aside-skills] 读取技能失败', cause)
          if (!cancelled) updateSkills([])
        } finally {
          if (!cancelled) updateLoading(false)
        }
      }
      void load()
      return function () {
        cancelled = true
      }
    },
    [folderKey, reloadKey]
  )

  const needle = query.trim().toLowerCase()
  const visible = needle
    ? skills.filter(function (skill) {
        return (
          skill.name.toLowerCase().includes(needle) ||
          skill.description.toLowerCase().includes(needle)
        )
      })
    : skills

  function pick(skill: WorkspaceSkill) {
    const reference = toAgentPath(skill.path, primaryRootPath)
    void attachWorkspaceFile(props.aui, reference)
      .then(function () {
        toast.success(`已引用技能「${skill.name}」`)
      })
      .catch(function (cause: unknown) {
        toast.error(cause instanceof Error ? cause.message : '引用失败')
      })
  }

  return (
    <div className={clsx('flex min-h-0 flex-1 flex-col', props.className)}>
      <AsideHead
        title="技能"
        meta={
          skills.length === 0
            ? undefined
            : needle
              ? `${visible.length}/${skills.length}`
              : skills.length
        }>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="text-muted-foreground hover:text-foreground"
          aria-label="重新扫描技能"
          title="重新扫描工作区里的 SKILL.md"
          disabled={isLoading}
          onClick={function () {
            updateReloadKey(reloadKey + 1)
          }}>
          <Icon
            icon={isLoading ? 'lucide:loader-circle' : 'lucide:refresh-cw'}
            className={clsx('size-4', isLoading && 'animate-spin')}
          />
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
          placeholder="搜索技能名称或说明"
          aria-label="搜索技能"
          className="ps-9"
          onChange={function (event) {
            updateQuery(event.target.value)
          }}
        />
      </div>

      {skills.length === 0 ? (
        isLoading ? (
          <p className="text-muted-foreground flex items-center gap-1.5 px-3 py-4 text-xs">
            <Icon
              icon="lucide:loader-circle"
              className="size-3.5 animate-spin"
            />
            正在扫描工作区…
          </p>
        ) : (
          <AsideEmpty
            icon="lucide:wrench"
            title="还没有技能"
            description={
              folderPaths.length === 0
                ? '先在左栏添加一个工作区文件夹。'
                : '在工作区任意文件夹里放一个 SKILL.md（带 name / description frontmatter），这里就能看到它。'
            }
          />
        )
      ) : (
        <ul className="flex min-h-0 flex-1 flex-col gap-1.5 overflow-y-auto overscroll-y-contain px-2.5 pb-3">
          {visible.map(function (skill) {
            const owner = findOwningRoot(skill.path, folderPaths)
            return (
              <li key={skill.id}>
                <button
                  type="button"
                  title={`引用到对话 · ${skill.path}`}
                  className="group border-border/60 bg-card hover:border-primary/30 hover:bg-muted/30 flex w-full items-start gap-2.5 rounded-xl border px-3 py-2 text-start shadow-xs transition-[background-color,border-color]"
                  onClick={function () {
                    pick(skill)
                  }}>
                  <span className="bg-muted text-muted-foreground group-hover:bg-primary/10 group-hover:text-primary mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg transition-colors">
                    <Icon
                      icon="lucide:wrench"
                      aria-hidden
                      className="size-3.5"
                    />
                  </span>
                  <span className="flex min-w-0 flex-1 flex-col gap-1">
                    <span className="flex min-w-0 items-center gap-2">
                      <span className="text-foreground min-w-0 flex-1 truncate text-sm font-medium">
                        {skill.name}
                      </span>
                      {/* 多文件夹时标出技能属于哪个文件夹：同名技能一眼能分清 */}
                      {folderPaths.length > 1 && owner ? (
                        <span className="bg-foreground/[0.06] text-muted-foreground shrink-0 rounded px-1.5 py-0.5 text-xs leading-none">
                          {findBaseName(owner)}
                        </span>
                      ) : null}
                    </span>
                    <span className="text-muted-foreground line-clamp-2 text-xs leading-relaxed wrap-break-word">
                      {skill.description || skill.relative}
                    </span>
                  </span>
                  <Icon
                    icon="lucide:paperclip"
                    aria-hidden
                    className="text-muted-foreground/0 group-hover:text-muted-foreground mt-1 size-4 shrink-0 transition-colors"
                  />
                </button>
              </li>
            )
          })}

          {visible.length === 0 ? (
            <li className="text-muted-foreground px-2 py-8 text-center text-xs">
              没有匹配的技能
            </li>
          ) : null}
        </ul>
      )}

      {skills.length > 0 ? (
        <div className="border-border/60 text-muted-foreground flex shrink-0 items-center gap-1.5 border-t px-3 py-2 text-xs">
          <span className="truncate">
            扫描 {folderPaths.length} 个文件夹 · {skills.length} 个技能
          </span>
          <span className="ms-auto shrink-0">点一下引用</span>
        </div>
      ) : null}
    </div>
  )
}

export { AsideSkills }
