# identity · 身份与租户

账号、租户、租户成员关系，以及请求身份上下文 `Principal` 的唯一构造来源。

## 数据所有权

| 表 | 说明 |
| --- | --- |
| `auth` | 账号（全局身份，跨租户唯一）。 |
| `tenant` | 租户。 |
| `tenant_member` | 账号与租户的关联及其租户内角色。 |
| `sso_connection` | 租户的 SSO / OIDC 连接与凭证。 |

## 对外接口

- `TenantId` / `UserId`：带类型的标识（UUID newtype，序列化为字符串）。
- `PlatformRole` / `TenantRole`：角色词汇，`FromStr` 只接受已知字面量（大小写不敏感），未知值返回 `UnknownRole` 而非默认角色。
- `TenantContext` / `Principal`：一次请求的身份上下文（租户 + 租户内角色；`role` 为空表示只有租户标识、没有成员身份），构造后只读传递。
- `account::{Account, AccountStatus}`：账号快照（标识、用户名、平台角色、状态），账号状态与平台角色的**唯一权威来源**（库为准，令牌只证明身份）。
- `persistence::{find_account, membership, PersistError}`：账号与成员关系的只读查询。`membership` 依赖行级安全策略，必须在已进入租户作用域的事务（`Storage::tenant_tx`）内调用；`tenant_member.role` 字面量无法识别时返回 `PersistError::UnknownLiteral`（不降级为「非成员」）。
- `persistence::{find_row, find_row_by_username, find_row_by_phone, find_row_by_email, list_rows}`：账号**行**（含邮箱 / 手机 / 生日等档案字段）的读取。与 `find_account` 的分工：那个是身份快照（认人用），这些是整行（展示档案用）。
- `persistence::{NewAccount, insert_account, save_account, set_password, delete_account}`：账号的写入口。密码**必须先加密**再传进来 —— 本 crate 不持有密钥，也不该知道加密方式；唯一性靠数据库索引，并发注册后到的一方拿到唯一约束错误（不先查再插）。
- `tenant::bind_membership`：把账号接进租户，**第一个成员是 `OWNER`**。SSO 是唯一「先有账号、后有成成员表」的入口，这条规则只能在这里表达。
- `tenant::*`：租户与成员关系的写入逻辑（`create_owned` / `find` / `list_for_user` / `update` / `delete` / `members` / `add_member` / `update_member` / `remove_member`）。
  这里只有「怎么落库」，没有权限判断：调用方（`cogito` 的 `TenantCtx`）负责作用域与鉴权，写操作必须在自己租户的作用域事务内执行。

## 边界约束

- 不依赖 HTTP 框架：请求头、Cookie、JWT 解析属于 `cogito`（api 二进制）的职责，本 crate 只接受已解析的领域类型。
- 不依赖 `cogito`；依赖方向由 `pnpm arch` 的 R1 强制。
- 权限判断一律调用 `authz`，本 crate 内不得出现角色字面量比较（R3）。
- 跨 crate 只能引用对方 README「对外接口」列出的公开项（R2）。
- 表所有权唯一，且由 `pnpm arch` 与迁移脚本比对（R4）。

## 迁移状态

- 已迁入：领域类型与角色词汇（RBAC 决策的输入）。
- 已迁入：账号快照与账号/成员关系的读取入口（`account`、`persistence`），`service/src/guards/session.rs` 已成为请求身份的构造点。
- 已迁入：租户与成员关系的写入逻辑（`tenant`），`service/src/services/tenant/service.rs` 只负责 HTTP 语义与错误码映射，
  作用域与鉴权交给 `service/src/guards/tenant.rs`。
- 已迁入（B7）：账号行操作 —— `persistence::{find_row, find_row_by_username/phone/email, list_rows,
  insert_account, save_account, set_password, delete_account}`。三处「17 字段 `ActiveModel`」的重复
  （注册、管理面建号、SSO 首次登录 ×2）收敛成一次 `insert_account`；`tenant::bind_membership`
  收下「租户第一个成员是 OWNER」这条规则（SSO 是唯一能先有账号后有成成员表的入口）。
- **已迁完**（P3b）：`service/src/services/{auth,user,sso}` 只剩 HTTP 边界与协议细节
  （JWT / Cookie / 验证码 / OTP / OIDC 发现与验签），不再自己拼 `auth` / `tenant_member` 的行。
