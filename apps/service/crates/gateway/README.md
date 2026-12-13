# gateway · 模型网关

对外部模型服务的**唯一出网点**：路由、降级、流式透传、按调用计量。

## 数据所有权

| 表 | 说明 |
| --- | --- |
| `gateway_provider` | 供应商配置与凭证（含平台级全局行）。 |
| `gateway_model` | 模型目录 / 路由与定价。 |
| `gateway_usage` | 每次调用的用量明细（**唯一计量点**）。 |
| `gateway_audit` | 网关侧的调用与配置变更审计。 |

## 对外接口

- `catalog`：目录**规则**——能力声明怎么解释（`supports_tools` / `supports_embeddings` /
  `normalize_capabilities`）、上下文窗口归一、谁能用哪行模型（`role_allowed`）、
  服务身份能用哪个模型（`ModelCapability`）。
- `lookup`：目录的**带作用域查询**——`find_model`（私有行优先） / `visible_models`
  （可路由 + 对该身份可见） / `pick_auto_model`（`auto` 路由） / `provider_names` /
  `find_provider_name`；失败用 `LookupError` 区分「不存在 / 已停用 / 无权」，api 据此回 404 或 403。
- `usage`：上游 `usage` 字段的解析（`parse` → `TokenUsage`），只读 JSON，不记账。
- `persistence`：`gateway_usage` / `gateway_audit` 的落库；事务由调用方提供（必须已带作用域）。

仍然留在 api 侧的：出站编排（`prepare` / `assemble`：配置、Redis 配额、密钥解密）、SSE 直传、
契约类型（`schema.rs`）与运维管理面的写操作——它们要 HTTP/配置上下文，不是目录语义。

- `LlmGateway` 端口：以「请求 → 流式响应」为契约，上层（api / worker）只依赖端口。
- 路由与降级：按模型与租户策略选择供应商，失败转移记录在用量与审计中。
- 计量：一次调用写一行 `gateway_usage`（含 token 数、成本、耗时），计费只读这里。

## 边界约束

- 所有出站模型调用必须经过本 crate；其他 crate 不得自行请求模型供应商。
- 凭证只在本 crate 解密使用，不出 crate、不进日志。
- 不依赖 HTTP 框架（HTTP 客户端的选型属于实现细节，端口对外保持框架无关）。
- 不 JOIN 其他 crate 的表；权限判断调用 `authz`（R3）。目录的角色可见性是**本 crate 自己的列**
  （`gateway_model.allow_roles`），比对 `identity` 给出的平台 / 租户角色，不构成权限判定。

## 迁移状态

- **进行中**（P3b）：`catalog` / `lookup` / `persistence` / `usage` 已迁入（B4a + B4b），
  `status: migrating`。
- 剩余：出站编排与 SSE 直传仍在 api 侧（它们要 `Configure` / `RedisPool` / 上游客户端），
  迁完后删除 `src/services/gateway` 里对应的实现，`status` 改 `migrated`。
