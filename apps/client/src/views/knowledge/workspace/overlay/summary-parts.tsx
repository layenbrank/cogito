import { Icon } from '@iconify/react/offline'
import { Button } from '@cogito/design/components/button'

import { t } from '@/views/knowledge/locale.ts'

interface SummaryWorkspaceProps {
  workspaceLabel: string
  rootDir: string | null
  isBootstrapping: boolean
  isSaving: boolean
  activePath: string | null
  pathLabel: string
  onCopyPath: () => void
}

function SummaryWorkspaceRow(props: SummaryWorkspaceProps) {
  return (
    <div className="flex min-w-0 items-center">
      <span
        className="flex max-w-36 items-center gap-1 truncate px-2 py-0.5"
        title={props.rootDir ?? undefined}>
        <Icon
          icon="lucide:folder"
          className="size-3 shrink-0 opacity-60"
        />
        <span className="truncate">{props.workspaceLabel}</span>
      </span>
      {props.isBootstrapping ? (
        <span className="px-2 opacity-70">{t('SESSION_BOOTSTRAP')}</span>
      ) : null}
      <Button
        variant="ghost"
        type="button"
        className="hover:text-foreground h-auto max-w-64 truncate px-2 py-0.5 hover:bg-foreground/5"
        title={props.activePath ?? t('UNTITLED')}
        onClick={props.onCopyPath}>
        {props.isBootstrapping && !props.activePath ? '…' : props.pathLabel}
      </Button>
      {props.isSaving ? <span className="shrink-0 px-1 opacity-70">保存中…</span> : null}
    </div>
  )
}

interface SummaryStatsProps {
  isBootstrapping: boolean
  words: number
  chars: number
}

function SummaryStatsRow(props: SummaryStatsProps) {
  if (props.isBootstrapping) return null
  return (
    <>
      <span className="px-2 py-0.5">
        {props.words} {t('WORDS')}
      </span>
      <span className="px-2 py-0.5">
        {props.chars} {t('CHARS')}
      </span>
    </>
  )
}

export { SummaryStatsRow, SummaryWorkspaceRow }
