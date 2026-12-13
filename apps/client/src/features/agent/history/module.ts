/**
 * 台账子域装配：唯一的单例在此创建（repository + 事件总线 + store）。
 */
import { Subject } from 'rxjs'

import { createHistoryRepository } from './repository'
import type { AgentEvent } from './schema'
import { createHistoryStore } from './store'

const event$ = new Subject<AgentEvent>()

const useAgentStore = createHistoryStore({
  repository: createHistoryRepository(),
  emit(event) {
    event$.next(event)
  }
})

export { event$, useAgentStore }
