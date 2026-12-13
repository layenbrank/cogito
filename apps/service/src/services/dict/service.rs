//! 字典合并语义与用例编排。
//!
//! 读写都在 [`super::repository`]；本层决定「合并成什么形状」与「什么时候算失败」：
//! `label = tenant ?? type_item ?? item`、`enabled = tenant ?? item`、`revision` 取各项最大值，
//! 成员面目录再加一道 `enabled` 裁剪。

use entity::dict_item;
use identity::TenantId;
use uuid::Uuid;

use crate::guards::dictionary::DictionaryScope;
use crate::guards::platform::PlatformScope;
use crate::services::dict::error::DictError;
use crate::services::dict::repository::{
    self, ClaimMap, ItemPatch, NewItem, NewType, OverrideMap, PoolMap, TypeUpdate,
};
use crate::services::dict::schema::{
    CatalogR, ClaimP, ItemAllocateP, ItemR, ItemUpdateP, TenantItemP, TenantViewR, TypeItemR,
    TypeP, TypeR, TypeUpdateP,
};

pub struct DictService;

impl DictService {
    /// # Errors
    /// 数据库读取失败。
    pub async fn find_types(scope: &PlatformScope) -> Result<Vec<TypeR>, DictError> {
        let types = repository::list_types(scope.tx()).await?;
        let pool = repository::list_pool(scope.tx()).await?;
        let claims = repository::list_claims(scope.tx()).await?;
        let mut out = Vec::with_capacity(types.len());
        for row in types {
            let items = merge_type_items(&claims, &row.code, &pool, None, false);
            out.push(TypeR {
                code: row.code,
                name: row.name,
                description: row.description,
                items,
            });
        }
        Ok(out)
    }

    /// # Errors
    /// `code` 为空或已被占用。
    pub async fn create_type(
        scope: &PlatformScope,
        actor: Uuid,
        body: TypeP,
    ) -> Result<TypeR, DictError> {
        if body.code.trim().is_empty() {
            return Err(DictError::BadParam("code 不能为空".into()));
        }
        let code = body.code;
        let name = body.name;
        let description = body.description;
        repository::insert_type(
            scope.tx(),
            NewType {
                code: code.clone(),
                name: name.clone(),
                description: description.clone(),
            },
            actor,
        )
        .await?;

        Ok(TypeR {
            code,
            name,
            description,
            items: vec![],
        })
    }

    /// # Errors
    /// 类型不存在，或数据库写入失败。
    pub async fn update_type(
        scope: &PlatformScope,
        actor: Uuid,
        code: &str,
        body: TypeUpdateP,
    ) -> Result<TypeR, DictError> {
        let row = repository::find_type(scope.tx(), code)
            .await?
            .ok_or_else(|| DictError::NotFound("字典类型不存在".into()))?;
        let updated = repository::save_type(
            scope.tx(),
            row,
            TypeUpdate {
                name: body.name,
                description: body.description,
            },
            actor,
        )
        .await?;

        let pool = repository::list_pool(scope.tx()).await?;
        let claims = repository::list_claims(scope.tx()).await?;
        let items = merge_type_items(&claims, &updated.code, &pool, None, false);

        Ok(TypeR {
            code: updated.code,
            name: updated.name,
            description: updated.description,
            items,
        })
    }

    /// # Errors
    /// 数据库读取失败。
    pub async fn find_items(scope: &PlatformScope) -> Result<Vec<ItemR>, DictError> {
        let rows = repository::list_items(scope.tx()).await?;
        Ok(rows.into_iter().map(into_item_r).collect())
    }

    /// # Errors
    /// `key` 为空、全局池 `value` 用尽，或 `key` 已被占用。
    pub async fn allocate_item(
        scope: &PlatformScope,
        actor: Uuid,
        body: ItemAllocateP,
    ) -> Result<ItemR, DictError> {
        if body.key.trim().is_empty() {
            return Err(DictError::BadParam("key 不能为空".into()));
        }
        let value = next_value(scope).await?;
        let model = repository::insert_item(
            scope.tx(),
            NewItem {
                value,
                key: body.key,
                label: body.label,
                sort: body.sort.unwrap_or(10),
                meta: body.meta,
            },
            actor,
        )
        .await?;

        Ok(into_item_r(model))
    }

    /// # Errors
    /// 条目不存在，或数据库写入失败。
    pub async fn update_item(
        scope: &PlatformScope,
        actor: Uuid,
        value: &str,
        body: ItemUpdateP,
    ) -> Result<ItemR, DictError> {
        let row = repository::find_item(scope.tx(), value)
            .await?
            .ok_or_else(|| DictError::NotFound("字典项不存在".into()))?;
        let updated = repository::save_item(
            scope.tx(),
            row,
            ItemPatch {
                label: body.label,
                sort: body.sort,
                enabled: body.enabled,
                meta: body.meta,
            },
            actor,
        )
        .await?;

        Ok(into_item_r(updated))
    }

    /// # Errors
    /// 类型不存在、`value` 未入池、重复认领，或数据库写入失败。
    pub async fn claim_items(
        scope: &PlatformScope,
        code: &str,
        claims: Vec<ClaimP>,
    ) -> Result<Vec<TypeItemR>, DictError> {
        ensure_type(scope, code).await?;
        for claim in &claims {
            ensure_pool_value(scope, &claim.value).await?;
        }

        for claim in claims {
            repository::insert_claim(
                scope.tx(),
                code,
                &claim.value,
                claim.label,
                claim.is_default,
                claim.sort,
            )
            .await?;
        }

        let pool = repository::list_pool(scope.tx()).await?;
        let all_claims = repository::list_claims(scope.tx()).await?;
        Ok(merge_type_items(&all_claims, code, &pool, None, false))
    }

    /// # Errors
    /// 认领关系不存在，或数据库写入失败。
    pub async fn remove_claim(
        scope: &PlatformScope,
        code: &str,
        value: &str,
    ) -> Result<(), DictError> {
        if repository::delete_claim(scope.tx(), code, value).await? == 0 {
            return Err(DictError::NotFound("认领关系不存在".into()));
        }
        Ok(())
    }

    /// # Errors
    /// 类型不存在、`value` 未入池或未被该类型认领，或数据库写入失败。
    pub async fn upsert_tenant_items(
        scope: &PlatformScope,
        tenant_id: TenantId,
        items: Vec<TenantItemP>,
    ) -> Result<(), DictError> {
        for item in items {
            ensure_type(scope, &item.type_code).await?;
            ensure_pool_value(scope, &item.value).await?;
            ensure_claimed(scope, &item.type_code, &item.value).await?;
            repository::upsert_override(
                scope.tx(),
                tenant_id,
                &item.type_code,
                &item.value,
                item.label,
                item.enabled,
            )
            .await?;
        }
        Ok(())
    }

    /// # Errors
    /// 数据库读取失败。
    pub async fn find_tenant_view(
        scope: &PlatformScope,
        tenant_id: TenantId,
    ) -> Result<TenantViewR, DictError> {
        let overrides = repository::list_overrides(scope.tx(), tenant_id).await?;
        let types = repository::list_types(scope.tx()).await?;
        let pool = repository::list_pool(scope.tx()).await?;
        let claims = repository::list_claims(scope.tx()).await?;
        let mut merged_types = Vec::with_capacity(types.len());
        let mut revision = 0i32;
        for row in types {
            let items = merge_type_items(&claims, &row.code, &pool, Some(&overrides), false);
            for item in &items {
                revision = revision.max(item.revision);
            }
            merged_types.push(TypeR {
                code: row.code,
                name: row.name,
                description: row.description,
                items,
            });
        }
        Ok(TenantViewR {
            tenant_id: tenant_id.to_string(),
            revision,
            types: merged_types,
        })
    }

    /// 当前租户看到的合并目录：全局词表（平台侧）+ 本租户覆盖（租户侧）。
    ///
    /// 两套作用域由 [`DictionaryScope`] 合成，本函数只负责合并语义。
    ///
    /// # Errors
    /// 任一侧数据库读取失败。
    pub async fn find_catalog(scope: &DictionaryScope<'_>) -> Result<CatalogR, DictError> {
        let tenant_id = scope.tenant_id();
        let platform = scope.platform();

        let types = repository::list_types(platform).await?;
        let pool = repository::list_pool(platform).await?;
        let claims = repository::list_claims(platform).await?;
        let overrides = repository::list_overrides(scope.tenant(), tenant_id).await?;

        let mut merged_types = Vec::with_capacity(types.len());
        let mut revision = 0i32;
        for row in types {
            let items = merge_type_items(&claims, &row.code, &pool, Some(&overrides), true);
            for item in &items {
                revision = revision.max(item.revision);
            }
            if !items.is_empty() {
                merged_types.push(TypeR {
                    code: row.code,
                    name: row.name,
                    description: row.description,
                    items,
                });
            }
        }
        Ok(CatalogR {
            revision,
            types: merged_types,
        })
    }
}

/// 认领 + 池 + 覆盖 → 展示项。`members_only` 时丢掉未启用的项。
fn merge_type_items(
    claims: &ClaimMap,
    type_code: &str,
    pool: &PoolMap,
    overrides: Option<&OverrideMap>,
    members_only: bool,
) -> Vec<TypeItemR> {
    let Some(type_claims) = claims.get(type_code) else {
        return vec![];
    };
    let mut items = Vec::with_capacity(type_claims.len());
    for claim in type_claims {
        let Some(base) = pool.get(&claim.value) else {
            continue;
        };
        let tenant_row =
            overrides.and_then(|map| map.get(&(type_code.to_string(), claim.value.clone())));
        let label = tenant_row
            .and_then(|row| row.label.as_deref())
            .or(claim.label.as_deref())
            .unwrap_or(base.label.as_str())
            .to_string();
        let enabled = tenant_row
            .and_then(|row| row.enabled)
            .unwrap_or(base.enabled);
        if members_only && !enabled {
            continue;
        }
        items.push(TypeItemR {
            value: base.value.clone(),
            key: base.key.clone(),
            label,
            sort: claim.sort,
            enabled,
            is_default: claim.is_default,
            meta: base.meta.clone(),
            revision: base.revision,
        });
    }
    items.sort_by_key(|item| item.sort);
    items
}

/// 三位定长 value 的下一个（`000`–`999`，字典序即数值序）。
async fn next_value(scope: &PlatformScope) -> Result<String, DictError> {
    let next_num = repository::last_value(scope.tx())
        .await?
        .and_then(|value| value.parse::<u32>().ok())
        .map_or(1, |n| n + 1);
    if next_num > 999 {
        return Err(DictError::Conflict("全局池 value 已用尽".into()));
    }
    Ok(format!("{next_num:03}"))
}

async fn ensure_type(scope: &PlatformScope, code: &str) -> Result<(), DictError> {
    if !repository::type_exists(scope.tx(), code).await? {
        return Err(DictError::NotFound("字典类型不存在".into()));
    }
    Ok(())
}

async fn ensure_pool_value(scope: &PlatformScope, value: &str) -> Result<(), DictError> {
    if !repository::item_exists(scope.tx(), value).await? {
        return Err(DictError::NotFound("字典项不存在".into()));
    }
    Ok(())
}

async fn ensure_claimed(
    scope: &PlatformScope,
    type_code: &str,
    value: &str,
) -> Result<(), DictError> {
    if !repository::claim_exists(scope.tx(), type_code, value).await? {
        return Err(DictError::BadParam("该 value 尚未被此类型认领".into()));
    }
    Ok(())
}

fn into_item_r(model: dict_item::Model) -> ItemR {
    ItemR {
        value: model.value,
        key: model.key,
        label: model.label,
        sort: model.sort,
        enabled: model.enabled,
        meta: model.meta,
        revision: model.revision,
    }
}
