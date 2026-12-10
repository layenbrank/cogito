# ADR：一份任务状态（todo / plan / 目标）

- 状态：已采纳（2026-12-10）
- 影响范围：`apps/agentd/src/{task-store.ts,http/routes/tasks.ts,graph.ts,agent-server.ts,main.ts}`、
  `apps/client/src-tauri/crates/core/src/tools/tasks.rs`、
  `apps/client/src-tauri/src/bridge/app_tools.rs`、
  `packages/agent-protocol/src/policy/agent-tools.lock.json`
- 关联：[agent-edit-reliability.md](./agent-edit-reliability.md)、
  [agent-goal-mode.md](./agent-goal-mode.md)（本 ADR 不废除它，只改变「谁驱动循环」的后续方向）

## 1. 背景

当前任务状态有三份：

| 形态 | 存哪 | 谁读 |
| --- | --- | --- |
| 执行模式 | 无（模型只在正文里说） | — |
| 计划模式 | 客户端 `agent_plan` + Markdown 启发式解析 | 客户端渲染 |
| 目标模式 | agentd `goal_runs` / `goal_tasks` + 一次自由文本审计 | GoalLoop |

后果：模型每轮只看得到其中一份；用户看到的和模型看到的不一定是同一个东西；
长任务在会话压缩或换模式后容易丢清单。

## 2. 决策

**一个线程一份 `agent_task_state`，由工具写入，每轮随系统提示注入。**

- 表：`task_state(thread_id PK, payload JSON, updated_at)`（agentd 自有库，v1 脚本原地修改，启动自愈）；
- 形状：`{ objective, status(idle|running|done|blocked), todos[], plan{title,steps[]} }`；
- 写入：`cogito_todo_write` / `cogito_plan_write`（app → agentd `/threads/:id/tasks`），
  工具侧执行「读当前 → 合并 → 整份写回」，避免模型漏发另一类清单；
- 注入：`graph.ts` 在 `applySystemText` 前把渲染块追加到系统提示（`<task-state>` 围栏），
  状态变了哈希就变，前缀缓存自然失效并重发；
- 渲染上限：20 条 / 3000 字符，超出只报数量 —— 状态是提醒，不是第二份上下文。

### 2.1 为什么 effect 标成 `Read`

两个新工具只改 agentd 的任务状态，不触碰用户文件。标成 `Write` 会带来两个坏结果：
每次勾选待办都弹审批；计划模式（只读工具面）无法写计划。

## 3. 与目标模式的关系

`goal_runs` / `goal_tasks` **保留**为历史与审计（ADR agent-goal-mode 的完成信号与 6 态不变），
但后续的「续跑」不再由独立状态机猜测，而是读同一份 `task_state`：

- `status=running` 且存在未完成 todo → 可以续跑；
- `status=done` 或全部完成 → 不再续跑；
- 预算仍由 goal 记录，终止原因仍写 `termination_reason`。

本轮只落地状态与注入；GoalLoop 改读 `task_state` 是下一步（需要迁移 `plan` 的 Markdown 解析）。

## 4. 事件与接口

- `GET /threads/:id/tasks` → `{ state }`
- `POST /threads/:id/tasks`：`{action:'write', state}` / `{action:'clear'}`
- 新事件 kind `tasks`（客户端未知 kind 按 `ignored` 丢弃，旧客户端不受影响）

## 5. 后果

- 模型从下一轮起能看到目标/待办/计划；状态与用户看到的是同一份；
- 新增 2 个工具名，已同步锁表与标签；
- agentd 库结构变化：按仓库约定不写升级迁移，改的是 v1 脚本，旧库由 `openDb` 自检后隔离重建；
- 计划模式仍产出 Markdown，但工具写入的 plan 是结构化真源；后续把 `plan-draft` 降级为展示层。

## 6. 验证

- `apps/agentd/src/task-store.test.ts`（6 例：缺省补齐、非法状态拒绝、渲染、上限、clear、空状态不注入）
- `pnpm --filter @cogito/agentd type-check` + `unit`（299 例）
- `cargo test -p cogito-core --lib`（189 例）+ `cargo test -p cogito --lib bridge::app_tools`
- 客户端 `type-check` + agent 前端 682 例
