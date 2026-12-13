# Console 模块（控制台偏好）

平台 ADMIN 的 Backend Console 布局持久化。路由前缀 `/api/v1/console`。

| 方法 | 路径 | 说明 |
| ---- | ---- | ---- |
| GET | `/preference` | 读取当前管理员偏好；无记录时 `data: null` |
| PUT | `/preference` | upsert 偏好（navOrder / pinnedNav / dashboardWidgets / bookmarks） |

鉴权：`Auth::admin()` + `PlatformScope`。表 `console_preference` 与 `billing_price` 相同：RLS 租户面恒假。

## 分层

| 文件 | 职责 |
| ---- | ---- |
| `controller.rs` | 路由入口 |
| `service.rs` | 槽位上限校验与契约映射 |
| `repository.rs` | `console_preference` 读写 + 运维首页五个计数；计数一律转手给拥有该表的层（identity / 异常台账 / agent / rag），不在这里抄别人的状态字面量 |
| `error.rs` | `ConsoleError` 与信封映射 |
