//! 目录的**带作用域查询**：名字 → 目录行、身份 → 可见模型、供应商展示名。
//!
//! 事务由调用方提供：`gateway_model` / `gateway_provider` 有行级策略，全局行
//! （`tenantID IS NULL`）对租户可见、租户私有行只对本报文可见 —— 可见性来自策略，
//! 不来自这里的 `WHERE`。本模块只负责「查什么」与「查到了算不算可用」。
//!
//! 与 [`catalog`](crate::catalog) 的分工：那边是**规则**（一行模型自己说明它能干什么），
//! 这里是**查询**（把请求里的东西解析成目录行）。判定顺序（先停用后角色）留在这里，
//! 因为调用方靠错误变体决定回 404 还是 403。

use std::collections::HashMap;

use entity::{gateway_model, gateway_provider};
use identity::{PlatformRole, TenantRole};
use sea_orm::{ColumnTrait, Condition, DatabaseTransaction, EntityTrait, QueryFilter};
use uuid::Uuid;

use crate::catalog::{AUTO_MODEL_NAME, role_allowed, supports_tools};

/// 目录查询的失败。
///
/// 每个变体对应**一种调用方要区别对待的情形**（404 / 403 / 500），所以不是一个大而全的
/// 字符串错误：api 侧按变体给出 HTTP 语义，crate 只负责判出来。
#[derive(Debug, thiserror::Error)]
pub enum LookupError {
    #[error("Model not found: {0}")]
    ModelNotFound(String),
    #[error("Model disabled")]
    ModelDisabled,
    #[error("Model not allowed for role")]
    NotAllowed,
    #[error("Provider not found")]
    ProviderNotFound,
    #[error("Provider disabled")]
    ProviderDisabled,
    #[error("Database error: {0}")]
    Db(#[from] sea_orm::DbErr),
}

/// 取模型：当前租户的私有模型优先，其次全局模型。
///
/// 两种来源都要显式区分（策略只保证「可见」，不保证 `name` 唯一），因此这里逐个查
/// 而不是一次 `one()` —— 多行时 `one()` 会报错。
///
/// 不看 `enabled`：调用方要区分「已停用」与「不存在」。
///
/// 已上线（未归档）的型号行；不存在返回 `None`。
///
/// 按 id 取（不是按名）：价目表存的是 `modelID`，改价时要拿它的展示名做快照。
///
/// # Errors
/// 数据库读取失败。
pub async fn find_model_by_id(
    tx: &DatabaseTransaction,
    id: Uuid,
) -> Result<Option<gateway_model::Model>, LookupError> {
    Ok(unarchived(gateway_model::Entity::find())
        .filter(gateway_model::Column::Id.eq(id))
        .one(tx)
        .await?)
}

/// # Errors
/// 两种来源都查不到时 [`LookupError::ModelNotFound`]；数据库读取失败时 [`LookupError::Db`]。
pub async fn find_model(
    tx: &DatabaseTransaction,
    name: &str,
    tenant_id: Option<Uuid>,
) -> Result<gateway_model::Model, LookupError> {
    if let Some(tid) = tenant_id {
        let scoped = unarchived(gateway_model::Entity::find())
            .filter(gateway_model::Column::Name.eq(name))
            .filter(gateway_model::Column::TenantId.eq(Some(tid)))
            .one(tx)
            .await?;
        if let Some(model) = scoped {
            return Ok(model);
        }
    }

    unarchived(gateway_model::Entity::find())
        .filter(gateway_model::Column::Name.eq(name))
        .filter(gateway_model::Column::TenantId.is_null())
        .one(tx)
        .await?
        .ok_or_else(|| LookupError::ModelNotFound(name.to_string()))
}

/// 当前身份可见、可路由的模型（目录列表与 `auto` 共用同一份口径）。
///
/// 「可路由」= 未停用 + 未归档 + 未过期；「可见」= `allow_roles` 放行该身份。
/// 两处各写一套筛选正是目录、`auto` 与显式模型名三处口径漂移的来源。
///
/// # Errors
/// 数据库读取失败。
pub async fn visible_models(
    tx: &DatabaseTransaction,
    platform: PlatformRole,
    tenant_role: Option<TenantRole>,
) -> Result<Vec<gateway_model::Model>, LookupError> {
    let models = routable(gateway_model::Entity::find()).all(tx).await?;
    Ok(models
        .into_iter()
        .filter(|model| role_allowed(model, platform, tenant_role))
        .collect())
}

/// 自动路由：在当前身份可见的模型里挑一个。
///
/// 排序偏好（越靠前越优先）：全局模型 → 支持工具的模型 → 创建早的（稳定优先）。
/// 不做语义路由（不猜「这条消息该用谁」），只保证「目录里有 `auto` 就一定挑得出模型」。
///
/// # Errors
/// 没有任何可见模型时 [`LookupError::ModelNotFound`]（名字是 `auto`）；数据库读取失败时 [`LookupError::Db`]。
pub async fn pick_auto_model(
    tx: &DatabaseTransaction,
    platform: PlatformRole,
    tenant_role: Option<TenantRole>,
) -> Result<gateway_model::Model, LookupError> {
    let mut models = visible_models(tx, platform, tenant_role).await?;
    models.sort_by_key(|model| {
        (
            model.tenant_id.is_some(),
            !supports_tools(model),
            model.created_at,
            model.name.clone(),
        )
    });
    models
        .into_iter()
        .next()
        .ok_or_else(|| LookupError::ModelNotFound(AUTO_MODEL_NAME.to_string()))
}

/// 一次性取 `providerID → 展示名`，避免逐条模型查库。
///
/// # Errors
/// 数据库读取失败。
pub async fn provider_names(
    tx: &DatabaseTransaction,
) -> Result<HashMap<Uuid, String>, LookupError> {
    let providers = gateway_provider::Entity::find().all(tx).await?;
    Ok(providers.into_iter().map(|p| (p.id, p.name)).collect())
}

/// 单个供应商的展示名；查不到就是 `None`（列表里少个名字不该让整页失败）。
pub async fn find_provider_name(tx: &DatabaseTransaction, provider_id: Uuid) -> Option<String> {
    gateway_provider::Entity::find_by_id(provider_id)
        .one(tx)
        .await
        .ok()
        .flatten()
        .map(|provider| provider.name)
}

/// 可路由的公共筛选：未停用 + 未归档 + 未过期。
fn routable(
    query: sea_orm::Select<gateway_model::Entity>,
) -> sea_orm::Select<gateway_model::Entity> {
    unarchived(query).filter(gateway_model::Column::Enabled.eq(true))
}

/// 只排除「已归档 / 已过期」：停用与否留给调用方判断（`find_model` 要能看见停用行）。
fn unarchived(
    query: sea_orm::Select<gateway_model::Entity>,
) -> sea_orm::Select<gateway_model::Entity> {
    query
        .filter(gateway_model::Column::ArchivedAt.is_null())
        .filter(
            Condition::any()
                .add(gateway_model::Column::ExpiresAt.is_null())
                .add(gateway_model::Column::ExpiresAt.gt(chrono::Utc::now().fixed_offset())),
        )
}
