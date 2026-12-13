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

/// 新建 / 改价前的**写入闸门**：同 `(租户, 型号)` 的判重必须串行。
///
/// 为什么需要：`ensure_no_overlap` 是「先查再写」，两条并发请求在各自事务里都读不到对方
/// 的行（READ COMMITTED），于是两个重叠窗口都能落库，事后取价就成了未定义行为。
/// 事务级 advisory lock 只锁这一对 `(租户, 型号)` 的 key，粒度足够细，也不会死锁
/// （一个事务只取一把）。
///
/// key 用 FNV-1a 手算而不是 `DefaultHasher`：后者不保证跨版本稳定，而多副本之间必须
/// 算出同一个 key。
///
/// # Errors
/// 数据库执行失败。
pub async fn lock_scope<C: ConnectionTrait>(
    conn: &C,
    tenant_id: Option<Uuid>,
    model_id: Uuid,
) -> Result<(), DbErr> {
    let key = scope_lock_key(tenant_id, model_id);
    conn.execute_raw(sea_orm::Statement::from_sql_and_values(
        sea_orm::DatabaseBackend::Postgres,
        "SELECT pg_advisory_xact_lock($1)",
        [key.into()],
    ))
    .await
    .map(|_| ())
}

/// `(租户, 型号)` → advisory lock key。全 0 租户表示平台默认价（`tenantID IS NULL`）。
fn scope_lock_key(tenant_id: Option<Uuid>, model_id: Uuid) -> i64 {
    const FNV_OFFSET: u64 = 0xcbf2_9ce4_8422_2325;
    const FNV_PRIME: u64 = 0x0000_0100_0000_01b3;
    let mut bytes = [0u8; 32];
    if let Some(tenant) = tenant_id {
        bytes[..16].copy_from_slice(tenant.as_bytes());
    }
    bytes[16..].copy_from_slice(model_id.as_bytes());
    let mut hash = FNV_OFFSET;
    for byte in bytes {
        hash ^= u64::from(byte);
        hash = hash.wrapping_mul(FNV_PRIME);
    }
    hash as i64
}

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

#[cfg(test)]
mod tests {
    use super::*;

    fn model() -> Uuid {
        Uuid::parse_str("25172148-185d-4371-9162-00e2e4c6c4cd").expect("uuid")
    }

    fn tenant() -> Uuid {
        Uuid::parse_str("1d32e869-5782-4ccd-9e8a-fae816346d52").expect("uuid")
    }

    /// 与 `scope_lock_key` 等价的参考实现：测试里独立写一遍，防止「改实现顺手改断言」。
    fn reference_key(tenant_id: Option<Uuid>, model_id: Uuid) -> i64 {
        let mut input: Vec<u8> = Vec::with_capacity(32);
        input.extend_from_slice(&tenant_id.map_or([0u8; 16], |t| *t.as_bytes()));
        input.extend_from_slice(model_id.as_bytes());
        let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
        for byte in input {
            hash ^= u64::from(byte);
            hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
        }
        hash as i64
    }

    #[test]
    fn scope_lock_key_is_stable_across_replicas() {
        // 多副本必须算出同一个 key，否则 advisory lock 锁不上同一把
        assert_eq!(scope_lock_key(None, model()), reference_key(None, model()));
        assert_eq!(
            scope_lock_key(Some(tenant()), model()),
            reference_key(Some(tenant()), model())
        );
    }

    #[test]
    fn scope_lock_key_separates_tenants_and_models() {
        // 不同 (租户, 型号) 不能互相排队
        assert_ne!(
            scope_lock_key(None, model()),
            scope_lock_key(Some(tenant()), model())
        );
        let other = Uuid::parse_str("44444444-4444-4444-8444-444444444442").expect("uuid");
        assert_ne!(scope_lock_key(None, model()), scope_lock_key(None, other));
    }
}
