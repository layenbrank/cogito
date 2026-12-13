/**
 * `code-block` 的懒加载包装。
 *
 * 为什么需要它：`code-block` 静态依赖 shiki 引擎与两套主题（～600KB），是助手侧最重的
 * 一块，首屏不该为它买单。而 `lazy(() => import(...))` 只在**静态图里没有它**时才真的
 * 生效 —— 只要 markdown / agent / tool 里有一处写成 `import { CodeBlock } from './code-block'`，
 * Vite 就会把整块拉回同步（构建时给 INEFFECTIVE_DYNAMIC_IMPORT 警告）。
 *
 * 所以这三个消费方一律从这里拿 `CodeBlockLazy`：静态图里只有本文件，`code-block` 只剩
 * 动态边。类型用 `import type` 取 —— 编译后擦除，不产生静态边。
 */
import { cn } from 'cn'
import { lazy, Suspense, type ComponentProps } from 'react'

import type { CodeBlock as CodeBlockView } from './code-block'

type CodeBlockProps = ComponentProps<typeof CodeBlockView>

const LazyCodeBlock = lazy(function () {
  return import('./code-block').then(function (module) {
    return { default: module.CodeBlock }
  })
})

/**
 * 与 `code-block` 同一套外壳的降级：引擎还没到时先给等宽原文，避免「空一块」。
 *
 * 只在首次加载出现（之后模块已缓存），所以样式从简、不复制高亮器的任何逻辑。
 */
function CodeBlockFallback(props: CodeBlockProps) {
  return (
    <pre
      className={cn(
        'aui-md-pre border-border/60 bg-card max-h-[min(36vh,20rem)] overflow-auto overscroll-y-contain rounded-xl border p-3.5 font-mono text-sm leading-relaxed shadow-xs',
        props.className
      )}>
      <code>{props.code}</code>
    </pre>
  )
}

function CodeBlockLazy(props: CodeBlockProps) {
  return (
    <Suspense fallback={<CodeBlockFallback {...props} />}>
      <LazyCodeBlock {...props} />
    </Suspense>
  )
}

export { CodeBlockLazy }
