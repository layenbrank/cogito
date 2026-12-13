//! 价目行（`billing_price`）的读写。
//!
//! 口径（重叠判定、收窄规则、金额范围）在 [`crate::price`]；这里只回答「查哪些行、
//! 写哪些列」。所有函数都要求调用方**已经在能看见这张表的作用域里**——该表没有任何请求
//! 作用域能看见它，只有平台特权事务读得到。

use chrono::{DateTime, FixedOffset, Utc};
use entity::billing_price;
use sea_orm::{
    ActiveModelTrait, ColumnTrait, Condition, ConnectionTrait, DbErr, EntityTrait, QueryFilter,
    QueryOrder, QuerySelect, Set,
};
use uuid::Uuid;

/// 新建行的全部列（口径已由调用方校验过）。
pub struct NewPrice {
    pub tenant_id: Option<Uuid>,
    pub model_id: Uuid,
    pub model_name: String,
    pub currency: String,
    pub input_per_million: i64,
    pub output_per_million: i64,
    pub from: DateTime<FixedOffset>,
    pub to: Option<DateTime<FixedOffset>>,
}

/// 列表条件（已从 DTO 解析校验）。
#[derive(Debug, Clone, Default)]
pub struct PriceScope {
    pub tenant_id: Option<Uuid>,
    pub model_id: Option<Uuid>,
    pub active_only: bool,
    pub include_archived: bool,
}

/// 按条件列出价目：`effectiveFrom` 倒序，同一起点按 id 倒序（分页外也稳定）。
///
/// # Errors
/// 数据库读取失败。
pub async fn list<C: ConnectionTrait>(
    conn: &C,
    filter: &PriceScope,
    now: DateTime<FixedOffset>,
    limit: u64,
) -> Result<Vec<billing_price::Model>, DbErr> {
    let mut query = billing_price::Entity::find();
    if let Some(tenant_id) = filter.tenant_id {
        query = query.filter(billing_price::Column::TenantId.eq(tenant_id));
    }
    if let Some(model_id) = filter.model_id {
        query = query.filter(billing_price::Column::ModelId.eq(model_id));
    }
    if !filter.include_archived {
        query = query.filter(billing_price::Column::ArchivedAt.is_null());
    }
    if filter.active_only {
        query = query.filter(
            Condition::all()
                .add(billing_price::Column::EffectiveFrom.lte(now))
                .add(
                    Condition::any()
                        .add(billing_price::Column::EffectiveTo.is_null())
                        .add(billing_price::Column::EffectiveTo.gt(now)),
                ),
        );
    }
    query
        .order_by_desc(billing_price::Column::EffectiveFrom)
        .order_by_desc(billing_price::Column::Id)
        .limit(limit)
        .all(conn)
        .await
}

/// 按 id 取一行；不存在返回 `None`。
///
/// # Errors
/// 数据库读取失败。
pub async fn find<C: ConnectionTrait>(
    conn: &C,
    id: Uuid,
) -> Result<Option<billing_price::Model>, DbErr> {
    billing_price::Entity::find_by_id(id).one(conn).await
}

/// 同一 `(租户, 型号)` 下的全部未归档行（平台默认价与租户专属价各自判重）。
///
/// # Errors
/// 数据库读取失败。
pub async fn windows_of<C: ConnectionTrait>(
    conn: &C,
    tenant_id: Option<Uuid>,
    model_id: Uuid,
) -> Result<Vec<billing_price::Model>, DbErr> {
    let tenant_filter = match tenant_id {
        Some(id) => billing_price::Column::TenantId.eq(id),
        None => billing_price::Column::TenantId.is_null(),
    };
    billing_price::Entity::find()
        .filter(billing_price::Column::ModelId.eq(model_id))
        .filter(tenant_filter)
        .filter(billing_price::Column::ArchivedAt.is_null())
        .all(conn)
        .await
}

/// # Errors
/// 数据库写入失败。
pub async fn insert<C: ConnectionTrait>(
    conn: &C,
    new: NewPrice,
    actor: Uuid,
) -> Result<billing_price::Model, DbErr> {
    let now = Utc::now().fixed_offset();
    billing_price::ActiveModel {
        id: Set(Uuid::new_v4()),
        tenant_id: Set(new.tenant_id),
        model_id: Set(new.model_id),
        model_name: Set(new.model_name),
        currency: Set(new.currency),
        input_price_per_million: Set(new.input_per_million),
        output_price_per_million: Set(new.output_per_million),
        effective_from: Set(new.from),
        effective_to: Set(new.to),
        archived_at: Set(None),
        created_at: Set(now),
        creator: Set(Some(actor)),
        updated_at: Set(now),
        updater: Set(Some(actor)),
    }
    .insert(conn)
    .await
}

/// 写回可变列（`modelName` 快照与窗口终点）；`None` 表示该列不动。
///
/// # Errors
/// 数据库写入失败。
pub async fn save<C: ConnectionTrait>(
    conn: &C,
    row: billing_price::Model,
    model_name: Option<String>,
    effective_to: Option<Option<DateTime<FixedOffset>>>,
    actor: Uuid,
) -> Result<billing_price::Model, DbErr> {
    let mut active: billing_price::ActiveModel = row.into();
    if let Some(name) = model_name {
        active.model_name = Set(name);
    }
    if let Some(end) = effective_to {
        active.effective_to = Set(end);
    }
    active.updated_at = Set(Utc::now().fixed_offset());
    active.updater = Set(Some(actor));
    active.update(conn).await
}

/// 软删除：不再参与取价，但历史对账仍指向它。已归档的行不再改动。
///
/// # Errors
/// 数据库写入失败。
pub async fn archive<C: ConnectionTrait>(conn: &C, id: Uuid, actor: Uuid) -> Result<(), DbErr> {
    let Some(row) = find(conn, id).await? else {
        return Ok(());
    };
    if row.archived_at.is_some() {
        return Ok(());
    }
    let now = Utc::now().fixed_offset();
    let mut active: billing_price::ActiveModel = row.into();
    active.archived_at = Set(Some(now));
    active.updated_at = Set(now);
    active.updater = Set(Some(actor));
    active.update(conn).await?;
    Ok(())
}
