/**
 * 审批档的字面量与展示表。
 *
 * 策略判定（要不要拦、goose 用什么档）的唯一实现在 `@cogito/agent-protocol/policy`；
 * 这里只回答「有哪几档、菜单怎么排」。
 */
import type { ApprovalMode } from '@/features/persist'

interface ApprovalPolicyMeta {
  value: ApprovalMode
  label: string
  hint: string
  /** lucide 图标名（composer 触发器 / 菜单行） */
  icon: string
}

/**
 * 审批档总表：**键顺序即菜单顺序**（询问 → 自动 → 只读）。
 * 新增档位只改这里，`APPROVAL_POLICIES` 与 `findApprovalPolicy` 自动跟上。
 */
const APPROVAL_META: Record<ApprovalMode, ApprovalPolicyMeta> = {
  ask: {
    value: 'ask',
    label: '询问审批',
    hint: '写文件、执行命令等操作前始终询问；只读工具直接放行',
    icon: 'lucide:shield'
  },
  auto: {
    value: 'auto',
    label: '自动审批',
    // 产品真相：goose `auto` 会无条件放行，不是「仅风险时询问」
    hint: '不再询问，工具直接执行',
    icon: 'lucide:circle-play'
  },
  readonly: {
    value: 'readonly',
    label: '只读',
    hint: '仅允许只读工具，禁止写文件与执行命令',
    icon: 'lucide:book-lock'
  }
}

const APPROVAL_MODE: ApprovalMode = 'ask'

/** 菜单展示顺序 = `APPROVAL_META` 的键顺序 */
const APPROVAL_POLICIES: readonly ApprovalPolicyMeta[] = Object.values(APPROVAL_META)

/** 一次性任务会话（`automation-<runId>`）的审批档只放内存，不落 `agent.json` */
const TRANSIENT_THREAD_PREFIX = 'automation-'

export {
  APPROVAL_META,
  APPROVAL_MODE,
  APPROVAL_POLICIES,
  TRANSIENT_THREAD_PREFIX
}
export type { ApprovalPolicyMeta }
