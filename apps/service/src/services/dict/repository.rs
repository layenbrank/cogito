//! 字典四张表的读写。
//!
//! 这里只做「查什么、写什么」：条件、排序、分页、唯一约束判定、时间戳与审计列。
//! 合并语义（`label`/`enabled` 的覆盖、`revision` 汇总、目录裁剪）留在 [`super::service`]，
//! 失败文案也留在这里之外——本层只说「查不到」，不说「字典类型不存在」。

use std::collections::HashMap;

use chrono::Utc;
use entity::{dict_item, dict_tenant_item, dict_type, dict_type_item};
use identity::TenantId;
use sea_orm::{
    ActiveModelTrait, ColumnTrait, DatabaseTransaction, DbErr, EntityTrait, QueryFilter,
    QueryOrder, QuerySelect, Set,
};
use uuid::Uuid;

use crate::services::dict::error::DictError;

/// 全局池按 `value` 索引。
pub type PoolMap = HashMap<String, dict_item::Model>;
/// 认领关系按 `typeCode` 分组（组内已按 `sort` 升序）。
pub type ClaimMap = HashMap<String, Vec<dict_type_item::Model>>;
/// 租户覆盖按 `(typeCode, value)` 索引。
pub type OverrideMap = HashMap<(String, String), dict_tenant_item::Model>;

/// 新建字典类型。
pub struct NewType {
    pub code: String,
    pub name: String,
    pub description: Option<String>,
}

/// 更新字典类型的可变字段。
pub struct TypeUpdate {
    pub name: String,
    pub description: Option<String>,
}

/// 全局池分配到的下一个 value 及其含义。
pub struct NewItem {
    pub value: String,
    pub key: String,
    pub label: String,
    pub sort: i32,
    pub meta: Option<String>,
}

/// 全局池条目的可变字段（`value` / `key` 不可改）。
#[derive(Default)]
pub struct ItemPatch {
    pub label: Option<String>,
    pub sort: Option<i32>,
    pub enabled: Option<bool>,
    pub meta: Option<String>,
}

fn db(err: DbErr) -> DictError {
    DictError::Db(err.to_string())
}

fn map_unique(err: DbErr, conflict: &str) -> DictError {
    if is_unique_violation(&err) {
        DictError::Conflict(conflict.to_string())
    } else {
        db(err)
    }
}

fn is_unique_violation(err: &DbErr) -> bool {
    let text = err.to_string();
    text.contains("duplicate key") || text.contains("UniqueViolation")
}

// ---------------------------------------------------------------- 类型

/// 全部类型，按 `code` 升序。
///
/// # Errors
/// 数据库读取失败。
pub async fn list_types(tx: &DatabaseTransaction) -> Result<Vec<dict_type::Model>, DictError> {
    dict_type::Entity::find()
        .order_by_asc(dict_type::Column::Code)
        .all(tx)
        .await
        .map_err(db)
}

/// # Errors
/// 数据库读取失败。
pub async fn find_type(
    tx: &DatabaseTransaction,
    code: &str,
) -> Result<Option<dict_type::Model>, DictError> {
    dict_type::Entity::find_by_id(code.to_string())
        .one(tx)
        .await
        .map_err(db)
}

/// # Errors
/// 数据库读取失败。
pub async fn type_exists(tx: &DatabaseTransaction, code: &str) -> Result<bool, DictError> {
    Ok(find_type(tx, code).await?.is_some())
}

/// # Errors
/// `code` 已被占用，或数据库写入失败。
pub async fn insert_type(
    tx: &DatabaseTransaction,
    new: NewType,
    actor: Uuid,
) -> Result<dict_type::Model, DictError> {
    let now = Utc::now().fixed_offset();
    dict_type::ActiveModel {
        code: Set(new.code),
        name: Set(new.name),
        description: Set(new.description),
        created_at: Set(now),
        creator: Set(Some(actor)),
        updated_at: Set(now),
        updater: Set(Some(actor)),
    }
    .insert(tx)
    .await
    .map_err(|err| map_unique(err, "字典类型 code 已存在"))
}

/// # Errors
/// 数据库写入失败。
pub async fn save_type(
    tx: &DatabaseTransaction,
    row: dict_type::Model,
    patch: TypeUpdate,
    actor: Uuid,
) -> Result<dict_type::Model, DictError> {
    let mut active: dict_type::ActiveModel = row.into();
    active.name = Set(patch.name);
    active.description = Set(patch.description);
    active.updated_at = Set(Utc::now().fixed_offset());
    active.updater = Set(Some(actor));
    active.update(tx).await.map_err(db)
}

// ---------------------------------------------------------------- 全局池

/// 全局池全部条目，按 `value` 升序。
///
/// # Errors
/// 数据库读取失败。
pub async fn list_items(tx: &DatabaseTransaction) -> Result<Vec<dict_item::Model>, DictError> {
    dict_item::Entity::find()
        .order_by_asc(dict_item::Column::Value)
        .all(tx)
        .await
        .map_err(db)
}

/// # Errors
/// 数据库读取失败。
pub async fn find_item(
    tx: &DatabaseTransaction,
    value: &str,
) -> Result<Option<dict_item::Model>, DictError> {
    dict_item::Entity::find_by_id(value.to_string())
        .one(tx)
        .await
        .map_err(db)
}

/// # Errors
/// 数据库读取失败。
pub async fn item_exists(tx: &DatabaseTransaction, value: &str) -> Result<bool, DictError> {
    Ok(find_item(tx, value).await?.is_some())
}

/// # Errors
/// 数据库读取失败。
pub async fn list_pool(tx: &DatabaseTransaction) -> Result<PoolMap, DictError> {
    Ok(list_items(tx)
        .await?
        .into_iter()
        .map(|row| (row.value.clone(), row))
        .collect())
}

/// 当前最大 `value`（`000`–`999` 的三位定长串，字典序即数值序）。
///
/// # Errors
/// 数据库读取失败。
pub async fn last_value(tx: &DatabaseTransaction) -> Result<Option<String>, DictError> {
    Ok(dict_item::Entity::find()
        .order_by_desc(dict_item::Column::Value)
        .limit(1)
        .all(tx)
        .await
        .map_err(db)?
        .into_iter()
        .next()
        .map(|row| row.value))
}

/// # Errors
/// `key` 已被占用，或数据库写入失败。
pub async fn insert_item(
    tx: &DatabaseTransaction,
    new: NewItem,
    actor: Uuid,
) -> Result<dict_item::Model, DictError> {
    let now = Utc::now().fixed_offset();
    dict_item::ActiveModel {
        value: Set(new.value),
        key: Set(new.key),
        label: Set(new.label),
        sort: Set(new.sort),
        enabled: Set(true),
        meta: Set(new.meta),
        revision: Set(1),
        created_at: Set(now),
        creator: Set(Some(actor)),
        updated_at: Set(now),
        updater: Set(Some(actor)),
    }
    .insert(tx)
    .await
    .map_err(|err| map_unique(err, "字典 key 已存在"))
}

/// 应用补丁并 `revision + 1`（乐观并发的版本号由这一处递增）。
///
/// # Errors
/// 数据库写入失败。
pub async fn save_item(
    tx: &DatabaseTransaction,
    row: dict_item::Model,
    patch: ItemPatch,
    actor: Uuid,
) -> Result<dict_item::Model, DictError> {
    let next_revision = row.revision + 1;
    let mut active: dict_item::ActiveModel = row.into();
    if let Some(label) = patch.label {
        active.label = Set(label);
    }
    if let Some(sort) = patch.sort {
        active.sort = Set(sort);
    }
    if let Some(enabled) = patch.enabled {
        active.enabled = Set(enabled);
    }
    if patch.meta.is_some() {
        active.meta = Set(patch.meta);
    }
    active.revision = Set(next_revision);
    active.updated_at = Set(Utc::now().fixed_offset());
    active.updater = Set(Some(actor));
    active.update(tx).await.map_err(db)
}

// ---------------------------------------------------------------- 认领关系

/// 类型下认领的条目，按 `sort` 升序。
///
/// # Errors
/// 数据库读取失败。
pub async fn list_claims(tx: &DatabaseTransaction) -> Result<ClaimMap, DictError> {
    let rows = dict_type_item::Entity::find()
        .order_by_asc(dict_type_item::Column::Sort)
        .all(tx)
        .await
        .map_err(db)?;
    let mut map: ClaimMap = HashMap::new();
    for row in rows {
        map.entry(row.type_code.clone()).or_default().push(row);
    }
    Ok(map)
}

/// # Errors
/// 数据库读取失败。
pub async fn claim_exists(
    tx: &DatabaseTransaction,
    type_code: &str,
    value: &str,
) -> Result<bool, DictError> {
    Ok(
        dict_type_item::Entity::find_by_id((type_code.to_string(), value.to_string()))
            .one(tx)
            .await
            .map_err(db)?
            .is_some(),
    )
}

/// # Errors
/// 认领关系已存在，或数据库写入失败。
pub async fn insert_claim(
    tx: &DatabaseTransaction,
    type_code: &str,
    value: &str,
    label: Option<String>,
    is_default: bool,
    sort: i32,
) -> Result<(), DictError> {
    dict_type_item::ActiveModel {
        type_code: Set(type_code.to_string()),
        value: Set(value.to_string()),
        label: Set(label),
        is_default: Set(is_default),
        sort: Set(sort),
    }
    .insert(tx)
    .await
    .map_err(|err| map_unique(err, "认领关系已存在"))?;
    Ok(())
}

/// 删除一条认领关系，返回受影响行数（由调用方判定是否「不存在」）。
///
/// # Errors
/// 数据库写入失败。
pub async fn delete_claim(
    tx: &DatabaseTransaction,
    type_code: &str,
    value: &str,
) -> Result<u64, DictError> {
    dict_type_item::Entity::delete_many()
        .filter(dict_type_item::Column::TypeCode.eq(type_code))
        .filter(dict_type_item::Column::Value.eq(value))
        .exec(tx)
        .await
        .map(|result| result.rows_affected)
        .map_err(db)
}

// ---------------------------------------------------------------- 租户覆盖

/// 本租户全部覆盖行，按 `(typeCode, value)` 索引。
///
/// # Errors
/// 数据库读取失败。
pub async fn list_overrides(
    tx: &DatabaseTransaction,
    tenant_id: TenantId,
) -> Result<OverrideMap, DictError> {
    let rows = dict_tenant_item::Entity::find()
        .filter(dict_tenant_item::Column::TenantId.eq(tenant_id.as_uuid()))
        .all(tx)
        .await
        .map_err(db)?;
    Ok(rows
        .into_iter()
        .map(|row| ((row.type_code.clone(), row.value.clone()), row))
        .collect())
}

/// 覆盖行存在则改、不存在则插（`label` / `enabled` 为 `None` 时保留原值）。
///
/// # Errors
/// 数据库写入失败。
pub async fn upsert_override(
    tx: &DatabaseTransaction,
    tenant_id: TenantId,
    type_code: &str,
    value: &str,
    label: Option<String>,
    enabled: Option<bool>,
) -> Result<(), DictError> {
    let key = (
        tenant_id.as_uuid(),
        type_code.to_string(),
        value.to_string(),
    );
    let existing = dict_tenant_item::Entity::find_by_id(key)
        .one(tx)
        .await
        .map_err(db)?;

    if let Some(row) = existing {
        let mut active: dict_tenant_item::ActiveModel = row.into();
        if label.is_some() {
            active.label = Set(label);
        }
        if enabled.is_some() {
            active.enabled = Set(enabled);
        }
        active.update(tx).await.map_err(db)?;
    } else {
        dict_tenant_item::ActiveModel {
            tenant_id: Set(tenant_id.as_uuid()),
            type_code: Set(type_code.to_string()),
            value: Set(value.to_string()),
            label: Set(label),
            enabled: Set(enabled),
        }
        .insert(tx)
        .await
        .map_err(db)?;
    }
    Ok(())
}
