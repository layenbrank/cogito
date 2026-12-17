# ADR：Agent 体系目标架构（goose 内层循环 + host 外层工作流 + assistant-ui 转录）

- 状态：已采纳（2026-12-16）
- 影响范围：`apps/agentd`、`packages/agent-protocol`、`packages/agent-runtime`、`packages/chat`、
  `apps/client`（TS + Rust + DB + automation）、`apps/compute`、`apps/service`（agent 服务/编排）、
  `apps/backend`（agent 管理面）、相关文档与脚本。
- **不在本轮修改范围**：`apps/extension`、`apps/studio`（共享包保留旧导出兼容层，源码零改动）。
- 关联：[`agent-orchestration-langgraph.md`](./agent-orchestration-langgraph.md)、
  [`agent-goal-mode.md`](./agent-goal-mode.md)、[`agent-task-state.md`](./agent-task-state.md)、
  [`agent-run-event-log.md`](./agent-run-event-log.md)、[`agent-approval-service.md`](./agent-approval-service.md)、
  [`agent-run-state-machine.md`](./agent-run-state-machine.md)、[`no-langchain.md`](./no-langchain.md)。

## 1. 结论

**goose 管内层循环（模型↔工具）；LangGraph 管外层工作流（跨轮目标/计划/子代理 + 节点间人工闸门）；
assistant-ui 管转录与交互；agentd 是桌面唯一常驻宿主。** 本地与云端共享同一套规范
Thread / Turn / Item / Gate 契约，但各自保留循环宿主（本地 goose，云端 duroxide）。

## 2. 数据真相矩阵（唯一权威）

| 数据 | 唯一真源 | 其他位置的角色 |
| --- | --- | --- |
| 模型对话上下文 / 压缩 / 工具轨迹 | goose session（持久化） | 仅作为上下文读取 |
| UI 转录（ThreadMessage / parts） | 客户端 SQLite（`agent_message`，经 assistant-ui `ThreadHistoryAdapter`） | agentd 只保留短期规范事件日志用于重连/补历史 |
| 运行事件（重连/快照） | agentd 规范事件日志（`AgentEvent`，TTL 7d、单线程 32MiB、全局 256MiB、活跃 run 不淘汰） | 客户端只做游标/快照消费 |
| 工作流进度（目标/计划/子代理编排、节点间闸门） | LangGraph checkpointer（只存工作流状态，**不存 prompt/reply 文本**） | 领域投影表用于 API/审计 |
| 计划 / 待办 / 目标状态 | agentd workflow/task 模块 | 客户端 `agent_plan` / `agent_goal` SQLite 表降级为可重建只读投影缓存 |
| 审批判定策略 | `@cogito/agent-protocol/policy`（`decideApproval` 唯一实现） | agentd 在可信侧求值；UI 只处理 `ask` |
| 待决审批/追问票据 | agentd Gate 存储（内存等待者 + 持久票据 + 幂等结案 + 广播） | 客户端只显示/回执 |
| 用户配置/密钥 | 客户端 Tauri Store / Keyring | 随 run 传参给宿主 |
| 自动化定义/排期 | 客户端 SQLite `automation*`（`owner=goose` 时 goose schedule 为执行真源） | 执行按 owner 分派 agentd / goose / service |

## 3. 协议与事件

- 规范事件唯一源：`@cogito/agent-protocol/events` 的 `AgentEvent`，形状与 assistant-ui
  message parts 同构（text/reasoning、tool-call/progress/result、approval/elicitation、
  plan、commands、mode、usage、finish/aborted/error）。
- **ACP → `AgentEvent` 只在 agentd 的 goose adapter 内转换一次**；客户端与扩展不再持有 ACP 解析
  （共享包旧 `./acp` 导出保留为兼容层）。
- `@cogito/chat` 的 `ChatStreamEvent` 等类型是 `AgentEvent` 的别名（兼容 extension/studio）。
- 云端 service 对外提供同一套 Thread/Turn/Item/Gate 规范投影（替代 `custom status` 中的审批字符串）；
  compute 正名为无状态 `agent_step`。

## 4. 审批

- 唯一判定：`@cogito/agent-protocol/policy::decideApproval`（有序规则：硬禁用 → 只读能力面/计划 →
  工具 effect → 档位 → 目标推进；只允许 `*_once`）。
- 桌面：客户端随 run 传 `policy` 上下文（有效审批档、planning、readOnlySession、goalActive、
  工具效果目录）；**agentd 在 gate 层求值**，`allow`/`deny` 直接回执 goose，只有 `ask` 才开票据推给 UI。
  旧客户端/extension 不传 `policy` 时保持旧语义（推票据由客户端判定）。
- 回合内工具审批始终是 ACP await + gate 票据（**不用 LangGraph `interrupt()`**，会丢 await）；
  计划批准/实施模式选择等**两轮之间**的人工确认才用 `interrupt()` + `Command(resume)`。

## 5. 执行归属

- 子代理：agentd host-owned 子会话（嵌套 item / 只读子线程），限额与台账下沉 workflow；权限跟随父会话
  有效档，`ask` 上浮父会话 UI，无连接/超时 fail-closed。
- 目标/计划：agentd workflow（LangGraph），客户端只发命令 + 读快照；v1 `GOAL_DONE/GOAL_CONTINUE`
  文本标记逻辑删除，自动化改走 agentd goal/workflow。
- 后台轮次：agentd 持有运行；前端只订阅（删 Rust `agentTurn` ring 与 localStorage 运行集合）。
- 浏览器工具：Rust 浏览器子系统拥有 WebView2/CDP；页面 read/act/wait 由独立
  `browser-worker`（Playwright SEA 侧车）执行，agentd 按需经 stdin/stdout JSON 行 RPC 调用，
  经既有 `cogito-mcp` 工具面暴露；agentd bundle 不再依赖 `playwright-core`。
- goose 配置/权限写口：唯一出口为 agentd 内部 API（读取/重置偏好、同步 hard-deny）；
  Rust 不再直接删/写 `permission.yaml`。

## 6. 模块与装配

- agentd：显式组合根 + `AgentModule`（`name`/`requires`/`init`/`mount`/`dispose`）+ 每模块
  `constant/schema/controller/service/repository/module`；核心模块失败 fail-fast，可选模块（goose 未配置等）
  降级 503；`modules/workflows` 是唯一允许使用 LangGraph 的区域。
- 客户端 `features/agent`：按领域重组（`client` / `backends/{local,cloud}` / `session` / `run` /
  `approval` / `goal` / `plan` / `subagent` / `workspace` / `context` / `present` / `transport`）；
  删除导入期 `bindGoalResume` 副作用与 `acp/` 误导概念。
- 明确不引入：in-process 工具插件注册表、NestJS 风格 DI、通用 Event Sourcing 框架、ORM。

## 7. 批次

B0 基线/契约 → B1 规范事件 + 审批策略 → B2 执行权收回宿主 + 计划/目标单一真源 →
B3 LangGraph 归位外层工作流 → B4 云端契约统一 → B5 模块化/目录/Rust/浏览器外移 → B6 文档/门禁收尾。
每批独立验证、可回滚；`apps/extension` / `apps/studio` 源码零改动并保持其构建与单测通过。

## 8. 落地状态

- **已完成**：规范 `AgentEvent`（含 context-usage / tool locations）与客户端单一路径消费；
  `decideApproval` 收口到 `agent-protocol`、agentd gate 侧求值；审批/追问票据携带规范事件；
  compute `agent_runtime → agent_step` 与工具模块拆分（registry + 知识/记忆/可见性）；
  agentd 目标查询/任务/事件、`/goose/permissions/reset` 唯一写口；TurnEngine 从 LangGraph 模块拆出；
  checkpoint 只保留工作流状态通道；单轮运行拒绝 `command`；agentd 显式模块装配与校验；
  客户端移除全部 `@agentclientprotocol/sdk` 依赖与 ACP 回退解析；`features/agent/acp` 收敛为
  `features/agent/backends/local`；移除导入期 `bindGoalResume` 副作用；Rust 工具文件拆出
  `tools_state`（goal/tasks）与 `tools_agents`（子任务）；service agent 拆出 `projection`；
  cloud 编排 custom status 改为结构化 JSON `{progress, approval}`（旧审批 marker 只保留读取兼容）；
  自动化目录/命令授权判定上提到 `agent-protocol/policy` 并由宿主 gate 按约束求值；
  GoalSpec 支持 `instructions`，目标自驱轮次继承会话 policy；自动化目标段改由 agentd goal loop
  驱动（首轮前台建立会话/约束，后续宿主规划/任务/审计），不再解析 GOAL_DONE/GOAL_CONTINUE；
  客户端 v1 `GOAL_DONE/GOAL_CONTINUE` 推进与续跑指令死代码已删除；
  生产单轮运行直接走 TurnEngine（会话绑定落 `thread_session_state`，不再为每轮写 checkpoint）；
  `@cogito/agent-protocol/backend` 提供统一 AgentBackend/Thread/Turn/Gate 契约，客户端委派改为
  cloud backend 适配器并消费规范快照；云端 service 新增 `/agent/threads`、`/agent/threads/:id`、
  `/agent/threads/:id/gates/:gateID` 规范投影；backend 管理面可查看并审批待决 gate；
  后台回合不再使用 localStorage running 镜像与 Rust `agentTurn:*` 事件环/命令，
  刷新时从 agentd `GET /runs/active` 与事件日志恢复；
  客户端 `features/agent/local` 与委派/云后端模块收进 `features/agent/backends/{local,cloud}`，
  agent 域 Tauri 调用集中到 `features/agent/transport/tauri`；运行态/回合注册与后台回合
  收进 `features/agent/run`，子代理入口收进 `features/agent/subagent`；
  原 `features/agent/port` 目录解散：会话端口/历史进入 `features/agent/session`，chat model 适配进入
  `features/agent/run/model`，agentd 传输进入 `features/agent/transport`，目标接口进入 `goal/port`；
  提示词/场景与模型能力/偏好/思考配置进入 `context`（`context/model`），模型显示与网关标签进入 `present`；
  子代理台账、并发/深度/摘要限额与子会话 run 全部下沉 agentd `/subagents`（`/run` 由宿主
  claim/execute 并回填结果，渲染进程只建本地会话行、订阅事件并回填兜底），Rust 旧任务板已删除，
  工具仅保留描述/校验并经宿主台账读写；新增 LangGraph 外层计划人工闸门 `PlanGateWorkflow`
  （`interrupt()` + `Command(resume)`，SqliteSaver 持久化）及 `/workflows/plan-gate` 路由，
  客户端「开始执行计划」经 `approvePlanExecution` 走闸门并落批准 checkpoint；
  Rust `utils/agentd` 拆出 `handshake` 子模块，桥工具 `tools.rs` 拆出 `tools_browser` 与
  `tools_terminal`，`utils/terminal` 拆出 `font`、`session`（PTY 生命周期/回滚缓冲/读线程）与
  `reaper`（闲置会话回收）子模块，`utils/agent_cache` 拆出 `prune` 子模块，
  并修复拆分遗留的测试编译问题；
  naming 基线收紧到 605；`layers.baseline.json` 已清理迁移后失效的 agent 存量条目
  （仅剩非本批次的 `stores/spaces.ts -> views/knowledge` WIP 违规）。
- **浏览器 worker 外移已完成**：`playwright-core` 与 `read/act/wait` 实现移入独立
  `@cogito/browser-worker` SEA 侧车（`apps/browser-worker`），agentd 只经 stdin/stdout JSON 行
  RPC 转发（`GET /browser/status`、`POST /browser/call` 形状不变），bundle 不再含 Playwright；
  侧车由 `build:sidecars` 构建并加入 Tauri `externalBin`。
