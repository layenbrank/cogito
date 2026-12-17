/**
 * 最小编排图：`START → goose → END`。
 *
 * 图只做节点编排与 checkpoint；单轮会话准备/同步/事件采集都在 `TurnEngine` 里。
 * 后续会在此扩成 `plan → worker → review → humanGate`，每个节点仍然只是调用
 * `TurnEngine` 跑一轮 goose，不会自己连 LLM。
 */

import { END, START, StateGraph } from '@langchain/langgraph'

import { OrchestrationState } from '@/graph/schema'
import type { GooseGraphOptions } from '@/graph/schema'
import { TurnEngine } from '@/graph/turn-engine'

/** 图 config 里的 `thread_id`：直接 `graph.invoke` 时 state 没有这个字段 */
function threadIDFromConfig(config: unknown): string {
  if (typeof config !== 'object' || config === null) return ''
  const configurable = (config as { configurable?: unknown }).configurable
  if (typeof configurable !== 'object' || configurable === null) return ''
  const value = (configurable as { thread_id?: unknown }).thread_id
  return typeof value === 'string' ? value : ''
}

/** 图 config 里的 `run_id`：事件归属用它打标（`/runs` 先发 202 再跑图） */
function runIDFromConfig(config: unknown): string | undefined {
  if (typeof config !== 'object' || config === null) return undefined
  const configurable = (config as { configurable?: unknown }).configurable
  if (typeof configurable !== 'object' || configurable === null) return undefined
  const value = (configurable as { run_id?: unknown }).run_id
  return typeof value === 'string' && value ? value : undefined
}

function compileGooseGraph(options: GooseGraphOptions & { engine?: TurnEngine }) {
  const engine = options.engine ?? new TurnEngine(options)

  async function gooseNode(state: typeof OrchestrationState.State, config?: unknown) {
    const result = await engine.run({
      threadID: state.threadID || threadIDFromConfig(config),
      runID: runIDFromConfig(config),
      cwd: state.cwd,
      mcpServers: state.mcpServers,
      prompt: state.prompt,
      systemText: state.systemText,
      mode: state.mode,
      policy: state.policy ?? null,
      sessionID: state.sessionId,
      mcpFingerprint: state.mcpFingerprint
    })
    return {
      reply: result.reply,
      sessionId: result.sessionID,
      mcpFingerprint: result.mcpFingerprint
    }
  }

  const builder = new StateGraph(OrchestrationState)
    .addNode('goose', gooseNode)
    .addEdge(START, 'goose')
    .addEdge('goose', END)

  // 没有 saver 时 `/threads/:id/state` 与 resume 都不可用，所以生产路径必须传
  return options.checkpointer
    ? builder.compile({ checkpointer: options.checkpointer })
    : builder.compile()
}

export { OrchestrationState, compileGooseGraph }
export type { GooseGraphOptions, GooseSupervisorPort } from '@/graph/schema'
