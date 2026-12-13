//! 对账取数：把 `gateway_usage` / `billing_price` / `gateway_model` / `payment_order`
//! 聚合成 [`Loaded`]，再由 [`crate::reconcile`] 算出结论。
//!
//! 「怎么算」在 [`crate::report`]（纯函数、无需数据库）；「取哪些行、按什么分组」在这里。
//! 取价用 `LEFT JOIN LATERAL ... LIMIT 1` 而不是先捞全量价目在内存里匹配：匹配规则
//! （时间点 + 租户优先级）只写一次在 SQL 里，内存里再实现一遍迟早会漂移。

use chrono::{DateTime, FixedOffset, Utc};
use sea_orm::{ConnectionTrait, DatabaseBackend, DbErr, QueryResult, Statement};
use uuid::Uuid;

use crate::order::OrderStatus;
use crate::report::{AppliedPrice, FailedGroup, OrderGroup, OrderRef, UsageGroup};

/// 报告里最多点名多少条订单。
pub const ORDER_REF_LIMIT: u64 = 500;

/// 取数窗口（毫秒时间戳，左闭右开；`tenant_id = None` = 全平台）。
#[derive(Debug, Clone, Copy)]
pub struct Query {
    pub from_millis: i64,
    pub to_millis: i64,
    pub tenant_id: Option<Uuid>,
}

/// 一次取全的五组数据。
pub struct Loaded {
    pub usage: Vec<UsageGroup>,
    pub failed: Vec<FailedGroup>,
    pub orders: Vec<OrderGroup>,
    pub unactivated: Vec<OrderRef>,
    pub remarked: Vec<OrderRef>,
}

/// 需要在报告里点名的订单类别。
#[derive(Debug, Clone, Copy)]
enum OrderRefKind {
    /// 已收款但没开通订阅：钱到了、服务没给，必须有人看一眼。
    Unactivated,
    /// 备注非空：通常是人工介入（补单、退款说明）留下的痕迹。
    Remarked,
}

/// 取全五组数据。
///
/// # Errors
/// 任一聚合查询失败。
pub async fn load<C: ConnectionTrait>(conn: &C, query: &Query) -> Result<Loaded, DbErr> {
    Ok(Loaded {
        usage: usage_groups(conn, query).await?,
        failed: failed_groups(conn, query).await?,
        orders: order_groups(conn, query).await?,
        unactivated: order_refs(conn, query, OrderRefKind::Unactivated).await?,
        remarked: order_refs(conn, query, OrderRefKind::Remarked).await?,
    })
}

/// 用量分组：按「租户 × 型号 × 命中的价目」聚合，并在同一行里挂上当时生效的单价。
async fn usage_groups<C: ConnectionTrait>(
    conn: &C,
    query: &Query,
) -> Result<Vec<UsageGroup>, DbErr> {
    const SQL: &str = r#"
SELECT u."tenantID"                                            AS tenant_id,
       u."modelID"                                             AS model_id,
       p.id                                                    AS price_id,
       p.currency                                              AS price_currency,
       p."inputPricePerMillion"                                AS price_input,
       p."outputPricePerMillion"                               AS price_output,
       COALESCE(m.label, m.name)                               AS model_name,
       SUM(u."promptTokens")::bigint                           AS prompt_tokens,
       SUM(u."completionTokens")::bigint                       AS completion_tokens,
       COUNT(*)::bigint                                        AS requests
FROM gateway_usage u
LEFT JOIN gateway_model m ON m.id = u."modelID"
LEFT JOIN LATERAL (
    SELECT bp.id, bp.currency, bp."inputPricePerMillion", bp."outputPricePerMillion"
    FROM billing_price bp
    WHERE bp."modelID" = u."modelID"
      AND bp."archivedAt" IS NULL
      AND (bp."tenantID" IS NULL OR bp."tenantID" = u."tenantID")
      AND bp."effectiveFrom" <= u."createdAt"
      AND (bp."effectiveTo" IS NULL OR u."createdAt" < bp."effectiveTo")
    ORDER BY (bp."tenantID" IS NULL), bp."effectiveFrom" DESC, bp.id
    LIMIT 1
) p ON TRUE
WHERE u."status" = 'OK'
  AND u."createdAt" >= $1
  AND u."createdAt" < $2
  AND ($3::uuid IS NULL OR u."tenantID" = $3::uuid)
GROUP BY u."tenantID", u."modelID", p.id, p.currency,
         p."inputPricePerMillion", p."outputPricePerMillion", m.label, m.name
ORDER BY u."tenantID", u."modelID"
"#;
    let rows = run(conn, SQL, query).await?;
    let mut groups = Vec::with_capacity(rows.len());
    for row in &rows {
        let price_id: Option<Uuid> = row.try_get_by_index(2)?;
        let price_currency: Option<String> = row.try_get_by_index(3)?;
        let price_input: Option<i64> = row.try_get_by_index(4)?;
        let price_output: Option<i64> = row.try_get_by_index(5)?;
        groups.push(UsageGroup {
            tenant_id: row.try_get_by_index(0)?,
            model_id: row.try_get_by_index(1)?,
            model_name: row.try_get_by_index(6)?,
            prompt_tokens: row.try_get_by_index(7)?,
            completion_tokens: row.try_get_by_index(8)?,
            requests: row.try_get_by_index(9)?,
            // 价目 id 为 null 就是没定价：三个价目列同生同灭，用 id 做判据即可
            price: price_id.map(|id| AppliedPrice {
                id,
                currency: price_currency.unwrap_or_default(),
                input_per_million: price_input.unwrap_or_default(),
                output_per_million: price_output.unwrap_or_default(),
            }),
        });
    }
    Ok(groups)
}

/// 未计入的用量：`status != 'OK'` 的请求只计数不折算金额。
///
/// 这是**有意**的口径：失败的请求没有交付，收钱没有依据；但它也不是「不用管」——
/// 全量失败说明上游有问题，所以单独统计出来给人看。
async fn failed_groups<C: ConnectionTrait>(
    conn: &C,
    query: &Query,
) -> Result<Vec<FailedGroup>, DbErr> {
    const SQL: &str = r#"
SELECT u."tenantID"          AS tenant_id,
       u."status"            AS status,
       COUNT(*)::bigint      AS requests
FROM gateway_usage u
WHERE u."status" <> 'OK'
  AND u."createdAt" >= $1
  AND u."createdAt" < $2
  AND ($3::uuid IS NULL OR u."tenantID" = $3::uuid)
GROUP BY u."tenantID", u."status"
ORDER BY u."tenantID", u."status"
"#;
    let rows = run(conn, SQL, query).await?;
    let mut groups = Vec::with_capacity(rows.len());
    for row in &rows {
        groups.push(FailedGroup {
            tenant_id: row.try_get_by_index(0)?,
            status: row.try_get_by_index(1)?,
            requests: row.try_get_by_index(2)?,
        });
    }
    Ok(groups)
}

/// 已支付订单合计。订单按**收款时刻**（`paidAt`，缺失时退到 `updatedAt`）落窗口：
/// 下单时间不等于到账时间，把未付款时点的单据算进收入会凭空多出一笔账。
async fn order_groups<C: ConnectionTrait>(
    conn: &C,
    query: &Query,
) -> Result<Vec<OrderGroup>, DbErr> {
    const SQL: &str = r#"
SELECT o."tenantID"                                    AS tenant_id,
       o.currency                                      AS currency,
       SUM(o.amount)::bigint                           AS amount,
       COUNT(*)::bigint                                AS orders
FROM payment_order o
WHERE o.status = $4
  AND o."archivedAt" IS NULL
  AND COALESCE(o."paidAt", o."updatedAt") >= $1
  AND COALESCE(o."paidAt", o."updatedAt") < $2
  AND ($3::uuid IS NULL OR o."tenantID" = $3::uuid)
GROUP BY o."tenantID", o.currency
ORDER BY o."tenantID", o.currency
"#;
    let rows = run(conn, SQL, query).await?;
    let mut groups = Vec::with_capacity(rows.len());
    for row in &rows {
        let tenant_id: Option<Uuid> = row.try_get_by_index(0)?;
        groups.push(OrderGroup {
            // 订单一定有租户；这里只是为了跟内核的 `Uuid` 对齐，缺了就当空值跳过
            tenant_id: tenant_id.unwrap_or_default(),
            currency: row.try_get_by_index(1)?,
            amount: row.try_get_by_index(2)?,
            orders: row.try_get_by_index(3)?,
        });
    }
    Ok(groups)
}

async fn order_refs<C: ConnectionTrait>(
    conn: &C,
    query: &Query,
    kind: OrderRefKind,
) -> Result<Vec<OrderRef>, DbErr> {
    // 两种取样的窗口条件与 ORDER BY 完全一致，只有 WHERE 的差异，因此共用一份 SQL 骨架。
    let condition = match kind {
        OrderRefKind::Unactivated => r#"o."subscriptionID" IS NULL"#,
        OrderRefKind::Remarked => r#"o.remark IS NOT NULL AND btrim(o.remark) <> ''"#,
    };
    let sql = format!(
        r#"
SELECT o."orderNo"                                     AS order_no,
       o."tenantID"                                    AS tenant_id,
       o.amount                                        AS amount,
       o.remark                                        AS remark
FROM payment_order o
WHERE {condition}
  AND o."archivedAt" IS NULL
  AND COALESCE(o."paidAt", o."updatedAt") >= $1
  AND COALESCE(o."paidAt", o."updatedAt") < $2
  AND ($3::uuid IS NULL OR o."tenantID" = $3::uuid)
ORDER BY COALESCE(o."paidAt", o."updatedAt") DESC, o."orderNo"
LIMIT {ORDER_REF_LIMIT}
"#
    );
    let rows = run(conn, &sql, query).await?;
    let mut refs = Vec::with_capacity(rows.len());
    for row in &rows {
        let tenant_id: Option<Uuid> = row.try_get_by_index(1)?;
        let Some(tenant_id) = tenant_id else {
            continue;
        };
        refs.push(OrderRef {
            order_no: row.try_get_by_index(0)?,
            tenant_id,
            amount: row.try_get_by_index(2)?,
            detail: row.try_get_by_index(3)?,
        });
    }
    Ok(refs)
}

/// 各条聚合查询共用的执行壳：绑定 `[from, to, tenant(null = 全平台), 已支付]` 四个参数。
async fn run<C: ConnectionTrait>(
    conn: &C,
    sql: &str,
    query: &Query,
) -> Result<Vec<QueryResult>, DbErr> {
    let statement = Statement::from_sql_and_values(
        DatabaseBackend::Postgres,
        sql,
        [
            to_fixed(query.from_millis).into(),
            to_fixed(query.to_millis).into(),
            query.tenant_id.into(),
            // 与写入侧同一个词汇：SQL 里不再硬编码 'PAID'
            OrderStatus::Paid.as_str().into(),
        ],
    );
    conn.query_all_raw(statement).await
}

fn to_fixed(millis: i64) -> DateTime<FixedOffset> {
    DateTime::<Utc>::from_timestamp_millis(millis)
        .unwrap_or(DateTime::<Utc>::UNIX_EPOCH)
        .fixed_offset()
}
