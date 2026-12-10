/**
 * 右栏的三块公共件：分区卡（`AsideSection`）、面板抬头（`AsideHead`）、空态（`AsideEmpty`）。
 *
 * 详情（aside-busy）、上下文（aside-context）、计划（aside-plan）、任务（aside-tasks）、
 * 空间（knowledge-browser）共用这一套语言：标题 14px / 正文 13px / 元信息 12px，12px 圆角 + 细描边。
 * 右栏窄，样式一旦不统一，切换页签就像换了个人做的。
 */
import { Icon } from '@iconify/react/offline'
import { clsx } from 'clsx'
import type { ReactNode } from 'react'

interface AsideSectionProps {
  icon: string
  /** 图标点缀色；缺省跟随 muted */
  iconClass?: string
  title: string
  meta?: ReactNode
  action?: ReactNode
  children: ReactNode
  className?: string
}

function AsideSection(props: AsideSectionProps) {
  return (
    <section
      className={clsx(
        'border-border/60 bg-card flex flex-col gap-2.5 rounded-xl border p-3 shadow-xs',
        props.className
      )}>
      <div className="flex items-center gap-2">
        <Icon
          icon={props.icon}
          className={clsx('size-4 shrink-0', props.iconClass ?? 'text-muted-foreground')}
        />
        <span className="text-foreground min-w-0 truncate text-sm font-semibold">
          {props.title}
        </span>
        {props.meta ? (
          <span className="text-muted-foreground shrink-0 text-xs tabular-nums">{props.meta}</span>
        ) : null}
        <span className="ms-auto flex shrink-0 items-center gap-1">{props.action}</span>
      </div>
      {props.children}
    </section>
  )
}

/** 面板抬头：标题 / 计数 / 右侧动作。所有页签同一高度与左右边距，切页签不跳 */
interface AsideHeadProps {
  title: string
  /** 计数、来源这类元信息：说明文字，不放按钮 */
  meta?: ReactNode
  children?: ReactNode
  className?: string
}

function AsideHead(props: AsideHeadProps) {
  return (
    <div
      className={clsx(
        'border-border/60 flex h-11 shrink-0 items-center gap-2 border-b px-3',
        props.className
      )}>
      <h2 className="text-foreground min-w-0 truncate text-sm font-semibold">{props.title}</h2>
      {props.meta ? (
        <span className="text-muted-foreground shrink-0 text-xs tabular-nums">{props.meta}</span>
      ) : null}
      <span className="ms-auto flex shrink-0 items-center gap-1.5">{props.children}</span>
    </div>
  )
}

/**
 * 空态：图标块 + 一句话 + 一件正事。
 *
 * 以前各面板自己拼「10px 说明 + 一排 24px 小按钮」，字小、按钮小、还互相抢注意力；
 * 这里统一成竖排：图标 → 标题 → 说明 → 操作（最多一个主按钮 + 一个次按钮）。
 * 操作区定宽（max-w-56）并排不下就自动换行，窄栏里也不会挤成一条。
 */
interface AsideEmptyProps {
  icon: string
  title: string
  description?: ReactNode
  children?: ReactNode
  className?: string
}

function AsideEmpty(props: AsideEmptyProps) {
  return (
    <div
      className={clsx(
        'flex min-h-0 flex-1 flex-col items-center justify-center gap-4 px-6 py-10 text-center',
        props.className
      )}>
      <span className="border-border/60 bg-card text-muted-foreground flex size-14 items-center justify-center rounded-2xl border shadow-xs">
        <Icon
          icon={props.icon}
          className="size-6"
        />
      </span>
      <div className="flex max-w-[24rem] flex-col gap-1.5">
        <p className="text-foreground text-sm font-semibold">{props.title}</p>
        {props.description ? (
          <p className="text-muted-foreground text-xs leading-relaxed wrap-break-word">
            {props.description}
          </p>
        ) : null}
      </div>
      {props.children ? (
        <div className="flex w-full max-w-56 flex-col gap-2">{props.children}</div>
      ) : null}
    </div>
  )
}

export { AsideEmpty, AsideHead, AsideSection }
export type { AsideEmptyProps, AsideHeadProps, AsideSectionProps }
