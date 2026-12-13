//! 定时任务台账的读写。
//!
//! 本模块只回答「查哪些行、写哪些列」，返回 [`DbErr`]：错误码与文案是业务层的事，
//! 认领用 CAS（`WHERE id = ? AND nextRunAt = ?`）这条并发约定也留在这里——它属于行状态机，
//! 不属于排期计算。

use chrono::{DateTime, FixedOffset, Utc};
use entity::scheduled_job::{self, Entity as Jobs};
use sea_orm::{
    ActiveModelTrait, ColumnTrait, ConnectionTrait, DbErr, EntityTrait, QueryFilter, QueryOrder,
    QuerySelect, Set,
};
use uuid::Uuid;

/// 一次整体替换要写的列（`save` 语义：调用方已经算好了全部值）。
pub struct JobWrite {
    pub name: String,
    pub prompt: String,
    pub cron: String,
    pub timezone: String,
    pub enabled: bool,
    pub run_as_kind: String,
    pub run_as_user_id: Option<Uuid>,
    pub next_run_at: Option<i64>,
}

/// 局部更新：`None` 表示该列不动（`run_as_user_id` 的双层 `Option` = 「改不改」×「改成什么」）。
#[derive(Default)]
pub struct JobPatch {
    pub name: Option<String>,
    pub prompt: Option<String>,
    pub cron: String,
    pub timezone: String,
    pub enabled: bool,
    pub run_as_kind: Option<String>,
    pub run_as_user_id: Option<Option<Uuid>>,
    pub next_run_at: Option<i64>,
}

/// # Errors
/// 数据库读取失败。
pub async fn list_for_tenant(
    tx: &impl ConnectionTrait,
    tenant_id: Uuid,
) -> Result<Vec<scheduled_job::Model>, DbErr> {
    Jobs::find()
        .filter(scheduled_job::Column::TenantId.eq(tenant_id))
        .order_by_asc(scheduled_job::Column::CreatedAt)
        .all(tx)
        .await
}

/// # Errors
/// 数据库读取失败。
pub async fn find_for_tenant(
    tx: &impl ConnectionTrait,
    tenant_id: Uuid,
    id: Uuid,
) -> Result<Option<scheduled_job::Model>, DbErr> {
    Jobs::find_by_id(id)
        .filter(scheduled_job::Column::TenantId.eq(tenant_id))
        .one(tx)
        .await
}

/// # Errors
/// 数据库写入失败。
pub async fn insert(
    tx: &impl ConnectionTrait,
    model: scheduled_job::Model,
) -> Result<scheduled_job::Model, DbErr> {
    scheduled_job::ActiveModel::from(model).insert(tx).await
}

/// 整体替换可编辑列。
///
/// # Errors
/// 数据库写入失败。
pub async fn save(
    tx: &impl ConnectionTrait,
    row: scheduled_job::Model,
    write: JobWrite,
    now: DateTime<FixedOffset>,
) -> Result<scheduled_job::Model, DbErr> {
    let mut active: scheduled_job::ActiveModel = row.into();
    active.name = Set(write.name);
    active.prompt = Set(write.prompt);
    active.cron = Set(write.cron);
    active.timezone = Set(write.timezone);
    active.enabled = Set(write.enabled);
    active.run_as_kind = Set(write.run_as_kind);
    active.run_as_user_id = Set(write.run_as_user_id);
    active.next_run_at = Set(write.next_run_at);
    active.updated_at = Set(now);
    active.update(tx).await
}

/// 部分列更新。
///
/// # Errors
/// 数据库写入失败。
pub async fn patch(
    tx: &impl ConnectionTrait,
    row: scheduled_job::Model,
    patch: JobPatch,
    now: DateTime<FixedOffset>,
) -> Result<scheduled_job::Model, DbErr> {
    let mut active: scheduled_job::ActiveModel = row.into();
    if let Some(name) = patch.name {
        active.name = Set(name);
    }
    if let Some(prompt) = patch.prompt {
        active.prompt = Set(prompt);
    }
    if let Some(kind) = patch.run_as_kind {
        active.run_as_kind = Set(kind);
    }
    if let Some(user_id) = patch.run_as_user_id {
        active.run_as_user_id = Set(user_id);
    }
    active.cron = Set(patch.cron);
    active.timezone = Set(patch.timezone);
    active.enabled = Set(patch.enabled);
    active.next_run_at = Set(patch.next_run_at);
    active.updated_at = Set(now);
    active.update(tx).await
}

/// 删除本租户的一行，返回受影响行数。
///
/// # Errors
/// 数据库写入失败。
pub async fn delete_for_tenant(
    tx: &impl ConnectionTrait,
    tenant_id: Uuid,
    id: Uuid,
) -> Result<u64, DbErr> {
    scheduled_job::Entity::delete_many()
        .filter(scheduled_job::Column::Id.eq(id))
        .filter(scheduled_job::Column::TenantId.eq(tenant_id))
        .exec(tx)
        .await
        .map(|result| result.rows_affected)
}

/// 到期且启用的任务（跨租户，调用方必须已在平台事务里）。
///
/// # Errors
/// 数据库读取失败。
pub async fn due(
    tx: &impl ConnectionTrait,
    now_ms: i64,
    limit: u64,
) -> Result<Vec<scheduled_job::Model>, DbErr> {
    Jobs::find()
        .filter(scheduled_job::Column::Enabled.eq(true))
        .filter(scheduled_job::Column::NextRunAt.lte(now_ms))
        .order_by_asc(scheduled_job::Column::NextRunAt)
        .limit(limit)
        .all(tx)
        .await
}

/// CAS 认领一行：只有还停在 `expected_next_run` 时才会被推进，返回受影响行数。
///
/// # Errors
/// 数据库写入失败。
pub async fn claim(
    tx: &impl ConnectionTrait,
    id: Uuid,
    expected_next_run: Option<i64>,
    next_run_at: i64,
    now_ms: i64,
    running_status: &str,
) -> Result<u64, DbErr> {
    use sea_orm::sea_query::Expr;

    scheduled_job::Entity::update_many()
        .col_expr(
            scheduled_job::Column::NextRunAt,
            Expr::value(Some(next_run_at)),
        )
        .col_expr(scheduled_job::Column::LastRunAt, Expr::value(Some(now_ms)))
        .col_expr(
            scheduled_job::Column::LastStatus,
            Expr::value(Some(running_status.to_owned())),
        )
        .col_expr(
            scheduled_job::Column::UpdatedAt,
            Expr::value(Utc::now().fixed_offset()),
        )
        .filter(scheduled_job::Column::Id.eq(id))
        .filter(scheduled_job::Column::NextRunAt.eq(expected_next_run))
        .exec(tx)
        .await
        .map(|result| result.rows_affected)
}

/// 回写一次执行结果。
///
/// # Errors
/// 数据库写入失败。
pub async fn finish(
    tx: &impl ConnectionTrait,
    id: Uuid,
    status: &str,
    error: Option<&str>,
    task_id: Option<Uuid>,
) -> Result<(), DbErr> {
    let active = scheduled_job::ActiveModel {
        id: Set(id),
        last_status: Set(Some(status.to_owned())),
        last_error: Set(error.map(str::to_owned)),
        last_task_id: Set(task_id),
        updated_at: Set(Utc::now().fixed_offset()),
        ..Default::default()
    };
    active.update(tx).await.map(|_| ())
}
