/**
 * 「按计划执行」的提示词构造：**只发计划正文全文**。
 *
 * 为什么不再发清单：`findPlanDraft().steps` 是从正文里抽出来的摘要（一条只剩一行），
 * 模型拿到一份「干净的 TODO 列表」就会按条目做象征性实现 —— 计划里写明的文件、
 * 契约、命令、验证全部被跳过。清单只适合给人看进度，不适合当执行依据。
 *
 * 两条硬约束（2026-11 计划模式复盘）：
 * 1. 阶段顺序：一个阶段没做完不要开始下一个；
 * 2. 计划里点名的文件与验证步骤必须真落地，不留占位。
 */

interface PlanExecuteInput {
  /** 计划正文全文（`findPlanDraft().body`）；为空时退回 `overview` */
  body: string
  /** 执行方式：普通执行 / 目标推进（自动续跑） */
  target: 'agent' | 'goal'
  /** 目标推进的轮次上限 */
  budget?: number
  /** 一句话总结，正文缺失时作为退化输入 */
  overview?: string
  /** 计划来自工作区文件时带上相对路径（执行时能回溯到同一份文档） */
  filePath?: string | null
  /** 档案修订号：正文被改过会自增 */
  revision?: number
}

const BODY_START = '===== 计划全文 ====='
const BODY_END = '===== 计划全文结束 ====='

const EXECUTE_RULES = [
  '执行要求：',
  '1. 严格按计划的阶段顺序推进：一个阶段没做完，不要开始下一个；',
  '2. 计划里点名的每个文件、命令、接口和契约都要真正落地，不要留占位、不要只做示例；',
  '3. 计划里写了「验证」的，全部阶段完成后逐条跑一遍并汇报结果；',
  '4. 「待确认」项按计划里的默认选择执行，不要停下来反问。'
]

const STEP_RULES = [
  '本步要求：',
  '1. **只做这一步**：不要顺手开始下一步，也不要把后面的步骤提前做掉；',
  '2. 计划里与本步相关的文件 / 契约 / 命令必须真落地，不要留占位；',
  '3. 做完先跑必要的验证，把结果写进汇报；',
  '4. 需要并行子任务时用 `cogito_agent_spawn` 派生，不要自己串行硬等；',
  '5. 受保护文件（.env / 密钥 / 证书）写不进去就跳过并写明「需要用户确认」，不要反复重试。'
]

/**
 * 用户是在要求离开只读、按计划动手。
 *
 * 只认开头那一句：正文里随便出现「执行」不算。计划模式下发来这类消息时，
 * 本轮要先切到执行模式，否则写工具仍会被拒，模型写两行就停。
 */
function isPlanExecuteIntent(text: string): boolean {
  const raw = text.trim().split('\n', 1)[0] ?? ''
  const line = raw.trim().replace(/[。.!！?？\s]+$/g, '')
  // 单独的「继续」多半是让模型把计划写完，不是开工。开工只认右栏按钮发出的句子和明确的「开始执行」。
  return /^(?:请)?(?:马上|现在)?(?:开始执行|开始实现|继续执行|按下面的计划开始执行|按计划(?:开始)?(?:执行|实现|改)|按这个计划(?:执行|实现|改))$/.test(
    line
  )
}

function buildPlanExecutePrompt(input: PlanExecuteInput): string {
  const lines: string[] = ['按下面的计划开始执行。']

  if (input.target === 'goal') {
    lines.push(`以目标模式推进，最多 ${input.budget ?? 0} 轮，中途不要停下来问用户。`)
    lines.push('约束以我前面消息里说的为准（不要/保持/只能/不能 这类），开工前先复述一遍。')
  }

  lines.push(...EXECUTE_RULES)

  // 版本号与「是否有计划文件」无关：事后核对「这一轮跑的是第几版」全靠它
  if (input.revision) {
    lines.push('', `计划版本：revision ${input.revision}`)
  }
  if (input.filePath) {
    lines.push('', `计划文件：${input.filePath}`)
  }

  const body = input.body.trim() || input.overview?.trim() || ''
  if (body) {
    lines.push('', BODY_START, body, BODY_END)
  }

  return lines.join('\n')
}

/**
 * 「按计划执行 · 第 N 步」的提示词。
 *
 * 为什么按步拆：目标模式的旧模型是「一轮 = 一条 user 消息」，预算只数消息、与做了多少
 * 工作无关；计划里的实施步骤在执行期完全不参与。按步派发之后，「一轮」= 一个内聚工作
 * 单元，进度可核对、失败可续。
 *
 * 计划全文只在**第一步**带：同一 goose 会话的上下文是连续的，后面每一步再贴一遍既烧
 * token 又容易让模型把「读过的计划」当成「已经做完的步骤」。有计划文件时后续步骤可直接读它。
 */
interface StepExecuteInput {
  /** 计划正文全文；`includeBody` 为真时原样附上 */
  body: string
  /** 这一步要做什么（来自计划的实施步骤清单） */
  step: string
  /** 0 基下标 */
  index: number
  total: number
  /** 第一步带全文，后续步骤只给步骤 + 回指 */
  includeBody: boolean
  /** 一句话目标（正文缺失时的退化输入） */
  objective?: string
  revision?: number
  filePath?: string | null
}

function buildStepPrompt(input: StepExecuteInput): string {
  const lines: string[] = [
    `按计划执行第 ${input.index + 1}/${input.total} 步：${input.step}`,
    '',
    ...STEP_RULES
  ]

  if (input.revision) lines.push('', `计划版本：revision ${input.revision}`)
  if (input.filePath) lines.push(`计划文件：${input.filePath}`)
  if (!input.includeBody && input.filePath) {
    lines.push('', '完整计划见计划文件；需要细节时读它，不要凭记忆补全。')
  }

  const body = input.body.trim() || input.objective?.trim() || ''
  if (input.includeBody && body) {
    lines.push('', BODY_START, body, BODY_END)
  } else if (!input.includeBody && input.objective?.trim()) {
    lines.push('', `总体目标：${input.objective.trim()}`)
  }

  return lines.join('\n')
}

export {
  buildPlanExecutePrompt,
  buildStepPrompt,
  BODY_END,
  BODY_START,
  EXECUTE_RULES,
  isPlanExecuteIntent,
  STEP_RULES
}
export type { PlanExecuteInput, StepExecuteInput }