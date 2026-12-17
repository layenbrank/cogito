# agentd 企业级架构：决策与候选项

> 起因：`apps/agentd` 的 `agent-server.ts` 1541 行（`createAgentServer` 单函数 1347 行、
> `mount()` 583 行 / 40 条路由），22 处进程内可变状态有 3 处只增不减，9 种错误体，
> 6 处 handler 的 Promise 未被捕获（叠加 `unhandledRejection → shutdown(1)` 会关掉整个 sidecar）。
> 完整调研证据（行号）见 `/memories/session/plan.md`。

本文件记录**实施过程中做出的决策**，以及被放弃的候选项与理由。新决策只追加，不改写历史。

## D1 改造方式：一次性重写目录（用户决策）

- **选定**：按六边形分层重写目录（`bootstrap / http / application / domain / infrastructure`），
  在同一分支内一次性成型，Phase 0–3 结束才合并。
- 候选项：① 渐进绞杀（按 router 逐个搬）；② 只修正确性不动结构；③ 一次性重写。
- 理由：用户选择 ③。为控制风险，附加约束「每个 Phase 结束必须 type-check + 全量单测 + lint 全绿」，
  否则「一次性」会退化成长期不可用的主干。
- 状态：执行中。

## D2 依赖策略：zod + pino（用户决策）

- **选定**：`zod`（走 pnpm catalog `^4.1.5`，仓库统一版本）只用于 HTTP 边界；`pino` 只用于日志。
  `node:sqlite` 不引 ORM。
- 候选项：① 全手写（与仓库 no-langchain 的自持取向一致）；② zod + pino；③ 只 pino。
- 理由：用户选择 ②。zod 解决「40 条路由只有 1 条校验」的现实问题；pino 解决「没有级别、
  无法统一注入 threadID/runID」。
- **已验收的构建风险**：`rolldown` 能把 pino 打成单文件（126.7 kB，node 运行 exit 0），
  真实入口 `pnpm build` 3.5 MB，`node dist/main.cjs --version` → `0.0.0-dev`。
- 状态：依赖已装、骨架已用、接线在 Phase 3。

## D3 错误契约：直接换新信封（用户决策）

- **选定**：`{ error: { code, message, details? } }`，`code` 取值见 `src/domain/errors.ts` 的 `ERROR_CODES`；
  `code → HTTP status` 由 `STATUS_BY_CODE` 唯一决定。client / extension 同批改，不留兼容层。
- 候选项：① 统一但保留旧字段；② 直接换（两个 app 同批改）；③ 只统一内部构造、对外不变。
- 理由：用户选择 ②。
- **实施顺序修正**：切换点从 Phase 0 **挪到 Phase 2**。若 Phase 0 就换，旧 40 条路由与 12 个
  HTTP 测试会立刻变红，违反「每阶段全绿」。Phase 0 只新增信封与 DTO，不动旧路由输出。
- 状态：信封与 DTO 已就绪；切换待 Phase 2。

## D4 优先级：正确性优先（用户决策）

- **选定**：先修三条高危（租约 TOCTOU / 事件降级谎报 / 未捕获 Promise）+ 内存无界增长，
  再做结构性搬迁。
- 候选项：① 正确性优先；② 结构优先；③ 并行。
- 理由：用户选择 ①。并且这三处都能用「可失败的测试」当天验收，不依赖目录搬迁。
- 状态：执行中（Phase 4 前移）。

## D5 帧类型不进 `domain/`（自选）

- **选定**：不把 `AgentdRunFrame` / `AgentdGoalPayload` 复制进 agentd 的 `domain/contracts`。
  唯一事实源是 `@cogito/agent-runtime/agentd/runs`（client / extension 共用，agentd 是**产出方**）。
  agentd 真正拥有的是 **HTTP DTO**（请求形状），放 `src/http/dto/`。
- 候选项：① 复制进 domain（计划初稿）；② 不回写，只补 HTTP DTO。
- 理由：复制会让「帧形状」存在两份实现，且没有编译期同步机制 —— 这正是本次要消除的问题。
- 状态：已生效（Phase 0 已按此实施）。

## D6 租约：`claim()` 同步原子，takeover 返回被替换者（自选）

- **选定**：新增 `application/runs/run-registry.ts`，把「判定 + 登记」合成**一个同步方法**
  （中间无 `await`）。`claim()` 返回 `{ ok, lease }` / `{ ok:false, reason:'busy', holder }`；
  `takeover` 或同 clientID 的 supersede 返回 `replaced`，由调用方负责 abort 旧控制器。
- 候选项：① 保留 `canTakeWriterLease` + 事后 `activeRuns.set`（现状，有 TOCTOU）；
  ② 用 async 锁（`p-queue` 之类）串行化请求；③ 同步原子 claim。
- 理由：租约的本质是内存判定，不需要 await 就不该有 await 窗口；③ 零依赖、可单测
  （同一 tick 两次 claim，第二次必须 `busy`）。② 会引入队列与新的排队语义（用户看不到「排队中」）。
- 状态：已实现（见 `src/application/runs/run-registry.ts`）。

## D7 `unhandledRejection` 策略（自选）

- **选定**：保留进程级快速失败（`AGENTD_FATAL`），但**让每个 HTTP handler 都不再产生未捕获
  Promise**（`asyncHandler` 包装 + 内部 try/catch）。这样「handler 抛错」变成 500 而不是关停进程；
  真正的进程级损坏（DB 损坏、事件循环崩）仍快速失败。
- 候选项：① 保留快速失败 + handler 全覆盖（选定）；② 全局降级为 warn；③ 加开关
  `AGENTD_FATAL_ON_UNHANDLED`。
- 理由：② 会把「DB 损坏」这类必须重启的错误藏起来；③ 增加一个没人会改的配置项。
- 状态：**已实现**（Phase 4c）。三件套：`http/middleware/async-handler.ts`（同步+异步抛出都进 `next`）、
  `http/middleware/background.ts`（202 之后的工作失败只记一次 warn）、
  `http/middleware/error-handler.ts`（唯一异常→HTTP 出口，注册在 `createApp` 末尾）。
  `/runs` 额外修了「claim 之后 `normalizeRunInput` 抛异常 → 租约泄漏」：用 `started` 标记归还。

## D8 事件缺口语义：三态 + `sync.degraded`（自选）

- **选定**：`EventHub` 暴露三态 `complete | gap | degraded`；
  `durable=false`（写库失败降级内存）时 `sync` 帧带 `truncated: true, degraded: true`。
  保持 `truncated` 字段名不变（客户端已在用），新增 `degraded` 表示「不是被裁剪，而是持久化坏了」。
- 候选项：① 只修 `truncated` 的取值（客户端无法区分「淘汰」与「坏库」）；② 新增 `degraded`（选定）；
  ③ 换新字段名（破坏现有客户端）。
- 理由：两种缺口的恢复动作不同 —— 淘汰可以补历史（`/replay`），坏库补历史也没用；
  用同一字段表达会让客户端做错决定。
- 状态：**已实现**（Phase 4b）。`ReplayResult.degraded` → `sync` 帧 → `agent-runtime` 的
  `parseRunFrame` / `TurnSyncInfo` 全链透传；测试覆盖 hub 级（坏 store：`truncated && degraded`）
  与 HTTP 级（`sync` 帧的 `"degraded":true`）。未做「三态枚举」：布尔对已经足够，
  多加一个枚举会让老客户端解析失败。

## D9 内存上限：Map 插入序 LRU（自选）

- **选定**：`runRevisions`、`hardenedSessions`、`graph.sessionThreads` 统一用「Map 插入序 + 超限删最早」
  的手写 LRU，上限常量集中在各自模块；线程淘汰时顺带 `forget(threadID)`。
- 候选项：① 引入 `lru-cache` 依赖；② 手写 Map LRU（选定）；③ 定时全量清扫。
- 理由：三处结构都是「字符串键 → 小对象」，手写 20 行即可；③ 在两次清扫之间仍会无界增长。
- 状态：**已实现**（Phase 4d）。统一到 `src/infrastructure/bounded.ts`
  （`createBoundedMap` / `createBoundedKeySet`），`run-registry` 的 revision LRU 也改成复用
  同一实现，删掉了第二份手写淘汰逻辑。`graph.ts` 的 `MAX_TRACKED_SESSIONS = 5000`。

## D11 多语句写一律进事务（自选）

- **选定**：新增 `infrastructure/db/transaction.ts` 的 `withTransaction(db, work)`（`BEGIN IMMEDIATE`），
  `GoalStore.start`（upsert + 整份替换任务）、`setTasks`、`clear`（三张表）全部包起来；
  任务写入提成私有 `writeTasks`，避免 `withTransaction` 嵌套（SQLite 不支持）。
- 候选项：① 不管（留下「目标在、任务空」的半份状态，驱动循环会永远停在第 0 轮）；
  ② 给 `node:sqlite` 套 ORM/query builder 的事务 API；③ 手写 `withTransaction`（选定）。
- 理由：③ 只依赖 `AgentdDb.exec`，无新依赖；② 与 D10「不引 ORM」冲突。
- 状态：**已实现**（Phase 4e）。测试用「第二条任务 `title: null` 违反 NOT NULL」造中途失败，
  断言 upsert 也一起回滚。

## D12 schema 自检到列级（自选）

- **选定**：`db.ts` 自检从「对象名存在」扩到「列存在」——从建库脚本解析每张表的列清单，
  与 `PRAGMA table_info` 比对，缺列同样触发「隔离 + 整份重建」。
- 候选项：① 只查对象名（现状，加列的旧库会被放行 → 运行期 `no such column`）；
  ② 查列名（选定）；③ 记录 schema 指纹（hash）比对。
- 理由：仓库约定「不写升级迁移，改完直接重置库」，所以「旧库 + 新脚本」只有启动自检能发现。
  ③ 更严格但会把「加了可空列」也判成不兼容，而这类改动其实可以共存。
- 状态：**已实现**（Phase 4f）。测试构造「对象名齐全但 `run_events` 少 `run_id`」的旧库，
  断言隔离重建且旧行不保留。

## D10 不做的事（明确排除）
| 候选项 | 不做的理由 |
| --- | --- |
| DI 框架（tsyringe / inversify） | 组合根显式 `new` 已足够，框架会让启动顺序更难追踪 |
| CQRS / 事件溯源 | agentd 是本地单进程 sidecar，事件日志只为「补发」，不是写模型 |
| `node:sqlite` 挪 worker_threads | 仓储层要全异步化，与 Phase 1 冲突；先做「定时批量裁剪 + 查询上限」 |
| ORM（drizzle / prisma） | 建库脚本是唯一 schema 真源，ORM 会引入第二份 |

## 执行顺序（与计划文件的差异）

计划原顺序是 Phase 0 → 1 → 2 → 3 → 4 → 5。**实际执行把 Phase 4 前移到 Phase 1 之前**：
三条高危的修复不依赖目录搬迁，而目录搬迁的回归风险最高。Phase 1–3 的搬迁会在
`run-registry`（已作为 Phase 1 的第一个服务落地）之后继续。

Phase 4 的实际落地顺序（每个都有「先红后绿」的测试）：

| 子阶段 | 内容 | 验证 |
| --- | --- | --- |
| 4a | `RunRegistry` 同步 claim（TOCTOU） | 并发两请求 → `[202, 409]` |
| 4b | 事件缺口 `degraded` 三态 | 坏 store → `truncated && degraded`；`sync` 帧带字段 |
| 4c | `asyncHandler` / `runInBackground` / `error-handler` | 中间件单测 19 条 + `/runs` 租约归还 |
| 4d | 有界集合 | `bounded.test.ts` + `run-registry` 复用后仍绿 |
| 4e | `withTransaction` | `goal-store` 中途失败 → 整份回滚 |
| 4f | schema 列级自检 | 缺列旧库 → 隔离重建 |

## Phase 1 进度（application 层）

按「可从 HTTP 里剥离、且行为不变」的顺序推进，每步都跑全量测试：

| 服务 | 状态 | 落点 |
| --- | --- | --- |
| 租约 + 轮次号 | 完成 | `application/runs/run-registry.ts` |
| 线程登记（含淘汰 / 满则 429） | 完成 | `application/threads/thread-registry.ts` |
| 轮次编排（收尾时序 + claim/normalize/preempt/cancel） | 完成 | `application/runs/run-service.ts` |
| 闸门公共核（审批 + 追问） | 完成 | `application/gates/gate-table.ts` |
| SSE 连接登记 | 完成 | `application/events/sse-connections.ts` |
| 事件流连接编排（订阅/补发/sync/实时） | 完成 | `application/events/event-stream.ts` |
| 补历史编排 | 完成 | `application/events/replay-service.ts` |
| 目标轮次 | 完成 | `application/goal/goal-turn.ts` |
| 关停顺序 | 完成 | `bootstrap/lifecycle.ts` |

`agent-server.ts` 从 1541 → 581 行，**只剩装配 + 目标轮次**；19 条路由分成 7 个文件：

| 路由文件 | 覆盖 |
| --- | --- |
| `http/routes/threads.ts` | `POST /threads`、`GET /threads/:id`、`/state` |
| `http/routes/runs.ts` | `POST /runs`、`/runs/stream`、`/cancel`、`/replay` |
| `http/routes/events.ts` | `GET /threads/:id/events`（SSE 准备） |
| `http/routes/gates.ts` | 审批 / 追问的读写回执 |
| `http/routes/goal.ts` | 目标的读写与状态迁移 |
| `http/routes/goose.ts` | goose 管理面（白名单透传 + 校验） |
| `http/sse.ts` | SSE 写帧的唯一实现 |

**为什么要一个一个搬而不是整目录重写**：`agent-server.ts` 里 40 条路由的回归面太大，
一次性搬迁的失败无法定位到具体语义。逐个服务抽取时每一步都能保持全绿（当前 43 files / 254 tests）。

## D14 路由层用「每模块自带最小依赖接口」，不建统一 RouteContext（自选）

- **选定**：每个 `http/routes/*.ts` 自己声明 `XxxRouteDeps`（只含它用到的那几项），
  由 `agent-server.ts` 在挂载时把已有能力传进去。
- 候选项：① 一个大的 `RouteContext`（40+ 字段）包住所有能力；② 每模块自带最小接口（选定）；
  ③ 把能力塞进 `req.app.locals`。
- 理由：① 会让每个路由文件都「看起来能用所有东西」，接口隔离失效，测试时也要造 40 个桩；
  ③ 是隐式依赖，类型检查帮不上。② 的代价是多写几个 interface，换来「依赖一眼可见」。
- 状态：**已实现**（7 个路由文件，均无跨模块循环依赖）。

## D15 错误信封切换从路由拆分里**拆出来**（修订 D3 的执行时机）

- **背景**：D3 决定「直接换新信封」（`{ error: { code, message } }`）。实际执行时发现：切换会同时
  影响 19 条路由的显式回包、约 30 处测试断言（`body.error === 'writer_lease_held'` 之类）与
  两个前端 app 的解析。
- **选定**：**分两批**。第一批（已完成）建立唯一出口 `createErrorHandler` 并让未捕获异常走新信封；
  第二批单独做「显式回包改抛 `ApiError`」，同一批改测试与前端。
- 候选项：① 与路由拆分同批做（失败无法归因是「搬迁」还是「信封」）；② 分两批（选定）；
  ③ 长期并存两种信封（违反 D3 初意，且客户端要同时认两种）。
- 理由：路由拆分本身已有 254 条测试作为安全网；把信封一起换，一次失败会同时指向两种原因。
  分批后每批都可独立回滚。
- 状态：**两批都已完成**（第二批见下）。实现方式不是「路由抛异常」，而是新增
  `http/errors.ts` 的 `sendError(res, code, message, details?)`：状态码由 `STATUS_BY_CODE` 决定，
  信封与兜底中间件共用 `toErrorResponse` —— 显式路径与未捕获路径不可能出现两种形状。
  同批把 `ERROR_CODES` 从 19 扩到 62（含 `validation.ts` 的全部校验码），
  `ValidationFailure.code` 与 `NormalizedRun.code` 都收敛为 `ErrorCode`，
  「加一条校验规则 / 加一条路由」不再可能造出客户端不认识的码。

### 剩余工作（交接，按顺序）

1. ~~**目标轮次抽离**~~：**已完成** —— `application/goal/goal-turn.ts`（`createGoalTurn`），
   `agent-server.ts` 现在 518 行（起始 1541），只剩依赖装配 + 7 个 router 挂载。
   同批加了 `goal-turn.test.ts` 5 条（拿不到租约必须按「取消」返回、payload 带 `smart_approve`、
   每轮新 runID）。
2. **真进程 e2e**：`scripts/e2e.ts` 扩成 health → threads → runs → events → approvals → goal
   的完整链路，外加 3 条错误路径。**装配完整性已经用 `src/http/contract.test.ts` 覆盖**
   （23 个端点逐个请求，错误码只要不是 `not_found` 就算挂上；另有对照用例证明断言有区分力），
   但 **CORS 预检与 SSE 断连只能在真进程里验**（见 `docs/decisions/agent-r5-hardening.md`）。
3. **前端错误解析**（可选）：`packages/agent-runtime/src/agentd/turn.ts:609` 用
   `detail.includes('writer_lease_held')`，对两种信封都容错；若要按 `code` 结构化分支，
   在那一处改成解析 `error.code` 即可。

## D17 装配完整性用契约测试兜，真进程 e2e 只验「进程级」行为（自选）

- **背景**：19 条路由拆成 7 个文件后，最易犯的错是「某个 `mountXxxRoutes` 忘了调用」——
  表现为整块功能 404，而各 router 的单测全绿（它们直接构造 router）。
- **选定**：`src/http/contract.test.ts` 一次性请求**全部 23 个端点**，断言错误码
  ≠ `not_found`（依赖未装配时是 `*_unavailable` / 业务码，两者都说明「路由在」）；
  另加一条对照用例打不存在的路径，证明这个断言有区分力。
- 候选项：① 全靠真进程 e2e（慢、要 goose、CI 里跑不动）；② 全靠单测（抓不到「忘挂载」）；
  ③ 契约测试 + 真进程只验进程级行为（选定）。
- 理由：装配是**结构问题**，单进程内就能判定；真进程只该用来验「Node 单测复现不出来的
  事故」（CORS 预检、SSE 断连、SEA 打包后 pino/zod 能否加载）。
- 状态：**已实现**（3 条用例，45 files / 262 tests 全绿）。

## D16 不新建 `bootstrap/container.ts`（自选，明确不做）

- **背景**：原计划把装配搬进 `bootstrap/container.ts`，并删除 `agent-server.ts`。
- **选定**：**不做**。`main.ts` 本身就是显式组合根（一路 `new` 到底、无反射、无隐式查找），
  只把「逆序关停」抽成 `bootstrap/lifecycle.ts`；`agent-server.ts` 保留为「路由装配器 + 目标轮次」。
- 候选项：① 新建 container 并删除 agent-server（形式上的分层）；② 保留 main.ts 作为组合根（选定）。
- 理由：container 只是把同一段 `new` 挪到另一个文件，却会让「启动顺序」多跳一层；而
  `agent-server.ts` 已从 1541 行降到 581 行、不再持有租约/轮次/事件语义，继续拆只是搬文件。
  这与「该用模式才用，不要设计过度」一致。
- 状态：已完成（`bootstrap/lifecycle.ts` + 3 条测试：逆序、失败不阻断、清表）。

## D13 闸门合核：抽公共核，保留两个 hub（修订旧决策）

- **背景**：`elicitations.ts` 文件头原先写着「与 `approvals.ts` 分开而不是合并」，理由是对“默认结局”
  不同（`cancelled` vs `decline`）。但实际重复的是 waiters / 定时器 / 越权校验 / 广播 ——
  而 bug 恰恰会藏在这些样板里（比如定时器 `unref`、越权该回 `not_found` 而不是「存在但越权」）。
- **选定**：抽 `application/gates/gate-table.ts`（泛型 `TTicket` / `TChoice`），
  两个 hub 只描述「自己那种回执」；公开 API 一字不改（`ask/settle/settleFor/pending/...`）。
- 候选项：① 合并成一个 `gateHub` 带 `kind` 参数（会迫使每个调用点先判断“这是哪种”，
  并且把两种默认值塞进同一个签名）；② 保持两份实现（样板 bug 会单边修复）；③ 抽公共核（选定）。
- 理由：③ 把「机制」与「语义」分开——机制只有一份（一处修、两处受益），语义仍由各自 hub 表达。
- 状态：**已实现**（`gate-table.test.ts` 7 条：超时 fail-closed、越权 `not_found`、不在可选集
  合内 `invalid_option`、只结自己线程、开/结案各广播一次）。

## D18 去掉 `create*` 命名：能用 class 就用 class（自选）

- **背景**：规范禁「泛化 `create`」（`.cursor/skills/coding-conventions`）。agentd 里有 33 个
  `createXxx` 标识符，但性质完全不同，不能一把改：
  | 类别 | 例子 | 处理 |
  | --- | --- | --- |
  | 带状态的对象工厂 | `createBoundedMap`、`createLifecycle` | **改 class**（构造器就是最具体的创建动作） |
  | DB 行 / JSON 字段 | `created_at`、`createdAt`、`created` | **不动**（线格式契约） |
  | 外部 SDK 名字 | `createExpressServer`（仅注释里出现） | **不动** |
  | 测试辅助 | `createThread`、`createHarness`、`createStore` | 待改（与仓库既有的 `toRes` / `toDeps` 风格对齐） |
- **选定**：**class 化**，不做「改名为 `openXxx` / `buildXxx`」。
- 候选项：① 换成具体动词（`openRunRegistry`？语义造作，且 `const runRegistry = runRegistry()`
  会与局部变量同名触发 TDZ）；② class 化（选定）；③ 保留 `create`（违反规范）。
- 理由：仓库里 `GoalStore` / `GateStore` 本来就是 class —— 统一 class 才是「同概念用词一致」；
  且 class 让 `new` 成为唯一创建动作，命名与职责天然对齐（导出名 = 文件名 = 职责）。
- 已完成（本次）：`BoundedMap`、`BoundedKeySet`、`Lifecycle`（调用点与测试同步切换，
  45 files / 262 tests 全绿）。
- **待改清单**（按工作量从小到大，均为「interface + 工厂」→ class，调用点 `createXxx(...)` → `new Xxx(...)`）：
  1. `createThreadRegistry` → `ThreadRegistry`（7 个方法）
  2. `createRunRegistry` → `RunRegistry`（15 个方法）
  3. `createGateTable` → `GateTable`（9 个方法，泛型类）
  4. `createEventStream` → `EventStream`、`createSSEConnections` → `SSEConnections`
  5. `createReplayService` → `ReplayService`、`createRunService` → `RunService`、`createGoalTurn` → `GoalTurn`
  6. `createEventHub` → `EventHub`、`createApprovalHub` → `ApprovalHub`、`createElicitationHub` → `ElicitationHub`
  7. `createGateStore` → `GateStore`、`createRunEventStore` → `RunEventStore`、`createSessionRegistry` → `SessionRegistry`
  8. `createGooseSupervisor` → `GooseSupervisor`、`createSqliteSaver` → `SqliteSaver`
  9. `createGoalLoop` → `GoalLoop`、`createObservability` → `Observability`
  10. `createLogger` → `childLogger(bindings)`（pino 的 child 语义，不必 class）
  11. `createGooseGraph` → `compileGooseGraph`（LangGraph 的 `compile` 术语，不必 class）
  12. `createErrorHandler` → `errorHandler(logger)`（Express 中间件工厂，不必 class）
  13. `createApp` → `httpApp()`、`createAgentServer` → `AgentServer`（class，`mount()` 仍在）
- 顺序建议：每次只改一个模块并跑全量；`interface` 与 class 同名时删掉 interface（实例类型用类名），
  避免出现两份形状定义。

### D18 执行进度

已完成（每步 `pnpm type-check` + `pnpm lint` + `pnpm vitest run` 全绿，最终 **46 files / 273 tests**）：

| # | 符号 | 结果 |
| --- | --- | --- |
| 1 | `createThreadRegistry` | ✅ `class ThreadRegistry`（`evictOldestIdle` 转 private 方法，`toReadThreadID` 提到模块级） |
| 2 | `createRunRegistry` | ✅ `class RunRegistry`（`isStale` 转 private 方法，`maxRevisions` 不进字段） |
| 3 | `createGateTable` | ✅ `class GateTable<TTicket, TChoice>`（`notifyOpened`/`notifySettled`/`persist`/`finish` 转 private；Promise executor 用 `function (this: GateTable<...>, resolve).bind(this)`） |
| 4 | `createEventStream` / `createSSEConnections` | ✅ `class EventStream` / `class SSEConnections` |
| 10 | `createLogger` | ✅ `childLogger(bindings)`（导出名也改掉，不再留 `createLogger` 别名） |
| 11 | `createGooseGraph` | ✅ `compileGooseGraph` |
| 12 | `createErrorHandler` | ✅ `errorHandler(logger)` |
| 13 | `createApp` | ✅ `httpApp(deps)`；`createAgentServer` → `assembleAgentServer(options)`（见下） |

**状态：D18 清单已全部清零。** 复核命令：

```powershell
Select-String -Path src\*.ts,src\**\*.ts -Pattern '\bcreate[A-Z]\w*' -AllMatches |
  ForEach-Object { $_.Matches.Value } | Group-Object | Sort-Object Count -Descending
```

现在只剩三类，都是 D18 明确**不动**的：`createdAt` / `created_at` / `created`（线格式字段）、
`createExpressServer`（注释里的外部 SDK 名）。

第二批完成的模块（每步 type-check + lint + 全量测试）：

| 符号 | 结果 |
| --- | --- |
| `createSessionRegistry` / `createGateStore` / `createRunEventStore` | `class SessionRegistry` / `class GateStore` / `class RunEventStore` |
| `createEventHub` / `createApprovalHub` / `createElicitationHub` | `class EventHub` / `class ApprovalHub` / `class ElicitationHub` |
| `createReplayService` / `createRunService` / `createGoalTurn` | `class ReplayService` / `class RunService` / `class GoalTurn` |
| `createSqliteSaver` | 删除（`class SqliteSaver` 已存在，工厂只是 `new` 的薄壳） |
| `createGooseSupervisor` | `class GooseSupervisor`（字段 `activeClient`，公开方法仍是 `client()`——同名会撞车） |
| `createLineSplitter` | `class LineSplitter` |
| `createGoalLoop` | `class GoalLoop` |
| `createMetrics` / `createObservability` | `class Metrics` / `class Observability` |
| 测试辅助 `createThread` / `createHarness` / `createStore` | `postThread` / `startHarness` / `openTestStore`（按实际动作命名，不是机械换词） |

### D18-补充：`AgentServer` 为什么走「具体动词」而不是 class（自选，修订原表第 13 项）

原表把 `createAgentServer` 也列进 class 化，实际做下来改了主意，理由如下：

- 它的 15 个装配期局部量（`runRegistry` / `threads` / `runService` / `goalTurn` / `goalLoop` /
  `eventStream` / `connections` / `approvals` / …）**只被同一次装配里的闭包引用**，没有任何一个
  需要跨越多次实例化；class 化要把它们全抬成 `private readonly` 字段，再把 15 个内部函数抬成方法、
  几百处引用加 `this.` —— 换来的是「同类代码长得像 class」，不是「更好的边界」。
- `new AgentServer()` 的语义暗示「可以造多个」，实际它是**一次性装配**（内部还持有单例形状的
  `ThreadRegistry` / `RunRegistry`）；用工厂更能表达「这里只有一个」。
- `assembleAgentServer` 是**具体动词**（装配但不启动 `start()` 那是 `main.ts` 的事），
  满足「不使用泛化 `create`」这条真正的诉求。

候选项：① `class AgentServer`（原计划，因上述两条放弃）；② `assembleAgentServer`（选定）；
③ 保留 `createAgentServer`（违反规范）。**如果后续要支持「一个进程里跑多个 agentd 实例」，
再回到 ①，那时字段化才有收益。**


**踩到的坑（后续批量改必须注意）**

- 本工作区 `vscode_renameSymbol` **跨文件不可靠**（只改了定义文件里的两处，导入与调用点全留旧名）。
  批量改名一律用脚本按「标识符边界」替换，脚本放 agent 缓存目录，提交前删除。
- 多行 `import {` 列表里的名字**不能**按行首 `import` 判断：应整文件按 token 替换，
  再对 `import`/`export` 行只换名、其它位置加 `new`。
- `ReturnType<typeof createX>` 类写法要单独处理（class 化后直接写类名即可，`typeof createX` 非法）。
- 局部变量与类同名会触发 TDZ（`const SSEConnections = new SSEConnections()`）→
  变量起名不要与类型的唯一职责名撞车（已改为 `const connections`）。

## 对话链路与模式表现的测试覆盖（自选）

**范围**：无法操作 UI / 无真 goose，用「真 HTTP + 真 SQLite + 真闸门 + 真事件流 + stub 图」跑
`src/conversation.test.ts`；模式下发用 `src/graph-session.test.ts` 的假 supervisor 覆盖。
每轮验证：`pnpm type-check` + `pnpm lint` + `pnpm vitest run` → **46 files / 285 tests**。

新增 12 个用例（此前 273）：

| 场景 | 断言的关键语义 |
| --- | --- |
| 同一线程连跑两轮 | 第二轮 `revision=2` 且能跑 → 收尾真的释放了租约（不会自锁成 409） |
| 图抛错 | 终态 `status:'error'`，同一线程**可立即重跑**（失败不能把线程锁死） |
| 同一线程换 mode | 第二轮图拿到新档位（`approve` → `smart_approve`），不缓存旧值 |
| 取消时未决审批 | 图收到 fallback `null`（fail-closed，绝不默认放行），票据表清空 |
| SSE `/events?after=0` | 先补发历史（含 `settled`）→ 再发 `sync`，且 `sync` 带 `lastSeq` |
| `?after=not-a-number` | 400 `after_invalid`（不会开成一条挂住的连接） |
| `/runs/stream` 图报错 | 发 `event: error` + `event: end{status:'error'}`，不挂住 |
| 客户端断连 | 服务端 `res.on('close')` → 中止该轮（ACP cancel 真的发出）+ 终态落地 |
| 10 并发同线程 | 恰好 1 个 202、9 个 409 `writer_lease_held`（`claim()` 原子性在真实 HTTP 下成立） |
| mode 下发（3 条） | 走 `session/set_config_option{configId:'mode'}`；不传则不下发；复用会话换档会重新下发 |

**结论**：生产代码未发现缺陷 —— 上述并发、失败、断连、闸门兜底、模式切换路径行为都符合设计。
过程中修掉的两处是测试自身问题：① 断言错误码写成 `input_invalid`，实际是更精确的
`after_invalid`；② 一个 generator 只 `throw` 不 `yield`（`require-yield`）。

**仍未覆盖（环境限制，非遗漏）**：真 goose 进程协议（`goose/*.test.ts` 守形状）、
真 LangGraph + SqliteSaver 的多轮 checkpoint 合并、UI 内的模式切换交互。




## D19 构建换成 Vite 8 + `@/*` 别名（用户决策）

- **背景**：`rolldown.config.ts` 只能手写 `resolve.alias`，而 `tsconfig` 的 `paths` 不参与打包；
  agentd 又没有 vite/vitest 配置，`vitest.workspace.ts` 的 `**/*/vite.config.{ts,mts}` 匹配不到它 ——
  别名要在「tsc / 打包 / 单测」三处各写一遍，且随时可能漂移。同时仓库其它 app 早已统一 Vite。
- **选定**：`vite.config.ts`（Vite 8，底层就是 Rolldown）+ `tsconfig.paths` 一处声明
  `@/* → src/*`，`resolve.tsconfigPaths: true` 让打包与 vitest 都读同一份；`src/**` 的存量相对导入
  一次性改写成 `@/...`。
- 候选项：① 只给 rolldown 加 `resolve.alias`（别名仍要写两份）；② 换 Vite 但保留相对导入；
  ③ 换 Vite + 全量改写（选定）。
- **必须先验证的三条 SEA 约束**（迁移前已用产物实测）：
  1. `ssr.noExternal: true` —— 否则依赖被外部化成 `require('playwright-core')`，SEA 里没有
     `node_modules`，启动即崩；
  2. `format: 'cjs'` + `codeSplitting: false` —— SEA 只注入单个 `main.cjs`；
  3. `inlinePlaywrightJson()` 插件原样可用（该插件现已随 Playwright 外移到 `apps/browser-worker/vite.config.ts`）：Vite 的 SSR transform 阶段同样对 `playwright-core`
     生效，产物里只剩 `lib` / `bin` / `.local-browsers` / `cli.js` 四处**故意不动**的 join。
- **实测对比**（同一台机器，同一入口）：rolldown 1.23 s / 10,208.77 kB；Vite 1.21 s / 10,192.07 kB。
  两者 `node dist/main.cjs --version`、真进程 `AGENTD_READY` + `/health`、`--experimental-sea-config`
  出 blob 全部通过，故换构建不改变运行时行为。
- **边界**：`scripts/*.ts`（`node --experimental-strip-types` 直跑）**不受别名影响** —— Node 不认识
  `@/`，跨这一层仍写相对路径（现只有 `migrate-fresh.ts` 引 `../src/db.ts`，而 `db.ts` 只依赖
  node 内建，安全）。`scripts/build-sea.ts` 的 bundle 步骤改为 `vite build`。
- 状态：**已完成**（type-check + lint + 50 files / 303 tests + 产物冒烟全绿）。
