import type { AgentEvent } from '../events/index.ts'

export type AgentBackendKind = 'local' | 'cloud'

export type AgentThreadStatus = 'idle' | 'running' | 'awaiting-approval' | 'settled'

export type AgentTurnStatus = 'running' | 'succeeded' | 'failed' | 'cancelled'

export type AgentGateStatus = 'pending' | 'approved' | 'rejected' | 'expired'

export interface AgentThread {
  threadID: string
  backend: AgentBackendKind
  objective: string
  status: AgentThreadStatus
  createdAt?: number
  updatedAt?: number
}

export interface AgentTurn {
  runID: string
  status: AgentTurnStatus
  steps?: number
  maxSteps?: number
  progress?: string | null
  error?: string | null
}

export interface AgentGate {
  gateID: string
  threadID: string
  status: AgentGateStatus
  step?: number
  tool?: string
  arguments?: string
  expiresAt?: number
  request?: AgentEvent
}

export interface AgentThreadSnapshot {
  thread: AgentThread
  turn: AgentTurn
  gates: readonly AgentGate[]
  result: { answer?: string; finished?: boolean } | null
}

export interface AgentBackend {
  kind: AgentBackendKind
  submit(input: { objective: string; maxSteps?: number; tools?: string[] }): Promise<AgentThreadSnapshot>
  read(threadID: string, signal?: AbortSignal): Promise<AgentThreadSnapshot>
  decide(input: {
    threadID: string
    gateID: string
    decision: 'APPROVED' | 'REJECTED'
    reason?: string
  }): Promise<void>
}
