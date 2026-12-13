/**
 * 失败码 → 人话。只保留一份：agentd 日志、共享层状态事件、桌面端卡片都读它。
 */
import type { FailureCode } from './code'

interface FailureCopy {
  label: string
  hint: string
  /** 同样的输入重试是否有意义（配额 / 连接 / 超时值得重试） */
  retryable: boolean
}

const FAILURE_COPY: Readonly<Record<FailureCode, FailureCopy>> = {
  cancelled: { label: '已取消', hint: '这一轮是主动停下的，不算失败。', retryable: false },
  timeout: {
    label: '空闲超时',
    hint: '这一轮很久没有任何事件，已停掉；会长跑的任务可以把步骤拆小后重发。',
    retryable: true
  },
  connection: {
    label: '连接中断',
    hint: '与 goose 的连接断了，工具可能没跑完；重新发送即可继续。',
    retryable: true
  },
  permission: {
    label: '授权拒绝',
    hint: '被权限闸门拦下（策略或人工拒绝），工具没有真正执行。',
    retryable: false
  },
  provider: {
    label: '模型 / 网关',
    hint: '模型或网关返回了错误（provider 未配置、配额、上下文超限等），不是工具的问题。',
    retryable: true
  },
  tool: {
    label: '工具执行',
    hint: '工具自己报错了；展开那张失败的工具卡，必要时用同样参数重跑复现。',
    retryable: true
  },
  validation: { label: '参数不合法', hint: '请求形状或取值不满足契约，修正后再发。', retryable: false },
  not_found: { label: '不存在', hint: '目标会话 / 资源已经不在，刷新后再试。', retryable: false },
  conflict: {
    label: '状态冲突',
    hint: '同一目标上已有别的写入者，等它结束或显式接管后重试。',
    retryable: true
  },
  internal: { label: '内部错误', hint: '宿主内部异常；把诊断信息贴出来再查日志。', retryable: true },
  unknown: {
    label: '未分类',
    hint: '消息里没有可归类的线索：展开详情，把原始输出贴出来再查日志。',
    retryable: false
  }
}

export { FAILURE_COPY }
export type { FailureCopy }
