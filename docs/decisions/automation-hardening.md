# 定时任务加固：终态可信、单次可停、写入有界

> 现状（`features/automation/runner.ts` + `core/src/automation/service.rs`）能跑，但属于
> 「demo 级可用」：取消被当成成功、单次运行没有上限、`auto` 档对 `shell` 完全放行。
> 这三条决定「敢不敢开着无人值守」，不是体验问题。
>
> 结论：把一次执行从「前端顺手跑一遍」升级为**有生命周期契约的运行** —— 终态完备且互斥、
> 单次有墙钟与重试上限、写权限按工具面与目录边界强制。允许破坏性更改（状态枚举与表结构）。

## 0. 三条不变量

1. **记录可信**：任何没跑完的情况都要落到自己的终态（`cancelled` / `timeout` / `skipped`），
   绝不以 `succeeded` 收尾。用户在记录页看到的每一个绿勾都必须有对应的正常结束。
2. **不互相拖死**：一次运行有墙钟上限，到点主动 abort 并释放全局串行队列；
   已认领未开跑的记录会被重投，而不是等 30 分钟收尸。
3. **写入有界**：能做什么由**工具面**决定，不靠提示词劝；`auto` 档的写操作必须落在任务目录内，
   `shell` 默认不给（无法静态判定命令串会写到哪）。

## 1. 破坏性更改清单

| 位置 | 变更 | 理由 |
| --- | --- | --- |
| 字典 `automation_run_status` | 新增 `031 已取消` / `032 已超时` / `033 已跳过` | 取消与超时不是失败，混进 `failed` 会掩盖真实原因 |
| `automation_run` | 新增 `errorKind` / `attempt` / `deadlineAt` / `changedFiles` / `cancelRequestedAt` | 记录「为什么结束」与「改了什么」，支撑重试与取消 |
| `automation` | 新增 `maxWallClockMs`(默认 30 分钟) / `maxAttempts`(默认 2) / `allowShell`(默认 0) | 无人值守的硬边界必须可配置且默认安全 |
| `automation_run` 状态语义 | `014` 改称「排队中」（原「等待」），仅 `015` 表示真正在跑 | `startedAt` 为空的记录不该显示成执行中 |
| `toFinish` 入参 | 增加 `status` / `errorKind` / `attempt` / `changedFiles`；不再「有 error 即失败」二元判断 | 调用方才知道自己是取消还是超时 |
| `toRunNow` | 同一任务已有 `running/queued` 记录时**拒绝**并返回可读原因 | 手动与定时前后脚各跑一次会写两遍同一目录 |

`errorKind` 不进字典（纯诊断细分，UI 不提供选择）：`aborted` / `cancelled` / `deadline` /
`provider` / `workspace` / `tool_denied` / `lost` / `retry_exhausted`。

## 2. 终态与取消

```
014 queued ──touch──→ 015 running ──┬─→ 016 succeeded
                                    ├─→ 017 failed        (errorKind: provider / workspace / retry_exhausted)
                                    ├─→ 031 cancelled     (用户停止 / 应用退出前主动取消)
                                    ├─→ 032 timeout       (errorKind: deadline)
                                    └─→ 033 skipped       (被新一次同槽执行取代 / 前置条件不满足)
```

- **取消是协作式的**：`AbortController` → 后台泵 `cancel` → ACP `session/cancel`。
  前端 `followBackgroundTurn` 收到 `aborted` 必须抛 `RunAbortedError`，不再「流结束就当成功」。
- **超时由服务端定时**：claim 时写 `deadlineAt = now + maxWallClockMs`，前端读到后起
  `AbortSignal.timeout`；到点 abort 并以 `timeout` 收尾。服务端 `toReapStale` 兜底同样标 `timeout`
  （有 `startedAt`）或 `lost`（从未开跑）。
- **取消意图落库**（`cancelRequestedAt`）：WebView 重载后仍能看到「这条被要求停过」，
  避免重投把用户已经放弃的任务又拉起来。
- `goal` 段每轮结束都要检查 `signal.aborted` 与 deadline：预算内多轮最容易在这里「越跑越远」。

## 3. 重试

- 只重试**首轮 prompt**，且只对瞬时错误（`provider` / 网络 / bridge 未就绪）重试；
  `goal` 段与 `plan→goal` 衔接**不重试** —— 工具副作用不可幂等。
- 退避 1s / 5s / 30s，最多 `maxAttempts - 1` 次；每次重试把 `attempt` 写回记录，
  记录页因此能显示「第 2 次尝试」。
- 重试耗尽 → `failed` + `errorKind = retry_exhausted`，错误正文保留最后一次。

## 4. 写入有界

`readonly`：

- 复用已有的 `COGITO_READ_ONLY` 会话档（`acp/mcp-profile.ts`）：写工具根本不进 `tools/list`，
  比「让模型调用再拒绝」可靠 —— 后者会让模型收到 `DECLINED_RESPONSE` 后放弃取证。
- 路径守卫仍保留为第二道：即便模型只调只读工具，也不该读任务目录外的文件。

`auto`：

- 工具面按**声明的效果**分类（复用 `agent-tool-effects`），不按名字猜。
- 写工具只在任务目录（`scopeRoot`）内放行；`..` 与符号链接在比较前解析。
- **`shell` 默认拒绝**，任务显式开 `allowShell` 才放行；即便放行，也只承诺
  「cwd 固定在任务目录」这一层约束 —— 命令串里的绝对路径无法静态校验，
  这一点必须在 ADR 里写明，不能假装守卫覆盖了它。

## 5. 投递与幂等

- worker 每 tick 对「`startedAt IS NULL` 且 `scheduledFor` 早于 90 秒」的 `queued` 记录**重投**
  （至少一次投递）。前端按 `runId` 去重（内存 in-flight 集合），重复事件直接丢弃。
- claim 先推进 `nextRunAt` 再发事件这一点不变：宁可丢一次补跑，也不让同一槽重复执行。
- `(automationID, scheduledFor)` 唯一索引保留，作为最终幂等键。

## 6. 明确不做

- **不做云沙箱**：本产品本地优先，正确方向是「工具面 + 目录边界」的进程内约束，
  不是把任务搬到远端。OS 级沙箱（Windows Job Object 受限 token）留作后续独立评估。
- **不做 PR 工作流**：产物先落「改了哪些文件 + 一行统计」，不引入分支/PR 概念。
- **不给 automation 加并发**：串行是对的，缺的是单条上限与队列可见性，不是并行度。

## 7. 与 goal 模式的关系

`automation` 的 `goal` 段**仍由前端驱动**（`features/agent/goal-run.ts`），与非任务会话的
agentd `GoalLoop` 是两套。理由：任务执行必须绑定「这一次运行的取消/超时/审批档」，
交给常驻的 GoalLoop 会让「谁在驱动」再次分裂。此结论写入本 ADR，避免以后被顺手接起来造成双驱。

同时修一处现存缺陷：`runGoalPhase` 先 `writeAgentModeFor(goal)` 再 `startGoalRun`，
导致 `modeBefore` 读到的已经是 `goal`，收尾时永远不还原。改为先记录、再切模式、结束时还原。
