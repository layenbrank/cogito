//! 身份持久化：账号与租户成员关系。
//!
//! 只做「读事实」：解析失败一律报错（[`PersistError::UnknownLiteral`]），不回退到默认角色，
//! 也不在这里做权限判断（那是 `authz` 的事）。

use chrono::Utc;
use entity::{auth, tenant_member};
use sea_orm::{
    ActiveModelTrait, ColumnTrait, ConnectionTrait, DbErr, EntityTrait, PaginatorTrait,
    QueryFilter, QueryOrder, Set,
};
use uuid::Uuid;

use crate::{
    Account, AccountStatus, PlatformRole, TenantContext, TenantId, TenantRole, UnknownRole, UserId,
};

/// 身份读写的失败原因。
#[derive(Debug, thiserror::Error)]
pub enum PersistError {
    /// 数据库访问失败。
    #[error("数据库访问失败：{0}")]
    Db(#[from] DbErr),
    /// 库里没有这一行（写入前置条件不成立）。
    #[error("账号不存在")]
    Missing,
    /// 库里的字面量无法识别：拒绝，不降级。`column` 形如 `auth.role`。
    #[error("`{column}` 中的字面量无法识别：{literal}")]
    UnknownLiteral {
        /// 出错列（`表.列`）。
        column: &'static str,
        /// 原始字面量。
        literal: String,
    },
}

impl PersistError {
    /// 降级成 [`DbErr`]：给只关心「库坏了没有」的调用方（例如读失败即回退默认值的路径）用。
    ///
    /// 形态语义会退化（`Missing` / `UnknownLiteral` 都变成 `Custom`），所以只该在
    /// 「本来就要把错误折进 500」的地方调用；需要区分的调用方请继续用 [`PersistError`]。
    #[must_use]
    pub fn into_db(self) -> DbErr {
        match self {
            Self::Db(err) => err,
            other => DbErr::Custom(other.to_string()),
        }
    }
}

/// 按账号标识读取账号；账号不存在返回 `None`。
///
/// `auth` 表不受 RLS 约束（账号是全局身份），因此调用方无需租户作用域。
pub async fn find_account<C: ConnectionTrait>(
    conn: &C,
    id: UserId,
) -> Result<Option<Account>, PersistError> {
    let model = auth::Entity::find_by_id(id.as_uuid()).one(conn).await?;
    model.map(account_from_model).transpose()
}

/// 按主键取账号**行**（含邮箱 / 手机 / 生日等档案字段）；不存在返回 `None`。
///
/// 与 [`find_account`] 的差别是返回什么：那个是身份快照（认人用），这个是整行（展示档案用）。
///
/// # Errors
/// 数据库读取失败。
pub async fn find_row<C: ConnectionTrait>(
    conn: &C,
    id: Uuid,
) -> Result<Option<auth::Model>, PersistError> {
    Ok(auth::Entity::find_by_id(id).one(conn).await?)
}

/// 按用户名取账号行；大小写按库里的唯一索引入参（调用方负责规范化）。
///
/// # Errors
/// 数据库读取失败。
pub async fn find_row_by_username<C: ConnectionTrait>(
    conn: &C,
    username: &str,
) -> Result<Option<auth::Model>, PersistError> {
    Ok(auth::Entity::find_by_username(username).one(conn).await?)
}

/// 按手机号取账号行。
///
/// # Errors
/// 数据库读取失败。
pub async fn find_row_by_phone<C: ConnectionTrait>(
    conn: &C,
    phone: &str,
) -> Result<Option<auth::Model>, PersistError> {
    Ok(auth::Entity::find()
        .filter(auth::Column::Phone.eq(phone))
        .one(conn)
        .await?)
}

/// 按邮箱取账号行（调用方传已小写化的地址）。
///
/// # Errors
/// 数据库读取失败。
pub async fn find_row_by_email<C: ConnectionTrait>(
    conn: &C,
    email: &str,
) -> Result<Option<auth::Model>, PersistError> {
    Ok(auth::Entity::find()
        .filter(auth::Column::Email.eq(email))
        .one(conn)
        .await?)
}

/// 全部账号行（管理面列表）。排序交给调用方之前先按创建时间固定下来，输出才可复现。
///
/// # Errors
/// 数据库读取失败。
pub async fn list_rows<C: ConnectionTrait>(conn: &C) -> Result<Vec<auth::Model>, PersistError> {
    Ok(auth::Entity::find()
        .order_by_asc(auth::Column::CreatedAt)
        .all(conn)
        .await?)
}

/// 按 id 批量取账号行（成员列表要显示用户名，但 `auth` 是身份域的表）。
///
/// # Errors
/// 数据库读取失败。
pub async fn find_rows_by_ids<C: ConnectionTrait>(
    conn: &C,
    ids: &[Uuid],
) -> Result<Vec<auth::Model>, PersistError> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    Ok(auth::Entity::find()
        .filter(auth::Column::Id.is_in(ids.to_vec()))
        .all(conn)
        .await?)
}

/// 账号总数（平台运维面的概览）。
///
/// # Errors
/// 数据库读取失败。
pub async fn count_rows<C: ConnectionTrait>(conn: &C) -> Result<u64, PersistError> {
    Ok(auth::Entity::find().count(conn).await?)
}

/// 新建账号的输入。密码**必须先加密**：本 crate 不持有密钥，也不该知道加密方式。
pub struct NewAccount {
    pub username: String,
    pub password: String,
    pub email: Option<String>,
    pub phone: Option<String>,
    pub role: PlatformRole,
}

/// 插入一个 `ACTIVE` 账号。
///
/// 用户名 / 手机 / 邮箱的唯一性由数据库索引保证：并发注册时后到的一条会拿到唯一约束错误，
/// 调用方据此回「已存在」。这里不先查再插 —— 两个并发都能查到「没有」。
///
/// # Errors
/// 数据库写入失败（含唯一索引冲突）。
pub async fn insert_account<C: ConnectionTrait>(
    conn: &C,
    new: NewAccount,
) -> Result<auth::Model, PersistError> {
    let now = Utc::now().fixed_offset();
    Ok(auth::ActiveModel {
        id: Set(Uuid::new_v4()),
        username: Set(new.username),
        password: Set(new.password),
        email: Set(new.email),
        phone: Set(new.phone),
        age: Set(None),
        gender: Set(None),
        birthday: Set(None),
        avatar: Set(None),
        role: Set(new.role.as_str().to_owned()),
        status: Set(AccountStatus::Active.as_str().to_owned()),
        archived_at: Set(None),
        created_at: Set(now),
        creator: Set(None),
        updated_at: Set(now),
        updater: Set(None),
        expires_at: Set(None),
    }
    .insert(conn)
    .await?)
}

/// 保存一行的改动（`updated_at` 由本函数统一推进）。
///
/// 字段怎么改由调用方决定：档案更新是「逐字段可选」的语义，写成 crate 的 `Option<Option<T>>`
/// 只会把契约层的规则搬进来一次。
///
/// # Errors
/// 数据库写入失败。
pub async fn save_account<C: ConnectionTrait>(
    conn: &C,
    active: auth::ActiveModel,
) -> Result<auth::Model, PersistError> {
    let mut active = active;
    active.updated_at = Set(Utc::now().fixed_offset());
    Ok(active.update(conn).await?)
}

/// 换密码（只动 `password` 与 `updated_at`）。
///
/// # Errors
/// 数据库写入失败。
pub async fn set_password<C: ConnectionTrait>(
    conn: &C,
    id: Uuid,
    password: &str,
) -> Result<auth::Model, PersistError> {
    let Some(model) = find_row(conn, id).await? else {
        return Err(PersistError::Missing);
    };
    let mut active: auth::ActiveModel = model.into();
    active.password = Set(password.to_owned());
    save_account(conn, active).await
}

/// 硬删账号；是否删掉了返回布尔。
///
/// # Errors
/// 数据库写入失败。
pub async fn delete_account<C: ConnectionTrait>(conn: &C, id: Uuid) -> Result<bool, PersistError> {
    let affected = auth::Entity::delete_by_id(id).exec(conn).await?;
    Ok(affected.rows_affected > 0)
}

/// 读取账号在指定租户内的**有效**成员关系（`tenant_member.status = ACTIVE`）。
///
/// 必须在已进入该租户作用域的连接/事务上调用：`tenant_member` 已启用 RLS，
/// 未进入作用域时策略会隐藏行，于是这里查不到而返回 `None`（即「不是成员」）。
/// 「先有作用域、再判成员」的顺序是有意的：不允许用未授权租户的上下文判断身份。
pub async fn membership<C: ConnectionTrait>(
    conn: &C,
    tenant: TenantId,
    user: UserId,
) -> Result<Option<TenantContext>, PersistError> {
    let model = tenant_member::Entity::find()
        .filter(tenant_member::Column::TenantId.eq(tenant.as_uuid()))
        .filter(tenant_member::Column::UserId.eq(user.as_uuid()))
        .filter(tenant_member::Column::Status.eq(AccountStatus::Active.as_str()))
        .one(conn)
        .await?;

    model.map(membership_from_model).transpose()
}

fn account_from_model(model: auth::Model) -> Result<Account, PersistError> {
    Ok(Account::new(
        UserId::from_uuid(model.id),
        model.username,
        platform_role_of(&model.role)?,
        account_status_of(&model.status)?,
    ))
}

fn membership_from_model(model: tenant_member::Model) -> Result<TenantContext, PersistError> {
    Ok(TenantContext::member(
        TenantId::from_uuid(model.tenant_id),
        tenant_role_of(&model.role)?,
    ))
}

/// `auth.role` → 平台角色。
fn platform_role_of(literal: &str) -> Result<PlatformRole, PersistError> {
    literal
        .parse::<PlatformRole>()
        .map_err(|err| unknown("auth.role", err))
}

/// `auth.status` / `tenant.status` / `tenant_member.status` → 状态。
pub(crate) fn account_status_of(literal: &str) -> Result<AccountStatus, PersistError> {
    literal
        .parse::<AccountStatus>()
        .map_err(|err| unknown("auth.status", err))
}

/// `tenant_member.role` → 租户内角色。
pub(crate) fn tenant_role_of(literal: &str) -> Result<TenantRole, PersistError> {
    literal
        .parse::<TenantRole>()
        .map_err(|err| unknown("tenant_member.role", err))
}

/// 把解析失败包装成带列名的持久化错误。
pub(crate) fn unknown(column: &'static str, err: UnknownRole) -> PersistError {
    PersistError::UnknownLiteral {
        column,
        literal: err.as_str().to_owned(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn role_columns_parse_to_domain_roles() {
        assert_eq!(platform_role_of("ADMIN").unwrap(), PlatformRole::Admin);
        assert_eq!(platform_role_of("user").unwrap(), PlatformRole::User);
        assert_eq!(tenant_role_of("OWNER").unwrap(), TenantRole::Owner);
        assert_eq!(account_status_of("ACTIVE").unwrap(), AccountStatus::Active);
    }

    #[test]
    fn unknown_literals_are_rejected_with_their_column() {
        let err = platform_role_of("SUPERUSER").unwrap_err();
        assert_eq!(err.to_string(), "`auth.role` 中的字面量无法识别：SUPERUSER");

        let err = tenant_role_of("").unwrap_err();
        assert!(err.to_string().contains("tenant_member.role"));

        assert!(account_status_of("ENABLED").is_err());
    }
}
