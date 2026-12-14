/**
 * 思考强度选择器（对齐 assistant-ui `reasoning-effort` 的 anatomy，用本仓库 token 重写）。
 *
 * 结构：
 * ```
 * <div data-slot="reasoning-effort">
 *   <div>「思考强度」+ 档位说明 + 已用 / 预算</div>
 *   <div data-slot="reasoning-effort-track">{每档一个按钮，aria-pressed}</div>
 *   <p data-slot="reasoning-effort-note">实际下发的档位</p>
 * </div>
 * ```
 *
 * 与官方实现的差异：
 * - token 换成本仓库的字号与表面 token（仓库禁止任意 px 字号）；
 * - 文案中文化，并允许 `label` 覆盖；
 * - 轨道不再用 `FIELD_SHELL`：那片壳的底色就是 `bg-background`，和选中胶囊撞色，
 *   选中项在浅色主题里等于没选中。这里只用「浅一档的底」（不描边：描边会把整块读成一个输入框），
 *   选中胶囊才是轨道上唯一亮起来的那一格（见 `TRACK_CLASS` / `PILL_ON`）；
 * - **不再画进度条**：整条横贯卡片时会被读成分割线、缩成小段又像数字下划线，
 *   而「已用 / 参考预算」本来就是参考量级，一对数字足够；
 * - 档位胶囊 `whitespace-nowrap`：两字档位在 280 宽的面板里会被挤成竖排。
 */
import { cn } from 'cn'

/** 轨道：只靠「比卡片浅一档的底」给选中胶囊留对比，不描边 —— 一描边整块就像个输入框 */
const TRACK_CLASS = 'bg-foreground/[0.04] dark:bg-foreground/[0.06] flex gap-0.5 rounded-full p-0.5'
/** 选中胶囊：卡片同色（浅色下是白）抬起一格 + 轻阴影；深色下再亮半档 */
const PILL_ON = 'bg-background text-foreground shadow-xs dark:bg-foreground/15'
/** 未选中：只有文字色，悬停才靠近前景色 */
const PILL_OFF = 'text-muted-foreground hover:text-foreground/70'

interface EffortLevel {
  key: string
  label: string
  /** 一句话说清这一档的取舍，给标题下方那行小字（可选） */
  hint?: string
  /** 该档的 token 预算；没有精确预算时给个相对量级即可 */
  budget: number
}

interface ReasoningEffortProps extends Omit<React.ComponentProps<'div'>, 'onSelect'> {
  levels: readonly EffortLevel[]
  selectedKey: string
  /** 本次运行已消耗的推理 token */
  spent: number
  onSelect?: (key: string) => void
  label?: string
  /**
   * 一行补充说明（可选）：例如「本模型实际下发 high」。
   * 放在胶囊下面，因为它解释的是「你选的这一档到模型那儿变成了什么」。
   */
  note?: string
}

function formatCount(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0'
  return Math.round(value).toLocaleString('en-US')
}

function ReasoningEffort(props: ReasoningEffortProps) {
  const {
    levels,
    selectedKey,
    spent,
    onSelect,
    label = '思考强度',
    note,
    className,
    ...rest
  } = props
  const selected = levels.find(function (level) {
    return level.key === selectedKey
  })
  const budget = selected?.budget ?? 0

  return (
    <div
      data-slot="reasoning-effort"
      className={cn('flex w-full flex-col gap-2', className)}
      {...rest}>
      <div className="flex items-start justify-between gap-2">
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="text-muted-foreground text-xs font-medium">{label}</span>
          {selected?.hint ? (
            <span className="text-foreground/80 line-clamp-2 text-xs leading-snug">
              {selected.hint}
            </span>
          ) : null}
        </span>
        {/* 右侧只留数字：预算只是参考量级，再画一条表反而抢「窗口占用」的注意力 */}
        <span
          className="text-muted-foreground shrink-0 font-mono text-xs tabular-nums whitespace-nowrap"
          title="本轮思考已用 / 该档单轮参考预算（参考量级，不是硬上限）">
          {formatCount(spent)} / {formatCount(budget)}
        </span>
      </div>

      <div
        data-slot="reasoning-effort-track"
        className={TRACK_CLASS}>
        {levels.map(function (level) {
          const active = level.key === selectedKey
          const pill = cn(
            // 两字档位在 280 宽的面板里最容易被挤成竖排：不换行 + 收窄内边距
            'flex-1 rounded-full px-1 py-1 text-center text-xs font-medium whitespace-nowrap transition-[background-color,color,box-shadow] duration-150 motion-reduce:transition-none',
            active ? PILL_ON : PILL_OFF,
            onSelect && !active && 'hover:text-foreground',
            !onSelect && 'cursor-default'
          )
          if (!onSelect) {
            return (
              <span
                key={level.key}
                data-slot="reasoning-effort-level"
                data-active={active ? 'true' : 'false'}
                aria-current={active ? 'true' : undefined}
                title={level.hint}
                className={pill}>
                {level.label}
              </span>
            )
          }
          return (
            <button
              key={level.key}
              type="button"
              data-slot="reasoning-effort-level"
              data-active={active ? 'true' : 'false'}
              aria-pressed={active}
              title={level.hint}
              onClick={function () {
                onSelect(level.key)
              }}
              className={cn(
                pill,
                'outline-hidden focus-visible:ring-foreground/20 focus-visible:ring-1 active:scale-[0.98]'
              )}>
              {level.label}
            </button>
          )
        })}
      </div>
      {note ? (
        <p
          data-slot="reasoning-effort-note"
          className="text-muted-foreground text-xs leading-snug">
          {note}
        </p>
      ) : null}
    </div>
  )
}

export { ReasoningEffort, PILL_OFF, PILL_ON, TRACK_CLASS }
export type { EffortLevel, ReasoningEffortProps }
