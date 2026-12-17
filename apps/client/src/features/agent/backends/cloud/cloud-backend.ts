import type { AgentBackend, AgentThreadSnapshot } from '@cogito/agent-protocol/backend'
import {
  GET_AGENT_THREAD,
  POST_AGENT_THREAD_GATE,
  POST_AGENT_THREADS
} from '@/apis/agent-task.ts'

const cloudAgentBackend: AgentBackend = {
  kind: 'cloud',
  async submit(input): Promise<AgentThreadSnapshot> {
    return (await POST_AGENT_THREADS(input)) as unknown as AgentThreadSnapshot
  },
  async read(threadID, signal): Promise<AgentThreadSnapshot> {
    return (await GET_AGENT_THREAD(threadID, signal)) as unknown as AgentThreadSnapshot
  },
  async decide(input): Promise<void> {
    await POST_AGENT_THREAD_GATE(input.threadID, input.gateID, {
      decision: input.decision,
      reason: input.reason
    })
  }
}

export { cloudAgentBackend }
