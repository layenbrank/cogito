//! 平台目录（`gateway_provider` / `gateway_model`）的行操作。
//!
//! **平台行**（`tenantID IS NULL`）只由平台特权事务读写；租户自有行的可见性由策略 +
//! [`crate::lookup`] 负责。这里只回答「查哪些行、写哪些列」：
//! - 加密（`apiKeyEnc`）在调用方：那需要进程级密钥，不是行形状；
//! - 词表校验（`kind` / `status` / `capabilities` / `contextWindow`）也在调用方：
//!   它们由 `catalog` 与契约决定；
//! - 唯一冲突的语义（「模型已存在」）由调用方判定，本模块只把 [`DbErr`] 原样上抛。

use chrono::{DateTime, FixedOffset, Utc};
use entity::{gateway_audit, gateway_model, gateway_provider, gateway_usage};
use sea_orm::{
    ActiveModelTrait, ColumnTrait, ConnectionTrait, DbErr, EntityTrait, PaginatorTrait,
    QueryFilter, QueryOrder, QuerySelect, Select, Set,
};
use serde_json::Value;
use uuid::Uuid;

/// 新建平台供应商（字段已归一化、密钥已加密）。
pub struct NewProvider {
    pub kind: String,
    pub name: String,
    pub base_url: String,
    pub api_key_enc: String,
    pub status: String,
}

/// 供应商的可改列；`None` 表示不动。
#[derive(Default)]
pub struct ProviderPatch {
    pub kind: Option<String>,
    pub name: Option<String>,
    pub base_url: Option<String>,
    pub api_key_enc: Option<String>,
    pub status: Option<String>,
}

/// 新建平台模型（`allowRoles` / `capabilities` 已转成 JSON）。
pub struct NewModel {
    pub provider_id: Uuid,
    pub name: String,
    pub label: String,
    pub allow_roles: Option<Value>,
    pub enabled: bool,
    pub daily_token_quota: i64,
    pub capabilities: Option<Value>,
    pub context_window: Option<i64>,
}

/// 模型的可改列；`None` 表示不动。
#[derive(Default)]
pub struct ModelPatch {
    pub name: Option<String>,
    pub label: Option<String>,
    pub allow_roles: Option<Value>,
    pub enabled: Option<bool>,
    pub daily_token_quota: Option<i64>,
    pub capabilities: Option<Value>,
    pub context_window: Option<i64>,
}

// ---------------------------------------------------------------- provider

/// 平台供应商（`tenantID IS NULL`）。
///
/// # Errors
/// 数据库读取失败。
pub async fn list_platform_providers<C: ConnectionTrait>(
    conn: &C,
) -> Result<Vec<gateway_provider::Model>, DbErr> {
    gateway_provider::Entity::find()
        .filter(gateway_provider::Column::TenantId.is_null())
        .all(conn)
        .await
}

/// 按 id 取一条**平台**供应商（租户行看不见，视同不存在）。
///
/// # Errors
/// 数据库读取失败。
pub async fn find_platform_provider<C: ConnectionTrait>(
    conn: &C,
    id: Uuid,
) -> Result<Option<gateway_provider::Model>, DbErr> {
    gateway_provider::Entity::find_by_id(id)
        .filter(gateway_provider::Column::TenantId.is_null())
        .one(conn)
        .await
}

/// # Errors
/// 数据库写入失败。
pub async fn insert_provider<C: ConnectionTrait>(
    conn: &C,
    new: NewProvider,
    actor: Uuid,
) -> Result<gateway_provider::Model, DbErr> {
    let now = Utc::now().fixed_offset();
    gateway_provider::ActiveModel {
        id: Set(Uuid::new_v4()),
        tenant_id: Set(None),
        kind: Set(new.kind),
        name: Set(new.name),
        base_url: Set(new.base_url),
        api_key_enc: Set(new.api_key_enc),
        status: Set(new.status),
        archived_at: Set(None),
        created_at: Set(now),
        creator: Set(Some(actor)),
        updated_at: Set(now),
        updater: Set(Some(actor)),
        expires_at: Set(None),
    }
    .insert(conn)
    .await
}

/// # Errors
/// 数据库写入失败。
pub async fn save_provider<C: ConnectionTrait>(
    conn: &C,
    row: gateway_provider::Model,
    patch: ProviderPatch,
    actor: Uuid,
    now: DateTime<FixedOffset>,
) -> Result<gateway_provider::Model, DbErr> {
    let mut active: gateway_provider::ActiveModel = row.into();
    if let Some(kind) = patch.kind {
        active.kind = Set(kind);
    }
    if let Some(name) = patch.name {
        active.name = Set(name);
    }
    if let Some(base_url) = patch.base_url {
        active.base_url = Set(base_url);
    }
    if let Some(enc) = patch.api_key_enc {
        active.api_key_enc = Set(enc);
    }
    if let Some(status) = patch.status {
        active.status = Set(status);
    }
    active.updated_at = Set(now);
    active.updater = Set(Some(actor));
    active.update(conn).await
}

/// 删平台供应商，返回受影响行数（`0` = 不存在或不是平台行）。
///
/// # Errors
/// 数据库写入失败。
pub async fn delete_platform_provider<C: ConnectionTrait>(
    conn: &C,
    id: Uuid,
) -> Result<u64, DbErr> {
    gateway_provider::Entity::delete_many()
        .filter(gateway_provider::Column::Id.eq(id))
        .filter(gateway_provider::Column::TenantId.is_null())
        .exec(conn)
        .await
        .map(|result| result.rows_affected)
}

// ---------------------------------------------------------------- model

/// 平台模型（`tenantID IS NULL`）。
///
/// # Errors
/// 数据库读取失败。
pub async fn list_platform_models<C: ConnectionTrait>(
    conn: &C,
) -> Result<Vec<gateway_model::Model>, DbErr> {
    gateway_model::Entity::find()
        .filter(gateway_model::Column::TenantId.is_null())
        .all(conn)
        .await
}

/// 按 id 取一条**平台**模型。
///
/// # Errors
/// 数据库读取失败。
pub async fn find_platform_model<C: ConnectionTrait>(
    conn: &C,
    id: Uuid,
) -> Result<Option<gateway_model::Model>, DbErr> {
    gateway_model::Entity::find_by_id(id)
        .filter(gateway_model::Column::TenantId.is_null())
        .one(conn)
        .await
}

/// # Errors
/// 数据库写入失败（`name` 唯一冲突原样上抛，由调用方决定报什么）。
pub async fn insert_model<C: ConnectionTrait>(
    conn: &C,
    new: NewModel,
    actor: Uuid,
) -> Result<gateway_model::Model, DbErr> {
    let now = Utc::now().fixed_offset();
    gateway_model::ActiveModel {
        id: Set(Uuid::new_v4()),
        provider_id: Set(new.provider_id),
        tenant_id: Set(None),
        name: Set(new.name),
        label: Set(new.label),
        allow_roles: Set(new.allow_roles),
        enabled: Set(new.enabled),
        daily_token_quota: Set(new.daily_token_quota),
        capabilities: Set(new.capabilities),
        context_window: Set(new.context_window),
        archived_at: Set(None),
        created_at: Set(now),
        creator: Set(Some(actor)),
        updated_at: Set(now),
        updater: Set(Some(actor)),
        expires_at: Set(None),
    }
    .insert(conn)
    .await
}

/// # Errors
/// 数据库写入失败。
pub async fn save_model<C: ConnectionTrait>(
    conn: &C,
    row: gateway_model::Model,
    patch: ModelPatch,
    actor: Uuid,
    now: DateTime<FixedOffset>,
) -> Result<gateway_model::Model, DbErr> {
    let mut active: gateway_model::ActiveModel = row.into();
    if let Some(name) = patch.name {
        active.name = Set(name);
    }
    if let Some(label) = patch.label {
        active.label = Set(label);
    }
    if let Some(roles) = patch.allow_roles {
        active.allow_roles = Set(Some(roles));
    }
    if let Some(enabled) = patch.enabled {
        active.enabled = Set(enabled);
    }
    if let Some(quota) = patch.daily_token_quota {
        active.daily_token_quota = Set(quota);
    }
    if patch.capabilities.is_some() {
        active.capabilities = Set(patch.capabilities);
    }
    if let Some(window) = patch.context_window {
        active.context_window = Set(Some(window));
    }
    active.updated_at = Set(now);
    active.updater = Set(Some(actor));
    active.update(conn).await
}

/// 删平台模型，返回受影响行数（`0` = 不存在或不是平台行）。
///
/// # Errors
/// 数据库写入失败。
pub async fn delete_platform_model<C: ConnectionTrait>(conn: &C, id: Uuid) -> Result<u64, DbErr> {
    gateway_model::Entity::delete_many()
        .filter(gateway_model::Column::Id.eq(id))
        .filter(gateway_model::Column::TenantId.is_null())
        .exec(conn)
        .await
        .map(|result| result.rows_affected)
}

// ---------------------------------------------------------------- 用量查询

/// 用量明细的收窄条件（全部可选；缺省 = 不按该列过滤）。
#[derive(Debug, Clone, Default)]
pub struct UsageQuery {
    pub tenant_id: Option<Uuid>,
    pub model_id: Option<Uuid>,
    pub from: Option<DateTime<FixedOffset>>,
    pub to: Option<DateTime<FixedOffset>>,
}

/// 用量分页；返回本页行与总数（`page` 从 1 起，与 `Paginated` 的 next/prev 语义一致）。
///
/// # Errors
/// 数据库读取失败。
pub async fn list_usage<C: ConnectionTrait>(
    conn: &C,
    query: &UsageQuery,
    page: u32,
    size: u32,
) -> Result<(Vec<gateway_usage::Model>, u64), DbErr> {
    let size = size.clamp(1, 200);
    let page = page.max(1);

    let mut select = gateway_usage::Entity::find();
    if let Some(tenant_id) = query.tenant_id {
        select = select.filter(gateway_usage::Column::TenantId.eq(Some(tenant_id)));
    }
    if let Some(model_id) = query.model_id {
        select = select.filter(gateway_usage::Column::ModelId.eq(model_id));
    }
    if let Some(from) = query.from {
        select = select.filter(gateway_usage::Column::CreatedAt.gte(from));
    }
    if let Some(to) = query.to {
        select = select.filter(gateway_usage::Column::CreatedAt.lte(to));
    }

    let total = select.clone().count(conn).await?;
    let items = select
        .order_by_desc(gateway_usage::Column::CreatedAt)
        .paginate(conn, size as u64)
        .fetch_page((page as u64).saturating_sub(1))
        .await?;
    Ok((items, total))
}

// ---------------------------------------------------------------- 审计查询

/// 审计行的收窄条件；**不含可见性**——看得到哪些行完全由作用域的行级策略决定。
#[derive(Debug, Clone, Default)]
pub struct AuditQuery {
    /// 平台面的租户收窄（`tenantID` 可空，按租户收窄时**不**包含无租户归属的行）
    pub tenant_id: Option<Uuid>,
    pub actor: Option<Uuid>,
    pub action: Option<String>,
    pub from: Option<DateTime<FixedOffset>>,
    pub to: Option<DateTime<FixedOffset>>,
}

fn audit_select(query: &AuditQuery) -> Select<gateway_audit::Entity> {
    let mut select = gateway_audit::Entity::find();
    if let Some(tenant_id) = query.tenant_id {
        select = select.filter(gateway_audit::Column::TenantId.eq(Some(tenant_id)));
    }
    if let Some(actor) = query.actor {
        select = select.filter(gateway_audit::Column::Actor.eq(actor));
    }
    if let Some(action) = query.action.as_deref() {
        select = select.filter(gateway_audit::Column::Action.eq(action));
    }
    if let Some(from) = query.from {
        select = select.filter(gateway_audit::Column::CreatedAt.gte(from));
    }
    if let Some(to) = query.to {
        select = select.filter(gateway_audit::Column::CreatedAt.lte(to));
    }
    select
}

/// 审计分页；返回本页行与总数。
///
/// # Errors
/// 数据库读取失败。
pub async fn list_audit<C: ConnectionTrait>(
    conn: &C,
    query: &AuditQuery,
    page: u32,
    size: u32,
) -> Result<(Vec<gateway_audit::Model>, u64), DbErr> {
    let size = size.clamp(1, 200);
    let page = page.max(1);
    let total = audit_select(query).count(conn).await?;
    let items = audit_select(query)
        .order_by_desc(gateway_audit::Column::CreatedAt)
        .paginate(conn, size as u64)
        .fetch_page((page as u64).saturating_sub(1))
        .await?;
    Ok((items, total))
}

/// 审计导出取样：按时间倒序取最多 `limit` 行（调用方传「上限 + 1」以便探边界）。
///
/// # Errors
/// 数据库读取失败。
pub async fn list_audit_desc<C: ConnectionTrait>(
    conn: &C,
    query: &AuditQuery,
    limit: u64,
) -> Result<Vec<gateway_audit::Model>, DbErr> {
    audit_select(query)
        .order_by_desc(gateway_audit::Column::CreatedAt)
        .limit(limit)
        .all(conn)
        .await
}
