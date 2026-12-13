# ADR：`apps/service` 的分层重构路线图与质量门禁

- 状态：已采纳（2026-12-14）
- 背景：一次全仓级结构审查（不只是 diff）产出了四层目标架构与 B0–B10 批次，分批落地后需要把
  「以后靠什么防止退化」写下来，否则下一轮又会凭印象重开一遍讨论

## 1. 已完成批次

| 批次 | 做了什么 | 落点 |
| ---- | ---- | ---- |
| B0 | 门禁回绿 + 钉工具链（1.98）、CI 加 clippy 与 import 分组 | `rust-toolchain.toml`、`.github/workflows`、`scripts/imports.ts` |
| B1 | 机械减噪与命名（110 个函数 camelCase→snake）、新增流式/大响应专用出口 | `src/interceptors/stream.rs`、[response-shapes](./response-shapes.md) |
| B2 | 错误契约：`Exception` 装箱、`Exception::database` 唯一出口、`access_log` 收成结构体 | `filters/exception.rs`、`middlewares/access_log` |
| B3 | 启动期 schema 探针：实体声明与实际列对账，drift 逐表 ERROR + `/api/ready` 降级 | `src/bootstrap/schema.rs` |
| B3.5 | （插队）同 B3，走 `/api/ready` 非关键检查，不拒启 | 同上 |
| B4 | gateway 迁入 crate（catalog / lookup / persistence / usage） | `crates/gateway` |
| B5 | document 收口（asset / validation / persistence / blob / error） | `crates/document` |
| B6 | billing 词汇与状态机、订单与订阅行操作 | `crates/billing` |
| B7 | identity 收口（账号整行读写、`bind_membership`） | `crates/identity` |
| B8 | dict / console / exception / schedule 补数据访问层 | 各域 `repository.rs` + `error.rs` |
| B8b | 跨域单点读按归属收口、sso 连接行迁入 identity | `crates/identity/src/sso.rs` |
| B9 | 价目行操作与对账取数进 crate，payment 侧不再有 SQL | `crates/billing/src/{price_persistence,reconcile_source}.rs` |
| B10 | gateway 后台目录与用量/审计查询进 crate | `crates/gateway/src/admin.rs` |

结论：`apps/service/src/services` 里现在只剩**一处** `Entity::`（出站编排按 id 取 provider，
要读 `apiKeyEnc` 与 `baseUrl`，属 `prepare`/`assemble`），其余读写都在各域 `repository.rs`
或能力 crate 的 `persistence` 里。

## 2. 现有门禁（每批都必须全绿）

| 命令 | 拦什么 |
| ---- | ---- |
| `pnpm arch` | 表所有权唯一且与迁移对账、crate 不得依赖 `service`/`actix-web`、作用域 ratchet（R7–R10）、`Exception::database` 唯一出口（R12）、能力 `migrated` 不得留遗留路径 |
| `cargo fmt --all -- --check` | 格式 |
| `pnpm imports:check` | `use` 分组（**只分组不排序**，组内排序归 rustfmt；顺序固定 imports → fmt） |
| `cargo clippy --workspace --all-targets -- -D warnings` | 警告即失败（CI 同口径） |
| `cargo test --workspace --lib` | 单元测试 |
| `cargo run --bin docs` + `git diff spec/` | 契约漂移（重构不应改 OpenAPI） |
| `tests/tenant_isolation.rs` | RLS 元规则：每张新表必须 FORCED、实体声明与实际列一致 |
| `pnpm check:layers` / `check:security` / `check:agent-junk`（仓库根） | 分层方向、安全面 allowlist、工作区无草稿 |

## 3. 指标与阈值

只保留**可自动量、且能当门禁用**的几项；不追求漂亮数字。

| 指标 | 当前 | 门禁 |
| ---- | ---- | ---- |
| arch 违规数 | 0 | 0（ratchet 上限只减不增） |
| clippy 警告 | 0 | 0（`-D warnings`） |
| schema drift | 0 | 0（B3 探针在启动时报） |
| 单测 | api 310 + crate 各若干 | 只增不减 |
| 契约差异 | 0 | 重构批次必须 0；功能批次需在提交信息里说明 |
| `src/services/**` 的 `Entity::` 直接调用 | 1（见 §1） | 不得新增；新增须在 arch 里登记理由 |

**不做的指标**：圈复杂度、重复率、覆盖率百分比。理由：这三项在 Rust + clippy 的前提下
边际收益低——clippy 已经拦住 `too_many_arguments`/`type_complexity` 这类复杂度气味，
而「重复率」会把刻意对称的适配器（渠道 ack、契约映射）算成问题。真要查，用一次性脚本，
不要进 CI（否则每次都要为数字改动业务代码）。

## 4. 何时停止重构

满足以下任意两条即停，不要为了「架构更纯」继续动：

1. 新功能的主要成本已经不在「找代码 / 猜副作用」上；
2. 同一处改动不再需要同时编辑三个以上文件才能保持口径一致；
3. 剩余 TODO 都属于「产品选择」而不是「结构缺陷」（例：审批卡落哪个视图、
   价目重名要不要加唯一约束）；
4. 继续重构会开始改契约或用户可见行为。

## 5. 刻意不做

见 [apps/service/README.md § 刻意不做](../../apps/service/README.md)：不引入 DI 容器、
不给每个域造 crate、不做通用 Repository trait、不为统一信封牺牲流式响应、不手写状态字面量。

## 6. 验证方式

每个批次按「门禁 + 单元/集成测试 + 真机（新镜像 + 真实库 + 真实上游）」三重验证，
真机冒烟产生的数据必须清理干净并在提交信息里说明；破坏性变更标注影响面、迁移步骤与回滚点。
