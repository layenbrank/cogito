//! `payment_order` / `subscription` 的读写（事务由调用方提供）。
//!
//! 两张表都有行级策略：订单按租户、订阅按租户，可见性来自作用域而不是这里的 `WHERE`。
//! 所以本模块**不开事务、不决定身份**——调用方（`TenantCtx` / `PaymentNotifyScope` /
//! 热点只读包装）已经把作用域建好了，这里只负责「查什么、写什么」。
//!
//! 与 `money` / `price` / `report` 的分工：那三个是**纯口径**（不碰数据库），本模块是**行操作**。
//! 状态迁移规则仍来自 `order` / `subscription` 两个模块，这里只执行它们算出的结果。

use chrono::{DateTime, FixedOffset, Utc};
use entity::{payment_order, subscription};
use sea_orm::{
    ActiveModelTrait, ColumnTrait, DatabaseTransaction, EntityTrait, QueryFilter, QueryOrder,
    QuerySelect, Set,
};
use uuid::Uuid;

use crate::order::OrderStatus;
use crate::subscription::{Retirement, SubscriptionStatus, retirement};

/// 新建订单的输入（金额 / 时长都是**下单时的快照**，之后一律以行为准）。
pub struct NewOrder {
    pub order_no: String,
    pub tenant_id: Uuid,
    pub user_id: Uuid,
    pub plan: String,
    pub channel: String,
    pub amount: i64,
    pub currency: String,
    pub duration_days: Option<i32>,
    /// 支付时限（超过即惰性关单）
    pub expires_at: DateTime<FixedOffset>,
}

/// 按订单号取单（未归档）。
///
/// 不带 `tenantID` 条件：作用域已经把可见行限定在当前租户 / 当前订单。
///
/// # Errors
/// 数据库读取失败。
pub async fn find_order(
    tx: &DatabaseTransaction,
    order_no: &str,
) -> Result<Option<payment_order::Model>, sea_orm::DbErr> {
    payment_order::Entity::find()
        .filter(payment_order::Column::OrderNo.eq(order_no))
        .filter(payment_order::Column::ArchivedAt.is_null())
        .one(tx)
        .await
}

/// 按主键取单。
///
/// # Errors
/// 数据库读取失败。
pub async fn find_order_by_id(
    tx: &DatabaseTransaction,
    id: Uuid,
) -> Result<Option<payment_order::Model>, sea_orm::DbErr> {
    payment_order::Entity::find_by_id(id).one(tx).await
}

/// 复用「同一用户 + 同一档位 + 同一渠道」的未过期待支付订单。
///
/// 反复点「购买」不该产生一堆并行订单；有二维码就复用，没有就补一次下单。
///
/// # Errors
/// 数据库读取失败。
pub async fn find_reusable_pending(
    tx: &DatabaseTransaction,
    user_id: Uuid,
    plan: &str,
    channel: &str,
) -> Result<Option<payment_order::Model>, sea_orm::DbErr> {
    payment_order::Entity::find()
        .filter(payment_order::Column::UserId.eq(user_id))
        .filter(payment_order::Column::Plan.eq(plan))
        .filter(payment_order::Column::Channel.eq(channel))
        .filter(payment_order::Column::Status.eq(OrderStatus::Pending.as_str()))
        .filter(payment_order::Column::ArchivedAt.is_null())
        .one(tx)
        .await
}

/// 落地一张待支付订单。
///
/// # Errors
/// 数据库写入失败（订单号撞号由上游唯一索引拒绝）。
pub async fn insert_order(
    tx: &DatabaseTransaction,
    new: NewOrder,
) -> Result<payment_order::Model, sea_orm::DbErr> {
    let now = Utc::now().fixed_offset();
    payment_order::ActiveModel {
        id: Set(Uuid::new_v4()),
        order_no: Set(new.order_no),
        tenant_id: Set(new.tenant_id),
        user_id: Set(new.user_id),
        plan: Set(new.plan),
        channel: Set(new.channel),
        amount: Set(new.amount),
        currency: Set(new.currency),
        status: Set(OrderStatus::Pending.as_str().to_string()),
        duration_days: Set(new.duration_days),
        transaction_id: Set(None),
        code_url: Set(None),
        subscription_id: Set(None),
        paid_at: Set(None),
        expires_at: Set(new.expires_at),
        remark: Set(None),
        archived_at: Set(None),
        created_at: Set(now),
        creator: Set(Some(new.user_id)),
        updated_at: Set(now),
        updater: Set(Some(new.user_id)),
    }
    .insert(tx)
    .await
}

/// 最近订单（未归档，按创建时间倒序）。
///
/// # Errors
/// 数据库读取失败。
pub async fn list_recent_orders(
    tx: &DatabaseTransaction,
    limit: u64,
) -> Result<Vec<payment_order::Model>, sea_orm::DbErr> {
    payment_order::Entity::find()
        .filter(payment_order::Column::ArchivedAt.is_null())
        .order_by_desc(payment_order::Column::CreatedAt)
        .limit(limit)
        .all(tx)
        .await
}

/// 惰性关单：把**本作用域内**已过支付时限的待支付订单标成 `CLOSED`。
///
/// 返回受影响行数。不需要定时任务 —— 下单、查单、列订单时顺手关掉。
///
/// # Errors
/// 数据库写入失败。
pub async fn close_stale_orders(
    tx: &DatabaseTransaction,
    now: DateTime<FixedOffset>,
) -> Result<u64, sea_orm::DbErr> {
    let result = payment_order::Entity::update_many()
        .col_expr(
            payment_order::Column::Status,
            sea_orm::sea_query::Expr::value(OrderStatus::Closed.as_str()),
        )
        .col_expr(
            payment_order::Column::Remark,
            sea_orm::sea_query::Expr::value("超时未支付"),
        )
        .col_expr(
            payment_order::Column::UpdatedAt,
            sea_orm::sea_query::Expr::value(now),
        )
        .filter(payment_order::Column::Status.eq(OrderStatus::Pending.as_str()))
        .filter(payment_order::Column::ExpiresAt.lte(now))
        .filter(payment_order::Column::ArchivedAt.is_null())
        .exec(tx)
        .await?;
    Ok(result.rows_affected)
}

/// 把订单**条件更新**成 `PAID`：只有 [`OrderStatus::SETTLEABLE`] 里的状态能被翻转。
///
/// 返回受影响行数。并发回调只有一次能拿到 1，其余拿到 0 —— 核销的幂等就建立在这上面，
/// 所以这里必须是单条 `UPDATE ... WHERE status IN (...)`，不能改成「先读后写」。
///
/// # Errors
/// 数据库写入失败。
pub async fn flip_to_paid(
    tx: &DatabaseTransaction,
    id: Uuid,
    now: DateTime<FixedOffset>,
) -> Result<u64, sea_orm::DbErr> {
    let result = payment_order::Entity::update_many()
        .col_expr(
            payment_order::Column::Status,
            sea_orm::sea_query::Expr::value(OrderStatus::Paid.as_str()),
        )
        .col_expr(
            payment_order::Column::PaidAt,
            sea_orm::sea_query::Expr::value(now),
        )
        .col_expr(
            payment_order::Column::UpdatedAt,
            sea_orm::sea_query::Expr::value(now),
        )
        .filter(payment_order::Column::Id.eq(id))
        .filter(
            payment_order::Column::Status
                .is_in(OrderStatus::SETTLEABLE.map(|status| status.as_str())),
        )
        .exec(tx)
        .await?;
    Ok(result.rows_affected)
}

/// 写入支付二维码。
///
/// # Errors
/// 数据库写入失败。
pub async fn save_code_url(
    tx: &DatabaseTransaction,
    order: payment_order::Model,
    code_url: String,
) -> Result<payment_order::Model, sea_orm::DbErr> {
    let mut active: payment_order::ActiveModel = order.into();
    active.code_url = Set(Some(code_url));
    active.updated_at = Set(Utc::now().fixed_offset());
    active.update(tx).await
}

/// 关单并留下原因；`updater` 记进审计列（匿名回调不传）。
///
/// # Errors
/// 数据库写入失败。
pub async fn mark_closed(
    tx: &DatabaseTransaction,
    order: payment_order::Model,
    remark: &str,
    updater: Option<Uuid>,
) -> Result<payment_order::Model, sea_orm::DbErr> {
    let now = Utc::now().fixed_offset();
    let mut active: payment_order::ActiveModel = order.into();
    active.status = Set(OrderStatus::Closed.as_str().to_string());
    active.remark = Set(Some(remark.to_string()));
    active.updated_at = Set(now);
    if updater.is_some() {
        active.updater = Set(updater);
    }
    active.update(tx).await
}

/// 只写备注，不改状态（「已收款但开通失败」「金额不符」这类待人工核对的情况）。
///
/// # Errors
/// 数据库写入失败。
pub async fn set_remark(
    tx: &DatabaseTransaction,
    id: Uuid,
    remark: &str,
) -> Result<(), sea_orm::DbErr> {
    payment_order::Entity::update_many()
        .col_expr(
            payment_order::Column::Remark,
            sea_orm::sea_query::Expr::value(remark),
        )
        .col_expr(
            payment_order::Column::UpdatedAt,
            sea_orm::sea_query::Expr::value(Utc::now().fixed_offset()),
        )
        .filter(payment_order::Column::Id.eq(id))
        .exec(tx)
        .await?;
    Ok(())
}

/// 核销收尾：订单 → `PAID` + 绑定订阅。
///
/// * `transaction_id`：上游交易号；`None` = 保留行上已有的
/// * `remark`：`Some` = 覆盖（迟到支付 / 人工备注）；`None` = 保留
/// * `paid_at`：保留行上已有的，没有才用 `now`（核销发生在到账之后，不能把到账时间往后挪）
///
/// # Errors
/// 数据库写入失败。
pub async fn complete_activation(
    tx: &DatabaseTransaction,
    order: payment_order::Model,
    subscription_id: Option<Uuid>,
    transaction_id: Option<String>,
    remark: Option<String>,
    now: DateTime<FixedOffset>,
) -> Result<payment_order::Model, sea_orm::DbErr> {
    let mut active: payment_order::ActiveModel = order.into();
    let previous_transaction_id = active.transaction_id.take().flatten();
    let previous_paid_at = active.paid_at.take().flatten();
    let previous_remark = active.remark.take().flatten();
    active.status = Set(OrderStatus::Paid.as_str().to_string());
    active.transaction_id = Set(transaction_id.or(previous_transaction_id));
    active.subscription_id = Set(subscription_id);
    active.remark = Set(remark.or(previous_remark));
    active.paid_at = Set(previous_paid_at.or(Some(now)));
    active.updated_at = Set(now);
    active.update(tx).await
}

/// 本作用域内状态为 `ACTIVE` 的订阅（未按时间过滤），按创建时间倒序。
///
/// 时间过滤交给 [`crate::in_effect`]：作用域负责「看得见哪些行」，
/// 领域规则负责「哪一行还生效」。
///
/// # Errors
/// 数据库读取失败。
pub async fn list_active(
    tx: &DatabaseTransaction,
) -> Result<Vec<subscription::Model>, sea_orm::DbErr> {
    subscription::Entity::find()
        .filter(subscription::Column::Status.eq(SubscriptionStatus::Active.as_str()))
        .filter(subscription::Column::ArchivedAt.is_null())
        .order_by_desc(subscription::Column::CreatedAt)
        .all(tx)
        .await
}

/// 本作用域内的全部订阅历史（含已取消 / 已到期），按创建时间倒序。
///
/// 与 [`list_active`] 的差别只是没有状态过滤：主键之外的可见性仍由作用域决定。
///
/// # Errors
/// 数据库读取失败。
pub async fn list_history(
    tx: &DatabaseTransaction,
) -> Result<Vec<subscription::Model>, sea_orm::DbErr> {
    subscription::Entity::find()
        .order_by_desc(subscription::Column::CreatedAt)
        .all(tx)
        .await
}

/// 按主键取订阅。
///
/// # Errors
/// 数据库读取失败。
pub async fn find_subscription(
    tx: &DatabaseTransaction,
    id: Uuid,
) -> Result<Option<subscription::Model>, sea_orm::DbErr> {
    subscription::Entity::find_by_id(id).one(tx).await
}

/// 新订阅的输入。
pub struct NewSubscription {
    pub tenant_id: Uuid,
    pub plan: String,
    /// `None` = 永久有效
    pub expires_at: Option<DateTime<FixedOffset>>,
}

/// 插入一条 `ACTIVE` 订阅（创建即生效，`createdAt` 就是生效时间）。
///
/// 「同一租户同一时刻最多一条 ACTIVE」由部分唯一索引保证：并发开通时后到的一条会被数据库拒绝，
/// 调用方据此回 409（而不是先查再插，那样两个并发都能查到「没有生效订阅」）。
///
/// # Errors
/// 数据库写入失败（含唯一索引冲突）。
pub async fn insert_subscription(
    tx: &DatabaseTransaction,
    new: NewSubscription,
    actor: Uuid,
) -> Result<subscription::Model, sea_orm::DbErr> {
    let now = Utc::now().fixed_offset();
    subscription::ActiveModel {
        id: Set(Uuid::new_v4()),
        tenant_id: Set(new.tenant_id),
        plan: Set(new.plan),
        status: Set(SubscriptionStatus::Active.as_str().to_string()),
        expires_at: Set(new.expires_at),
        archived_at: Set(None),
        created_at: Set(now),
        creator: Set(Some(actor)),
        updated_at: Set(now),
        updater: Set(Some(actor)),
    }
    .insert(tx)
    .await
}

/// 让旧订阅给新订阅让位：按 [`retirement`] 的结论归档。
///
/// 已过期的记 `EXPIRED`（有效期不动）；仍在有效期内的记 `CANCELED` 并把有效期截断到 `now`
/// —— 新订阅即刻接管，续费不浪费剩余天数。
///
/// # Errors
/// 数据库写入失败。
pub async fn retire_active(
    tx: &DatabaseTransaction,
    now: DateTime<FixedOffset>,
    actor: Uuid,
) -> Result<(), sea_orm::DbErr> {
    for old in list_active(tx).await? {
        let previous_expiry = old.expires_at;
        let mut active: subscription::ActiveModel = old.into();
        match retirement(previous_expiry, now) {
            Retirement::Expired => {
                active.status = Set(SubscriptionStatus::Expired.as_str().to_string());
            }
            Retirement::Truncated => {
                active.status = Set(SubscriptionStatus::Canceled.as_str().to_string());
                active.expires_at = Set(Some(now));
            }
        }
        active.updated_at = Set(now);
        active.updater = Set(Some(actor));
        active.update(tx).await?;
    }
    Ok(())
}

/// 惰性清理：把已过 `expiresAt` 的 `ACTIVE` 订阅标成 `EXPIRED`。
///
/// 不做定时任务 —— 读订阅列表时顺手清一次。只处理「已过期」这一种收尾：
/// 仍在有效期内的行属于在用订阅，不该被这里改成 `CANCELED`。
///
/// # Errors
/// 数据库写入失败。
pub async fn expire_stale(
    tx: &DatabaseTransaction,
    now: DateTime<FixedOffset>,
) -> Result<(), sea_orm::DbErr> {
    for row in list_active(tx).await? {
        if retirement(row.expires_at, now) == Retirement::Expired {
            let mut active: subscription::ActiveModel = row.into();
            active.status = Set(SubscriptionStatus::Expired.as_str().to_string());
            active.updated_at = Set(now);
            active.update(tx).await?;
        }
    }
    Ok(())
}

/// 取消订阅：置 `CANCELED` 并把有效期截断到 `now`（**不延长**已过期的行）。
///
/// # Errors
/// 数据库写入失败。
pub async fn cancel_subscription(
    tx: &DatabaseTransaction,
    model: subscription::Model,
    now: DateTime<FixedOffset>,
    actor: Uuid,
) -> Result<(), sea_orm::DbErr> {
    let expires_at = crate::cancel_expiry(model.expires_at, now);
    let mut active: subscription::ActiveModel = model.into();
    active.status = Set(SubscriptionStatus::Canceled.as_str().to_string());
    active.expires_at = Set(Some(expires_at));
    active.updated_at = Set(now);
    active.updater = Set(Some(actor));
    active.update(tx).await?;
    Ok(())
}
