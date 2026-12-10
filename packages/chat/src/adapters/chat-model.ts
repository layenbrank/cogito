import type {
  ChatModelAdapter,
  ChatModelRunResult,
  ThreadAssistantMessagePart,
  ThreadMessage,
  ToolCallMessagePartStatus
} from '@assistant-ui/react'

import type {
  ChatElicitationSchema,
  ChatModelPort,
  ChatPlanEntry,
  ChatRunMessage,
  ChatStreamEvent,
  ChatTarget,
  ChatUsage
} from '../ports'

/**
 * 模型适配器：把 `ChatModelPort` 的事件流聚合成 assistant-ui 需要的**快照**。
 *
 * runtime 期望的是"当前完整内容"而不是增量，所以每个事件后推一份累计快照；
 * 中止（`abortSignal`）由端口实现负责打断底层请求。
 *
 * 工具调用（P2）：`tool-call` 变成 content 里的 tool-call part，
 * `tool-approval-request` 把它标成 `requires-action`（UI 拿到 `approval` 后决定放行/拒绝），
 * `tool-progress` 把执行中的产出当 interim result（`isPreliminary`）先发出去，
 * `tool-result` 回填最终结果并收束为 `complete`。
 *
 * **part 的次序 = 事件到达的次序**：界面按 part 顺序渲染，所以一轮里的
 * 「思考 → 工具 → 正文」不能按类型归堆 —— 归堆会把工具调用挪到回答下方，
 * 看上去像是"先给了结论才去读文件"（见 `createContentAccumulator`）。
 */

/** 取消息里的纯文本（发给模型的上下文；工具 part 由宿主执行、不参与重放） */
function collectText(message: ThreadMessage): string {
  return message.content
    .filter(function (part) {
      return part.type === 'text'
    })
    .map(function (part) {
      return part.text
    })
    .join('\n')
    .trim()
}
/** 进度去重键：同一份内容重复到达时不重算快照（拿不到 key 就别去重，宁可多刷一次） */
function toProgressKey(value: unknown): string {
  try {
    return JSON.stringify(value) ?? ''
  } catch (error) {
    console.warn('[chat/adapters] 工具进度不可序列化，跳过去重', error)
    return ''
  }
}

/** 工具调用的累积状态：事件流是增量的，part 是快照，这里负责把前者拼成后者 */
interface ToolAccumulator {
  toolCallId: string
  toolName: string
  args: unknown
  argsText: string
  result?: unknown
  isError?: boolean
  /**
   * 执行中拿到的**临时产出**（ACP `in_progress` 的内容）。
   *
   * 终态 `result` 一到就以它为准；在此之前 `toToolPart` 会把它当 interim result 发出去，
   * 让命令输出 / 浏览器大纲是「滚出来」的（库的 `isPreliminary` 就是干这个的）。
   */
  progress?: unknown
  /** `progress` 的去重键（同一份进度重复到达时不重算快照） */
  progressKey?: string
  /**
   * 轮次结束时结果还没回来（用户停止 / 流中断 / 进程退出后的补写）。
   * 与 `isError` 分开：那不是「工具报错」，而是「它到底跑完了没有」没有答案。
   */
  cancelled?: boolean
  /** 工具开始执行（tool-call 事件到达）与结果落地（tool-result）的墙钟时间 */
  startedAt?: number
  completedAt?: number
  /** 有待用户决定的审批时存在；`approved === undefined` 表示尚未拍板 */
  approval?: NonNullable<Extract<ThreadAssistantMessagePart, { type: 'tool-call' }>['approval']>
}

type ToolPart = Extract<ThreadAssistantMessagePart, { type: 'tool-call' }>

function toToolStatus(tool: ToolAccumulator): ToolCallMessagePartStatus {
  // cancelled 排在审批之前：停下来的时候还等着你点的那张卡也一并收口，
  // 否则它会永远停在「待审批」（历史里还留着可点的按钮）
  if (tool.cancelled) return { type: 'incomplete', reason: 'cancelled' }
  if (tool.approval && tool.approval.approved === undefined) {
    return { type: 'requires-action', reason: 'tool-calls' }
  }
  if (tool.isError) {
    return { type: 'incomplete', reason: 'tool-calls' }
  }
  return tool.result === undefined ? { type: 'running' } : { type: 'complete' }
}

function toToolPart(tool: ToolAccumulator): ToolPart {
  // 进度中的工具：把「到目前为止的产出」当 interim result 交给 UI（`isPreliminary`），
  // 否则长命令要跑完才一次性出现输出。终态到了就不再标 preliminary。
  const preliminary = tool.result === undefined && tool.progress !== undefined
  const result = preliminary ? tool.progress : tool.result
  return {
    type: 'tool-call',
    toolCallId: tool.toolCallId,
    toolName: tool.toolName,
    args: tool.args,
    argsText: tool.argsText,
    status: toToolStatus(tool),
    ...(tool.startedAt === undefined
      ? {}
      : {
          timing: {
            startedAt: tool.startedAt,
            ...(tool.completedAt === undefined ? {} : { completedAt: tool.completedAt })
          }
        }),
    ...(result === undefined ? {} : { result }),
    ...(preliminary ? { isPreliminary: true } : {}),
    ...(tool.isError === undefined ? {} : { isError: tool.isError }),
    ...(tool.approval === undefined ? {} : { approval: tool.approval })
  } as ToolPart
}

function toRunMessages(messages: readonly ThreadMessage[]): ChatRunMessage[] {
  const runs: ChatRunMessage[] = []

  for (const message of messages) {
    // 正在生成的占位消息不参与下一轮上下文
    if (message.status?.type === 'running') continue

    const content = collectText(message)
    const attachments = collectAttachments(message)
    const images = collectImages(message)
    if (!content && attachments.length === 0 && images.length === 0) continue

    const custom = message.metadata?.custom
    runs.push({
      role: message.role,
      content,
      ...(attachments.length > 0 ? { attachments } : {}),
      ...(images.length > 0 ? { images } : {}),
      // 消息自定义元数据原样带给端口（app 用它取模式快照）
      ...(custom && Object.keys(custom).length > 0 ? { metadata: custom } : {})
    })
  }
  return runs
}

/**
 * 工作区引用名单：只有 file part（相对路径，内容为空）。
 * 图片不进这份名单，否则文件名会被当成 fs_read 路径。
 */
function collectAttachments(message: ThreadMessage): string[] {
  const names: string[] = []
  for (const part of message.content) {
    if (part.type !== 'file') continue
    if (!part.filename) continue
    if (names.includes(part.filename)) continue
    names.push(part.filename)
  }
  return names
}

function mediaTypeOf(dataUrl: string): string {
  const match = /^data:([^;,]+)/.exec(dataUrl)
  return match?.[1] || 'image/png'
}

/** 用户消息里的图片 data URL。非 data URL（空引用）不算图片内容 */
function collectImages(message: ThreadMessage): { mediaType: string; data: string }[] {
  if (message.role !== 'user') return []

  const images: { mediaType: string; data: string }[] = []
  for (const part of message.content) {
    if (part.type !== 'image') continue
    if (!part.image.startsWith('data:')) continue
    images.push({ mediaType: mediaTypeOf(part.image), data: part.image })
  }
  return images
}

/**
 * 内容块。事件流是增量的，而 part 是快照 —— 块的先后**必须就是事件的先后**：
 * assistant-ui 按 part 的次序分组渲染（`MessagePrimitive.GroupedParts`），
 * 按类型归堆会把工具调用挪到回答下方，用户看到的时序就反了（"先给结论，才跑的工具"）。
 */
type StreamBlock =
  | {
      type: 'text' | 'reasoning'
      blockID: string
      text: string
      startedAt: number
      completedAt?: number
    }
  | { type: 'tool'; tool: ToolAccumulator }
  /** 计划：ACP 每次给全量，所以只占一块、原地替换 */
  | { type: 'plan'; entries: readonly ChatPlanEntry[] }
  /** 结构化追问：一次追问一块，位置固定在它出现那一瞬 */
  | {
      type: 'elicitation'
      elicitationId: string
      schema: ChatElicitationSchema
      prompt?: string
    }

/** data part 名：UI 按名字分派渲染（计划列表 / 追问表单），两端都得从这里取 */
const PLAN_PART_NAME = 'plan'
const ELICITATION_PART_NAME = 'elicitation'

/** 上面两个 data part 的载荷形状（UI 侧用它做类型收窄） */
interface ChatPlanPartData {
  entries: readonly ChatPlanEntry[]
}

interface ChatElicitationPartData {
  elicitationId: string
  schema: ChatElicitationSchema
  prompt?: string
}

/**
 * 累积器：
 * - 文本 / 推理：`blockID` 相同**且紧邻**的增量接在同一块上（换块、或中间插了工具就另起一块）
 * - 工具调用：占它出现那一刻的位置，结果 / 审批回来时**原地**回填，不重新排序
 */
function createContentAccumulator() {
  const blocks: StreamBlock[] = []
  /** 工具调用 id → 在 `blocks` 里的下标：回填要原地改 */
  const toolIndices = new Map<string, number>()
  /** 计划块下标：整份替换，不追加 */
  let planIndex: number | null = null
  /** 追问 id → 下标：同一次追问重复到达就原地更新，不叠卡 */
  const elicitationIndices = new Map<string, number>()

  /** 把最后一段推理/正文的结束时间钉上（新块要插在它前面时用） */
  function closeLastTextBlock(): void {
    const last = blocks[blocks.length - 1]
    if (
      last &&
      (last.type === 'text' || last.type === 'reasoning') &&
      last.completedAt === undefined
    ) {
      last.completedAt = Date.now()
    }
  }

  function appendBlock(kind: 'text' | 'reasoning', blockID: string, text: string): void {
    // 空增量不建块：块的位置就是 part 的位置，建了又不出现在快照里会让后面的下标白挪
    if (!text) return

    const last = blocks[blocks.length - 1]
    if (last && last.type !== 'tool' && last.type === kind && last.blockID === blockID) {
      last.text += text
      return
    }
    closeLastTextBlock()
    blocks.push({ type: kind, blockID, text, startedAt: Date.now() })
  }

  /** 更新工具块；`build` 返回 null 表示保持原样（没建过就什么都不做） */
  function updateTool(
    toolCallId: string,
    build: (previous: ToolAccumulator | undefined) => ToolAccumulator | null
  ): void {
    const index = toolIndices.get(toolCallId)
    const indexed = index === undefined ? undefined : blocks[index]
    const next = build(indexed?.type === 'tool' ? indexed.tool : undefined)
    if (next === null) return

    if (index === undefined) {
      toolIndices.set(toolCallId, blocks.length)
      closeLastTextBlock()
      blocks.push({ type: 'tool', tool: next })
      return
    }
    blocks[index] = { type: 'tool', tool: next }
  }

  /** 计划：整份替换（位置停在第一次出现处） */
  function setPlan(entries: readonly ChatPlanEntry[]): void {
    const block: StreamBlock = { type: 'plan', entries }
    if (planIndex === null) {
      planIndex = blocks.length
      closeLastTextBlock()
      blocks.push(block)
      return
    }
    blocks[planIndex] = block
  }

  /** 追问：一次一块，占它出现那一刻的位置 */
  function addElicitation(input: ChatElicitationPartData): void {
    const block: StreamBlock = { type: 'elicitation', ...input }
    const index = elicitationIndices.get(input.elicitationId)
    if (index === undefined) {
      elicitationIndices.set(input.elicitationId, blocks.length)
      closeLastTextBlock()
      blocks.push(block)
      return
    }
    blocks[index] = block
  }

  /**
   * 覆盖式写入（`replace`）：`text` 是这条消息的**完整**文本。
   *
   * 补历史时 goose 给的是每消息聚合文本，而流式阶段已经渲染过一部分：接着追加会让正文翻倍。
   * 所以按 `kind:blockID` 找到**第一块**改写（位置不动，卡片不会跳），
   * 同一 id 因工具调用被拆出的其余块清空（空文本不进 parts）。
   */
  function replaceBlock(kind: 'text' | 'reasoning', blockID: string, text: string): void {
    let target: number | null = null
    for (let index = 0; index < blocks.length; index += 1) {
      const block = blocks[index]
      if (block.type !== 'text' && block.type !== 'reasoning') continue
      if (block.type !== kind || block.blockID !== blockID) continue
      if (target === null) {
        target = index
        continue
      }
      block.text = ''
      block.completedAt = Date.now()
    }
    if (target === null) {
      if (!text) return
      closeLastTextBlock()
      blocks.push({ type: kind, blockID, text, startedAt: Date.now(), completedAt: Date.now() })
      return
    }
    const existing = blocks[target]
    if (existing.type !== 'text' && existing.type !== 'reasoning') return
    existing.text = text
    existing.completedAt = Date.now()
  }

  /** 快照：一个字都没吐过的块不进 parts */
  function parts(): ThreadAssistantMessagePart[] {
    const result: ThreadAssistantMessagePart[] = []
    for (const block of blocks) {
      if (block.type === 'tool') {
        result.push(toToolPart(block.tool))
        continue
      }
      if (block.type === 'plan') {
        result.push({
          type: 'data',
          name: PLAN_PART_NAME,
          data: { entries: block.entries } satisfies ChatPlanPartData
        })
        continue
      }
      if (block.type === 'elicitation') {
        result.push({
          type: 'data',
          name: ELICITATION_PART_NAME,
          data: {
            elicitationId: block.elicitationId,
            schema: block.schema,
            ...(block.prompt ? { prompt: block.prompt } : {})
          } satisfies ChatElicitationPartData
        })
        continue
      }
      if (!block.text) continue
      const text = block.text
      if (block.type === 'reasoning') {
        result.push({
          type: 'reasoning',
          text,
          timing: {
            startedAt: block.startedAt,
            ...(block.completedAt === undefined ? {} : { completedAt: block.completedAt })
          }
        })
      } else {
        result.push({ type: 'text', text })
      }
    }
    return result
  }

  /** 终态快照：先把最后一段推理/正文的结束时间钉上，再出 parts */
  function finish(): ThreadAssistantMessagePart[] {
    closeLastTextBlock()
    return parts()
  }

  /**
   * 轮次结束时把「还没有结果」的工具收口成 cancelled。
   *
   * 以前这些 part 的 status 会一直停在 `running`（用户停止 / 流中断 / 进程重启后
   * 根本没有 tool-result 事件），而且随消息落库 —— 第二天翻历史，那条命令还在“执行中”，
   * 右栏却也看不到它。已经拿到结果的（成功或失败）一律不动。
   */
  function cancelOpenTools(): void {
    for (const block of blocks) {
      if (block.type !== 'tool') continue
      const tool = block.tool
      if (tool.result !== undefined || tool.isError === true) continue
      tool.cancelled = true
      // 停在「等你点」的审批要标成「未决策就取消了」，不能退化成「已拒绝」：
      // 用户可能根本没看见它，是这一轮被停掉了。
      if (tool.approval && tool.approval.approved === undefined && !tool.approval.resolution) {
        tool.approval = { ...tool.approval, resolution: 'cancelled' }
      }
    }
  }

  return {
    appendBlock,
    cancelOpenTools,
    replaceBlock,
    updateTool,
    setPlan,
    addElicitation,
    parts,
    finish
  }
}

function toStatus(finishReason: string): ChatModelRunResult['status'] {
  return finishReason === 'length'
    ? { type: 'incomplete', reason: 'length' }
    : { type: 'complete', reason: 'stop' }
}

/** 用量随消息快照落进 `metadata.custom`（历史适配器按它持久化，界面也读它） */
function toCustom(usage: ChatUsage | undefined): Record<string, unknown> {
  return usage ? { usage } : {}
}

/** 消息级流式计时：TTFT / 总耗时 / 速度 / 块数 / 工具数（`metadata.timing`，UI 用 `useMessageTiming` 读） */
function toTiming(
  streamStartTime: number,
  firstTokenTime: number | undefined,
  totalChunks: number,
  toolCallCount: number,
  tokenCount: number | undefined
): NonNullable<NonNullable<ChatModelRunResult['metadata']>['timing']> {
  const totalStreamTime = Date.now() - streamStartTime
  return {
    streamStartTime,
    ...(firstTokenTime === undefined ? {} : { firstTokenTime }),
    totalStreamTime,
    ...(tokenCount === undefined ? {} : { tokenCount }),
    ...(tokenCount !== undefined && totalStreamTime > 0
      ? { tokensPerSecond: Math.round((tokenCount / totalStreamTime) * 1000) }
      : {}),
    totalChunks,
    toolCallCount
  }
}

/** 适配器可选项：宿主扩展（模型能力 / 审批策略 / 沙箱根）由 app 提供，每次运行现读 */
interface ChatModelAdapterOptions {
  /**
   * 现读本次运行的宿主扩展。入参是刚解析出的运行目标 —— 实现方不必再去猜「当前用的是哪个
   * 模型」：两个会话并发跑时，「当前」这种写法必然把后一个的模型读给前一个。
   *
   * 允许异步：会话 id 要落库后才存在（新建线程要先 initialize），同步读可能拿到旧快照，
   * 而运行必须带着权威会话 id —— 主进程按它记 `studio 线程 → opencode 会话` 的映射。
   */
  findHost?: (target: ChatTarget) => Record<string, unknown> | Promise<Record<string, unknown>>
}

/** text/reasoning 合并窗口：压低每 token 全量 snapshot 的主线程压力 */
const STREAM_COALESCE_MS = 32

/**
 * 把端口事件流聚合成 assistant-ui 的快照流。
 *
 * 后台回合复用同一套累积（`history.resume` 重放缓冲 + 实时尾部），避免两套映射漂移。
 * text/reasoning 按墙钟窗口合并 yield；tool/plan/elicitation/终态立即 flush。
 */
async function* mapChatStreamToRunResults(
  events: AsyncIterable<ChatStreamEvent>,
  abortSignal?: AbortSignal
): AsyncGenerator<ChatModelRunResult, void, unknown> {
  const content = createContentAccumulator()
  const streamStartTime = Date.now()
  let firstTokenTime: number | undefined
  let totalChunks = 0
  let toolCallCount = 0
  let lastSoftYieldAt = 0
  let softDirty = false

  function flushSoftIfNeeded(): ChatModelRunResult | null {
    if (!softDirty) return null
    softDirty = false
    lastSoftYieldAt = Date.now()
    return { content: content.parts() }
  }

  for await (const event of events) {
    switch (event.kind) {
      case 'text': {
        totalChunks += 1
        if (firstTokenTime === undefined) firstTokenTime = Date.now()
        if (event.replace === true) content.replaceBlock('text', event.blockID, event.text)
        else content.appendBlock('text', event.blockID, event.text)
        softDirty = true
        if (Date.now() - lastSoftYieldAt >= STREAM_COALESCE_MS) {
          const soft = flushSoftIfNeeded()
          if (soft) yield soft
        }
        break
      }
      case 'reasoning': {
        if (event.replace === true) content.replaceBlock('reasoning', event.blockID, event.text)
        else content.appendBlock('reasoning', event.blockID, event.text)
        softDirty = true
        if (Date.now() - lastSoftYieldAt >= STREAM_COALESCE_MS) {
          const soft = flushSoftIfNeeded()
          if (soft) yield soft
        }
        break
      }
      case 'tool-call': {
        const soft = flushSoftIfNeeded()
        if (soft) yield soft
        toolCallCount += 1
        // 同一个 `toolCallId` 可能再来一次 `tool_call`（重连补发 / 同一事件被重放）。
        // 以前这里用「新建」而不是「合并」，已回填的 result / approval / completedAt
        // 会被整体清空 —— 表现是「工具明明跑完了，卡片却退回执行中/未审批」。
        content.updateTool(event.toolCallId, function (previous) {
          return {
            ...previous,
            toolCallId: event.toolCallId,
            toolName: event.toolName,
            args: event.input,
            argsText: JSON.stringify(event.input ?? {}),
            startedAt: previous?.startedAt ?? Date.now()
          }
        })
        yield { content: content.parts() }
        break
      }
      case 'tool-approval-request': {
        const soft = flushSoftIfNeeded()
        if (soft) yield soft
        content.updateTool(event.toolCallId, function (previous) {
          return {
            toolCallId: event.toolCallId,
            toolName: event.toolName,
            args: event.input,
            argsText: JSON.stringify(event.input ?? {}),
            startedAt: previous?.startedAt ?? Date.now(),
            ...previous,
            approval: {
              id: event.toolCallId,
              ...(event.prompt ? { prompt: event.prompt } : {}),
              ...(event.options && event.options.length > 0 ? { options: event.options } : {})
            }
          }
        })
        yield { content: content.parts() }
        break
      }
      case 'plan': {
        const soft = flushSoftIfNeeded()
        if (soft) yield soft
        content.setPlan(event.entries)
        yield { content: content.parts() }
        break
      }
      case 'elicitation-request': {
        const soft = flushSoftIfNeeded()
        if (soft) yield soft
        content.addElicitation({
          elicitationId: event.elicitationId,
          schema: event.schema,
          ...(event.prompt ? { prompt: event.prompt } : {})
        })
        yield { content: content.parts() }
        break
      }
      case 'mode-update':
      case 'commands-update':
        continue
      case 'tool-progress': {
        const key = toProgressKey(event.output)
        let changed = false
        content.updateTool(event.toolCallId, function (previous) {
          if (!previous) return null
          // 终态已到：迟到的进度不能再盖结果
          if (previous.result !== undefined) return previous
          if (key && previous.progressKey === key) return previous
          changed = true
          return { ...previous, progress: event.output, progressKey: key }
        })
        if (!changed) continue
        const soft = flushSoftIfNeeded()
        if (soft) yield soft
        yield { content: content.parts() }
        break
      }
      case 'tool-result': {
        const soft = flushSoftIfNeeded()
        if (soft) yield soft
        content.updateTool(event.toolCallId, function (previous) {
          return {
            toolCallId: event.toolCallId,
            toolName: event.toolName,
            args: previous?.args ?? null,
            argsText: previous?.argsText ?? '',
            ...previous,
            result: event.output,
            isError: event.isError === true,
            completedAt: Date.now(),
            approval: previous?.approval
              ? {
                  ...previous.approval,
                  // 执行失败**不能**反推成「用户拒绝了」：审批结论只表达用户的选择，
                  // 工具跑挂由 `isError` 表达。以前这里写 `isError ? false : true`，
                  // 于是「批准了但执行失败」在收据上显示成「已拒绝」。
                  approved: previous.approval.approved ?? true
                }
              : undefined
          }
        })
        yield { content: content.parts() }
        break
      }
      case 'tool-approval-settled': {
        const soft = flushSoftIfNeeded()
        if (soft) yield soft
        content.updateTool(event.toolCallId, function (previous) {
          if (!previous?.approval) return previous ?? null
          return {
            ...previous,
            // 只改「已拍板」这个事实；结果仍然等 tool-result 回来才落
            approval: { ...previous.approval, approved: event.approved }
          }
        })
        yield { content: content.parts() }
        break
      }
      case 'tool-approval-failed': {
        const soft = flushSoftIfNeeded()
        if (soft) yield soft
        content.updateTool(event.toolCallId, function (previous) {
          if (!previous) return null
          return {
            ...previous,
            result: event.message,
            isError: true,
            completedAt: Date.now(),
            // 保留审批信息并标成「未通过」：直接 `undefined` 会让卡片退化成普通工具卡，
            // 用户翻历史时看不出这里曾经在等他点
            approval: previous.approval
              ? { ...previous.approval, approved: false }
              : undefined
          }
        })
        yield { content: content.parts() }
        break
      }
      case 'finish': {
        const soft = flushSoftIfNeeded()
        if (soft) yield soft
        content.cancelOpenTools()
        yield {
          content: content.finish(),
          status: toStatus(event.finishReason),
          metadata: {
            custom: toCustom(event.usage),
            timing: toTiming(
              streamStartTime,
              firstTokenTime,
              totalChunks,
              toolCallCount,
              event.usage?.totalTokens
            )
          }
        }
        return
      }
      case 'aborted': {
        const soft = flushSoftIfNeeded()
        if (soft) yield soft
        content.cancelOpenTools()
        yield {
          content: content.finish(),
          status: { type: 'incomplete', reason: 'cancelled' },
          metadata: {
            custom: toCustom(event.usage),
            timing: toTiming(
              streamStartTime,
              firstTokenTime,
              totalChunks,
              toolCallCount,
              event.usage?.totalTokens
            )
          }
        }
        return
      }
      case 'error': {
        const soft = flushSoftIfNeeded()
        if (soft) yield soft
        content.cancelOpenTools()
        yield {
          content: content.finish(),
          metadata: { custom: toCustom(event.usage) }
        }
        throw new Error(event.message)
      }
    }
  }

  // 流自然结束却无 finish/aborted/error：禁止只 soft flush——
  // assistant-ui 会把仍 running 的消息标成 complete/unknown，表现为「输出写到一半突然停住」。
  const soft = flushSoftIfNeeded()
  if (soft) yield soft
  // detach / 用户停止 / bare abort：UI 订阅被掐断，不是协议丢终态——标 cancelled，避免假「流异常」
  if (abortSignal?.aborted) {
    content.cancelOpenTools()
    yield {
      content: content.finish(),
      status: { type: 'incomplete', reason: 'cancelled' },
      metadata: {
        timing: toTiming(
          streamStartTime,
          firstTokenTime,
          totalChunks,
          toolCallCount,
          undefined
        )
      }
    }
    return
  }
  // 流没有任何终态就断了：同样要把还挂着的工具收口，否则它们会停成「执行中」
  content.cancelOpenTools()
  yield {
    content: content.finish(),
    status: {
      type: 'incomplete',
      reason: 'error',
      error: '流异常结束：未收到终态（输出可能不完整）'
    },
    metadata: {
      timing: toTiming(
        streamStartTime,
        firstTokenTime,
        totalChunks,
        toolCallCount,
        undefined
      )
    }
  }
}

function createChatModelAdapter(
  port: ChatModelPort,
  options: ChatModelAdapterOptions = {}
): ChatModelAdapter {
  return {
    async *run(runOptions) {
      const target = await port.findTarget()
      const messages = toRunMessages(runOptions.messages)
      if (!target || messages.length === 0) {
        // 首帧之前直接 `throw` 是反模式：assistant-ui 只在「流已经开始」时才把异常折进
        // 消息的错误态，否则只打一行 `[assistant-ui] Message reload failed` 并把界面停在
        // 「思考中」—— 用户看到的正是「点重试一直转圈、没有任何输出」。
        // 先交一帧空内容（与 `case 'error'` 同款收尾），异常才会落成原位错误块 + 重试按钮。
        yield { content: [] }
        throw new Error(
          target
            ? '[CHAT] 没有可发送的消息'
            : '[CHAT] 没有可用的模型：请先在设置里添加或启用一个 provider'
        )
      }

      const host = (await options.findHost?.(target)) ?? {}
      const extras = Object.keys(host).length > 0 ? { host } : {}
      const input = { ...target, messages, ...extras }

      yield* mapChatStreamToRunResults(
        port.run(input, runOptions.abortSignal),
        runOptions.abortSignal
      )
    }
  }
}

export { createChatModelAdapter, ELICITATION_PART_NAME, mapChatStreamToRunResults, PLAN_PART_NAME }
export type { ChatElicitationPartData, ChatModelAdapterOptions, ChatPlanPartData }
