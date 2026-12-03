# 目标模式（goal）：状态机在 agentd，完成由工具信号决定

> 目标模式原先由渲染进程自己驱动：`features/agent/goal-run.ts`（26KB，本地 SQLite 表 `agent_goal`）
> 在轮末解析模型正文里的标记，命中就再发一条"继续"提示，直到标记消失或预算耗尽。
> 两个问题在实测里都撞上过：**模型说"完成了"不等于完成**，而**一次误判就把目标钉在 done**；
> 而"继续"是由前端发的，刷新 WebView / 关窗口就断在半路。
>
> 结论：目标状态机与驱动循环都搬进 **agentd**，完成/阻塞/暂停由模型**调用工具**
> （`cogito_goal_update`）表达，宿主只轮询状态；前端退回"读快照 + 渲染"。

> 本记录 supersede [`agent-orchestration-langgraph.md`](./agent-orchestration-langgraph.md) 里
> "P6 才把 plan/worker/review 搬进图"的**暂缓结论**：目标循环现在就在 agentd 里，
> 只是它不进 LangGraph 图（理由见 §2.3）。它不改 [`agent-run-state-machine.md`](./agent-run-state-machine.md)：
> 单个 run 的 6 态仍然成立，目标态是**上一层**的概念。

## 0. 竞品事实（2026-11 逐条核对）

| 产品 | 计划 / 任务真源 | 完成信号 | 目标循环宿主 |
| --- | --- | --- | --- |
| VS Code GitHub Copilot（源码可见） | `manage_todo_list` 工具，至多一个 `in_progress` | 工具调用本身 | 扩展侧 ReAct 循环 |
| OpenAI Codex（源码可见） | `update_plan` 工具 | 工具调用 | 本地 harness，**另有** stop hook 做"真的成了吗"审计 |
| Claude Code（文档） | 计划文件 + 只读计划模式 | 计划递交后由用户放行 | CLI 进程内循环 |

三条一致的结论：**计划/进度是工具，不是正文格式**；**完成要靠证据**；
**循环在宿主里，不在 UI 里**。我们 v1 的设计（正文标记 `GOAL_DONE`）三条全踩反。

## 1. 状态机与预算

6 态（`@cogito/agent-protocol/goal`）：

```
active ──┬─→ paused        （用户插话 / 显式暂停 / 审计无信号）
         ├─→ blocked       （失败、依赖死锁、模型上报阻塞）
         ├─→ usage_limited （预留：模型侧额度）
         ├─→ budget_limited（轮次或 token 用尽，原因记 termination_reason）
         └─→ complete      （模型带证据上报，或审计轮确认）
终态只能被用户显式改回 active。
```

预算双轨：`turnBudget`（轮次）与 `tokenBudget`（token）。轮次由 `recordTurn` 在每轮结束时 +1；
token 是**粗估**（`estimateTokens`：字符数 / 2）—— goose 的 `usage_update` 只给上下文占用
（`used`/`size`），拿它累加会把预算算飞。预算在这里是**刹车**，不是账单。

## 2. 循环形状

### 2.1 三段式

```
规划（无清单时） → 逐条任务执行 → 收尾审计（一次）
```

- 规划轮只让模型**只读取证 + 出清单**（```json 块），因为同一个 turn 里既规划又动手时，
  模型通常跳过取证直接开写；
- 清单解析失败**不判死**：整件事当一条任务继续推（`goal.plan_unparsed` 留痕）；
- 审计轮对齐 Codex 的 stop hook：清单跑完但模型没给完成信号时问一次"逐条核对，给证据"；
  仍不给信号就落 `paused / audit_no_signal` —— 循环绝不靠"再问一次"无限拖延。

### 2.2 串行

只有一个 goose 会话。两轮并行必然撞 `-32602 Invalid params`（同 session 已有活跃轮），
所以任务严格按 `dependsOn` 串行派发；`parallelizable` 只是提示（对齐 `GoalTask` 注释）。

### 2.3 不进 LangGraph 图

图节点是"跑一轮 goose"（`graph.ts` 的 `gooseNode`）。目标是**多轮**的事，
用子图表达要么在节点里循环（等于自写循环），要么把轮次拆成图的边（checkpoint 爆炸、取消语义变复杂）。
现在的形状是：`goal/runner.ts` 每轮调 `executeRun` —— 与用户手发一轮**完全同一条路径**
（写者租约、事件流、审批闸门、会话复用）。目标模式没有第二套执行链路。

## 3. 完成信号是工具调用

`cogito_goal_get`（Read）/ `cogito_goal_update`（Write）经 `cogito-mcp` → 宿主桥 →
`POST /threads/:id/goal`。`cogito_goal_update` 只接受 `complete | blocked | paused` 三态，
且提示词要求 `summary` 写"怎么证明的"/"用户要做什么"。

反面教训（v1）：正文标记 `GOAL_DONE` 的实现里，模型在解释自己**为什么不能**完成时也会写出这个词，
前端把它当成功信号 —— 目标"完成"了但文件没改。工具调用没有这个歧义：模型要么调了，要么没调。

## 4. 打断 = 暂停，不是阻塞

用户在目标跑着时发消息，会走既有的 `preempt`（`session/cancel` + abort 当前轮）。
目标循环侧把这一轮按 `cancelled` 归类 → `transition(paused, 'preempted')`。

**不能判 blocked**：blocked 在语义上要求用户"处理阻塞"，而用户插话只是接管会话，
之后说一句"继续"就该继续跑。反过来，真正的失败（超时 / 授权拒绝 / provider 错误）走
`blocked`，原因进 `termination_reason`。

`paused` 之后要恢复，走 `POST /goal {action:'transition', status:'active'}`，服务端会重新 `start` 循环。

## 5. 数据落点

| 数据 | 位置 | 理由 |
| --- | --- | --- |
| `goal_runs` / `goal_tasks` / `goal_decision_keys` | `agentd.db`（v1 建库脚本，不写迁移） | 重建得到；仓库约定「不升表版本，直接重置」 |
| 决策审计行（`GoalDecision`） | 客户端 SQLite | 用户的产出物，不能随后端重置丢 |
| 目标快照 | SSE `goal` 帧 + `GET /threads/:id/goal` | 前端只读；`goal` 帧随事件游标重放 |

决策幂等键（`goal_decision_keys`）在 agentd：同一条决策重复上报只认第一次，
真正的审计行由客户端按同一个 id 幂等落库。

## 6. 迁移状态与未完成

**已切换（chat 目标）**：

| 环节 | 现状 |
| --- | --- |
| 启动 / 停止 | `features/agent/goal/handoff.ts`：`startChatGoal` 只落本地档案；`handoffChatGoal` 才 `POST /goal start`；`stopChatGoal` 本地终态 + `transition(paused)` |
| 驱动 | agentd `goal/runner.ts`；客户端的 `goal-auto-advance.tsx`、`goal-continue.ts` 已删 |
| 状态展示 | `goal` 帧 → `applyGoalSnapshot` 镜像进本地档案（`useGoalRun` 照旧渲染） |
| 审批判定 | 仍读 `readGoalRun`（同步），值来自上面的镜像，所以无人值守不会退化成逐条问 |
| 轮次可见性 | `goal/attach.ts`：目标活跃期间把 agentd 的轮次当**后台轮**接进来（`ensureBackgroundTurn` + `resumeThreadRun`），事件落历史、终态钩子照常触发；目标转终态 / 停止时摘掉并 abort |

**交接顺序不能省**：首轮必须由前台跑完再交给 agentd（`port/model.ts` 在 `finally` 里按
“正常收尾”才调 `handoffChatGoal`）。一开目标就交给 agentd，它的规划轮会和前台这一轮
抢同一个 goose 会话 —— 第二轮撞 `-32602`，而 `isStaleSession` 会把会话重开成另一条，
checkpoint 上的 `sessionId` 就接不上了。取消 / 出错不交接（否则会把用户刚停下的目标又拉起来）；
`resumeChatGoal` 在 agentd 回 409（侧未接管）时退化为重新 start，避免“本地 running 但无人驱动”。

**未完成**：

- **逐 token 流式**：现在目标轮是「泵落历史 → 终态后重读」（`goal/attach.ts` 的
  `onBackgroundTurnFinished` → `goal/refresh.ts` → `GoalRefresh` 组件的 `reloadMainThread()`），
  所以正文是一段一段出现的，且**还没落库的那一段看不到**。要真实时就得让会话在打开期间常驻消费
  事件流（而不是靠重读历史），包括让审批卡也能即时弹出 —— 这是下一步最该补的洞；
- `features/agent/plan-execute-session.ts` 仍在本地按步推进（计划执行的目标分支自己发轮次），
  暂不交给 agentd —— 否则会和它的步骤队列双驱；
- Rust `agent_goal` 表与 `agentGoal*` 命令还没降级成投影（按仓库约定：改 v1 建库脚本，不写迁移）；
- 计划交接三选一（本会话执行 / 新会话带 `approved-plan.md` / 在编辑器打开）还没做；
- 审计 tab（读 `GoalDecision`）还没有 UI。

**已知取舍**：目标轮固定用 `smart_approve`（无人值守但危险操作仍问），
客户端「自动审批」偏好不参与目标轮的 goose 档位；审批卡由任一订阅者按本地策略回执。
