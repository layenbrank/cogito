//! 平台目录（`gateway_provider` / `gateway_model`）的行操作。
//!
//! **平台行**（`tenantID IS NULL`）只由平台特权事务读写；租户自有行的可见性由策略 +
//! [`crate::lookup`] 负责。这里只回答「查哪些行、写哪些列」：
//! - 加密（`apiKeyEnc`）在调用方：那需要进程级密钥，不是行形状；
//! - 词表校验（`kind` / `status` / `capabilities` / `contextWindow`）也在调用方：
//!   它们由 `catalog` 与契约决定；
//! - 唯一冲突的语义（「模型已存在」）由调用方判定，本模块只把 [`DbErr`] 原样上抛。

use chrono::{DateTime, FixedOffset, Utc};
use entity::{gateway_model, gateway_provider};
use sea_orm::{
    ActiveModelTrait, ColumnTrait, ConnectionTrait, DbErr, EntityTrait, QueryFilter, Set,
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
