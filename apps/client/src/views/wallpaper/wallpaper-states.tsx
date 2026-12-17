import { Button } from '@cogito/design/components/button'
import { Icon } from '@iconify/react/offline'

interface WallpaperStateProps {
  icon: string
  title: string
  description: string
  actionLabel?: string
  onAction?: () => void
}

function WallpaperState(props: WallpaperStateProps) {
  return (
    <div className="flex min-h-[20rem] flex-col items-center justify-center gap-3 rounded-2xl border border-dashed border-border/70 bg-muted/20 px-6 py-12 text-center">
      <div className="flex size-12 items-center justify-center rounded-2xl bg-muted text-muted-foreground">
        <Icon
          icon={props.icon}
          className="size-5"
        />
      </div>
      <div className="flex max-w-sm flex-col gap-1">
        <p className="text-sm font-medium text-foreground">{props.title}</p>
        <p className="text-xs leading-relaxed text-muted-foreground">{props.description}</p>
      </div>
      {props.actionLabel && props.onAction ? (
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="mt-1"
          onClick={props.onAction}>
          {props.actionLabel}
        </Button>
      ) : null}
    </div>
  )
}

export { WallpaperState }
export type { WallpaperStateProps }
