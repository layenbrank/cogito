import { beforeEach, describe, expect, it } from 'vitest'

import { readApprovalModeFor, writeApprovalModeFor } from '@/features/agent/approval'
import {
  advanceGoal,
  advanceGoalRun,
  applyGoalSnapshot,
  buildContinuePrompt,
  findGoalSignal,
  finishGoalRun,
  parseGoalProgress,
  readGoalPrompt,
  readGoalRun,
  recoverInterruptedGoals,
  rememberGoalPrompt,
  resumeGoalRun,
  startGoalRun,
  stopGoalRun
} from '@/features/agent/goal-run'
import { markRunFinished, markRunStarted } from '@/features/agent/acp/run-state'
import { readGoal, resetPlanStore, saveGoal } from '@/features/agent/plan-store'
describe('目标推进', function () {
  beforeEach(function () {
    resetPlanStore()
    stopGoalRun()
  })

  it('预算按「含首轮」计：轮数用完返回 false', function () {
    startGoalRun('t1', '覆盖率到 80%', 3)
    expect(advanceGoalRun('t1')).toBe(true) // 首轮做完，还剩 2 轮
    expect(advanceGoalRun('t1')).toBe(true) // 第 2 轮做完，还剩 1 轮
    expect(advanceGoalRun('t1')).toBe(false) // 第 3 轮做完，预算耗尽
    expect(readGoalRun('t1')?.used).toBe(3)
    // 预算用尽是一等状态：刷新后仍能显示「已用尽」
    expect(readGoalRun('t1')?.status).toBe('exhausted')
    expect(readGoal('t1')?.status).toBe('exhausted')
  })

  /**
   * 回归：`useGoalRun` 把 `readGoalRun` 当 `useSyncExternalStore` 的 getSnapshot。
   * 每次现造对象 = 快照永远「变了」→ 无限重渲染 → React #185（整页进 ErrorBoundary）。
   */
  it('快照引用稳定：同一份档案两次读取返回同一个对象', function () {
    startGoalRun('t1', 'x', 4)
    const first = readGoalRun('t1')
    expect(first).not.toBeNull()
    expect(readGoalRun('t1')).toBe(first)

    // 档案被替换（推进一步）后才允许换新快照
    advanceGoalRun('t1')
    const next = readGoalRun('t1')
    expect(next).not.toBe(first)
    expect(next?.used).toBe(1)
    expect(readGoalRun('t1')).toBe(next)
  })

  it('多会话并发：各自的预算与进度互不影响', function () {
    startGoalRun('t1', '目标 A', 2)
    startGoalRun('t2', '目标 B', 4)

    advanceGoalRun('t1')
    advanceGoalRun('t2')
    advanceGoalRun('t2')

    expect(readGoalRun('t1')?.used).toBe(1)
    expect(readGoalRun('t2')?.used).toBe(2)
    expect(readGoalRun('t1')?.objective).toBe('目标 A')
    expect(readGoalRun('t2')?.budget).toBe(4)

    // 停 t1 不影响 t2
    stopGoalRun('t1')
    expect(readGoalRun('t1')).toBeNull()
    expect(readGoalRun('t2')?.used).toBe(2)
  })

  it('只认本线程的推进；没登记的线程不会误用预算', function () {
    startGoalRun('t1', 'x', 6)
    expect(advanceGoalRun('t2')).toBe(false)
    expect(readGoalRun('t1')?.used).toBe(0)
    expect(readGoalRun('t2')).toBeNull()
  })

  it('收尾标记：done / continue / 无，且容忍 markdown 装饰', function () {
    expect(findGoalSignal('总结…\nGOAL_DONE')).toBe('done')
    expect(findGoalSignal('GOAL_CONTINUE\n还有 2 项')).toBe('continue')
    expect(findGoalSignal('随便一段话')).toBeNull()
    // 不能被子串误判
    expect(findGoalSignal('GOAL_DONEx')).toBeNull()
    // 模型常把标记加粗 / 加代码块 / 加句号 / 写成小写标题
    expect(findGoalSignal('总结…\n**GOAL_DONE**')).toBe('done')
    expect(findGoalSignal('`GOAL_DONE`')).toBe('done')
    expect(findGoalSignal('GOAL_DONE。')).toBe('done')
    expect(findGoalSignal('## GOAL_DONE')).toBe('done')
    expect(findGoalSignal('goal_done')).toBe('done')
    // done 优先于 continue（两者都出现在行首时）
    expect(findGoalSignal('GOAL_CONTINUE\nGOAL_DONE')).toBe('done')
  })

  it('代码围栏里的标记不算收尾（那是在引用规则，不是本轮结论）', function () {
    expect(findGoalSignal(['本轮按约定：', '```', 'GOAL_DONE', '```'].join('\n'))).toBeNull()
    expect(
      findGoalSignal(['跑完了：', '```', 'npm test', '```', 'GOAL_CONTINUE'].join('\n'))
    ).toBe('continue')
  })

  it('围栏没闭合时按原文匹配：不能因为少一个 ``` 就漏判收尾', function () {
    expect(findGoalSignal(['说明…', '```', 'GOAL_DONE'].join('\n'))).toBe('done')
  })

  it('段落级严格匹配：正文里引用标记不算收尾', function () {
    // 模型经常在说明里写「请输出 GOAL_CONTINUE 或 GOAL_DONE」，旧写法会误判成收尾
    expect(findGoalSignal('请输出 GOAL_CONTINUE 或 GOAL_DONE')).toBeNull()
    expect(findGoalSignal('本轮未输出 GOAL_CONTINUE / GOAL_DONE')).toBeNull()
    // 独占一行（允许句号）仍然认
    expect(findGoalSignal('总结…\nGOAL_DONE。')).toBe('done')
  })

  it('单飞：同一轮的两个结束回调只推进一次', function () {
    startGoalRun('t1', 'x', 4)
    const first = advanceGoal('t1', 'continue')
    const second = advanceGoal('t1', 'continue')
    expect(first.kind).toBe('dispatch')
    // 租约已被消费：迟到的第二个回调看到「没有活租约」，不动预算
    expect(second.kind).toBe('ignored')
    expect(readGoal('t1')?.used).toBe(1)
  })

  it('崩溃自愈：running 但没有活租约 → interrupted，并还原审批档', function () {
    writeApprovalModeFor('t10', 'ask')
    startGoalRun('t10', 'x', 2)
    // 模拟「进程被杀」：库里只剩 running，租约没留下来
    saveGoal({ sessionID: 't10', status: 'running', leaseRunID: null, leaseUntil: null })
    const fixed = recoverInterruptedGoals([readGoal('t10')!])
    expect(fixed).toBe(1)
    expect(readGoal('t10')?.status).toBe('interrupted')
    expect(readApprovalModeFor('t10')).toBe('ask')
    // 幂等：再跑一次不动
    expect(recoverInterruptedGoals([readGoal('t10')!])).toBe(0)
  })

  it('有活租约的行不算崩溃（不误伤正在跑的会话）', function () {
    startGoalRun('t11', 'x', 2)
    expect(recoverInterruptedGoals([readGoal('t11')!])).toBe(0)
    expect(readGoal('t11')?.status).toBe('running')
  })

  it('续跑指令带轮次与目标，避免长上下文里漂移', function () {
    startGoalRun('t1', '把 pnpm unit 跑绿', 4)
    advanceGoalRun('t1')
    const prompt = buildContinuePrompt(readGoalRun('t1')!)
    expect(prompt).toContain('第 2/4 轮')
    expect(prompt).toContain('把 pnpm unit 跑绿')
    expect(prompt).toContain('GOAL_CONTINUE')
  })

  it('停止后不再返回进行中的目标，但档案留成 paused', function () {
    startGoalRun('t1', 'x', 2)
    stopGoalRun('t1')
    expect(readGoalRun('t1')).toBeNull()
    expect(advanceGoalRun('t1')).toBe(false)
    expect(readGoal('t1')?.status).toBe('paused')
  })

  it('GOAL_DONE 写成 done，不会被 stopGoalRun 抹成 paused', function () {
    startGoalRun('t1', 'x', 4)
    finishGoalRun('t1', 'done')
    expect(readGoal('t1')?.status).toBe('done')
    stopGoalRun('t1')
    expect(readGoal('t1')?.status).toBe('done')
  })

  it('预算用尽后 stopGoalRun 不能覆盖 exhausted', function () {
    startGoalRun('t1', 'x', 1)
    expect(advanceGoalRun('t1')).toBe(false)
    expect(readGoal('t1')?.status).toBe('exhausted')
    stopGoalRun('t1')
    expect(readGoal('t1')?.status).toBe('exhausted')
    finishGoalRun('t1', 'exhausted')
    expect(readGoal('t1')?.status).toBe('exhausted')
  })

  it('expectedPrompt 落进档案；resume 重置 used 并回到 running', function () {
    startGoalRun('t1', '覆盖率到 80%', 3, '首轮原文')
    expect(readGoalPrompt('t1')).toBe('首轮原文')
    expect(readGoal('t1')?.expectedPrompt).toBe('首轮原文')
    rememberGoalPrompt('t1', '续跑指令')
    expect(readGoal('t1')?.expectedPrompt).toBe('续跑指令')
    stopGoalRun('t1')
    expect(readGoal('t1')?.status).toBe('paused')
    const resumed = resumeGoalRun('t1')
    expect(resumed?.status).toBe('running')
    expect(resumed?.used).toBe(0)
    expect(resumed?.budget).toBe(3)
    expect(resumed?.objective).toBe('覆盖率到 80%')
  })

  it('空串 / null 是 no-op，不会崩也不会误停其它线程的目标', function () {
    startGoalRun('t1', 'x', 2)
    expect(function () {
      stopGoalRun('')
    }).not.toThrow()
    expect(function () {
      stopGoalRun(null)
    }).not.toThrow()
    expect(readGoalRun('t1')?.used).toBe(0)
  })

  it('启动时记下启动前的审批档，结束后据此还原', function () {
    // 前面用例可能已经把这个会话的审批档改成 auto（目标推进期间），先复位
    writeApprovalModeFor('t9', 'ask')
    startGoalRun('t9', 'x', 2)
    // 启动时的档位被记进档案：结束后据此还原
    expect(readGoal('t9')?.approvalBefore).toBe('ask')
    stopGoalRun('t9')
    expect(readApprovalModeFor('t9')).toBe('ask')
  })

  it('达成 n/m：认「达成」前缀与「m 项」后缀，不误吃轮次数字', function () {
    expect(parseGoalProgress('验收标准达成 3/5')).toEqual({ done: 3, total: 5 })
    expect(parseGoalProgress('共完成 4/4 条')).toEqual({ done: 4, total: 4 })
    expect(parseGoalProgress('4/6 项已达成')).toEqual({ done: 4, total: 6 })
    // 「第 2/4 轮」里的分数不能当成进度
    expect(parseGoalProgress('继续推进目标（第 2/4 轮）')).toBeNull()
    expect(parseGoalProgress('达成 6/5')).toBeNull()
  })

  it('自愈成 interrupted 的目标也能继续（以前只能重新发一条）', function () {
    startGoalRun('t8', 'x', 3)
    saveGoal({ sessionID: 't8', status: 'interrupted', leaseRunID: null, leaseUntil: null })
    expect(readGoalRun('t8')).toBeNull()
    const resumed = resumeGoalRun('t8')
    expect(resumed?.status).toBe('running')
    expect(resumed?.used).toBe(0)
    stopGoalRun('t8')
  })

  it('本进程内有活跃 run 时，启动自愈不会把目标打成 interrupted', function () {
    startGoalRun('t7', 'x', 3)
    // 租约过期 = 跑了超过 TTL 且还没续上；此刻进程内仍有 active run，不能当崩溃残留
    saveGoal({ sessionID: 't7', leaseUntil: Date.now() - 1 })
    markRunStarted('t7')
    try {
      recoverInterruptedGoals([readGoal('t7')!])
      expect(readGoal('t7')?.status).toBe('running')
    } finally {
      markRunFinished('t7')
    }
    // 没有活跃 run 时才归一成中断
    recoverInterruptedGoals([readGoal('t7')!])
    expect(readGoal('t7')?.status).toBe('interrupted')
  })

  describe('agentd 快照镜像（applyGoalSnapshot）', function () {
    function mirror(status: 'active' | 'complete' | 'budget_limited' | 'blocked' | 'paused' | 'usage_limited', turnsUsed = 0) {
      return {
        goal: { objective: '把目标搬进 agentd', status, runID: 'run-1', turnBudget: 6, turnsUsed }
      }
    }

    it('本地没行时 active 会补一行（重装 / 库重置后仍能展示与判定）', function () {
      applyGoalSnapshot('m0', mirror('active', 2))
      const run = readGoalRun('m0')
      expect(run?.used).toBe(2)
      expect(run?.objective).toBe('把目标搬进 agentd')
    })

    it('未完成前不补行（终态且本地没记录 → 没什么可展示）', function () {
      applyGoalSnapshot('m1', mirror('complete'))
      expect(readGoal('m1')).toBeNull()
    })

    it('active 会把租约刷新到未来（否则 hydrate 会误判成崩溃中断）', function () {
      startGoalRun('m2', 'x', 3)
      saveGoal({ sessionID: 'm2', leaseUntil: Date.now() - 1 })
      applyGoalSnapshot('m2', mirror('active', 1))
      const record = readGoal('m2')
      expect(record?.status).toBe('running')
      expect((record?.leaseUntil ?? 0) > Date.now()).toBe(true)
      expect(record?.used).toBe(1)
    })

    it('complete / budget_limited / blocked 各落各的终态', function () {
      startGoalRun('m3', 'x', 6)
      applyGoalSnapshot('m3', mirror('complete'))
      expect(readGoal('m3')?.status).toBe('done')
      // 收尾要把启动时抬成自动的审批档还回去
      expect(readApprovalModeFor('m3')).not.toBe('auto')

      startGoalRun('m4', 'x', 6)
      applyGoalSnapshot('m4', mirror('budget_limited'))
      expect(readGoal('m4')?.status).toBe('exhausted')

      startGoalRun('m5', 'x', 6)
      applyGoalSnapshot('m5', mirror('blocked'))
      expect(readGoal('m5')?.status).toBe('interrupted')
      expect(readGoalRun('m5')).toBeNull()
    })

    it('clear（goal:null）把本地行收掉', function () {
      startGoalRun('m6', 'x', 3)
      applyGoalSnapshot('m6', { goal: null })
      expect(readGoal('m6')).toBeNull()
    })
  })
})
