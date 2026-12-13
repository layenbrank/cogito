//! 异常台账的读写，含分组 / 汇总用的原生 SQL。
//!
//! `exception` 表在 `scripts/capabilities.ts` 里挂在 `audit` 名下，但它的**领域逻辑只存在于本域**
//! （客户端上报 + 平台运维查询），`audit` crate 从头到尾没有一行代码碰过它。为一个没有任何
//! crate 逻辑的表造一组 crate 函数只会多一层转手，所以读写留在这里，并由
//! [`count_open`] 供运维汇总（console）复用——跨域读走拥有方的数据访问层。

use std::collections::BTreeMap;

use chrono::{DateTime, FixedOffset, Utc};
use entity::exception;
use sea_orm::{
    ActiveModelTrait, ColumnTrait, Condition, ConnectionTrait, DatabaseBackend, DbErr, EntityTrait,
    PaginatorTrait, QueryFilter, QueryOrder, QuerySelect, Set, Statement,
};
use serde_json::Value;
use uuid::Uuid;

use crate::services::exception::error::ReportError;
use crate::services::exception::schema::QueryP;
use crate::utils::db::is_unique_violation;

/// 客户端上报的一行（已校验过的字段）。
pub struct NewException {
    pub event_id: String,
    pub fingerprint: String,
    pub source: String,
    pub level: String,
    pub message: String,
    pub stack: Option<String>,
    pub status: Option<i32>,
    pub method: Option<String>,
    pub url: String,
    pub req_id: Option<String>,
    pub ip: Option<String>,
    pub user_agent: Option<String>,
    pub user_id: Option<String>,
    pub environment: Option<String>,
    pub release: Option<String>,
    pub context: Option<Value>,
    pub timestamp: i64,
}

fn db(err: DbErr) -> ReportError {
    ReportError::Db(err.to_string())
}

// ---------------------------------------------------------------- 写

/// 落一行上报；`eventID` 撞主键即 [`ReportError::DuplicateEvent`]。
///
/// # Errors
/// 同一 `eventID` 重复上报，或数据库写入失败。
pub async fn insert(
    tx: &impl ConnectionTrait,
    new: NewException,
    session_user: Option<Uuid>,
) -> Result<exception::Model, ReportError> {
    exception::ActiveModel {
        id: Set(Uuid::new_v4()),
        event_id: Set(new.event_id),
        fingerprint: Set(new.fingerprint),
        source: Set(new.source),
        level: Set(new.level),
        message: Set(new.message),
        stack: Set(new.stack),
        status: Set(new.status),
        method: Set(new.method),
        url: Set(new.url),
        req_id: Set(new.req_id),
        ip: Set(new.ip),
        user_agent: Set(new.user_agent),
        user_id: Set(new.user_id),
        environment: Set(new.environment),
        release: Set(new.release),
        context: Set(new.context),
        timestamp: Set(new.timestamp),
        received_at: Set(Utc::now().fixed_offset()),
        creator: Set(session_user),
    }
    .insert(tx)
    .await
    .map_err(|err| {
        if is_unique_violation(&err) {
            ReportError::DuplicateEvent
        } else {
            db(err)
        }
    })
}

/// 删除一行，返回是否真的删掉了（`false` = 不存在）。
///
/// # Errors
/// 数据库写入失败。
pub async fn delete(tx: &impl ConnectionTrait, id: Uuid) -> Result<bool, ReportError> {
    let result = exception::Entity::delete_by_id(id)
        .exec(tx)
        .await
        .map_err(db)?;
    Ok(result.rows_affected > 0)
}

// ---------------------------------------------------------------- 读

/// # Errors
/// 数据库读取失败。
pub async fn find(
    tx: &impl ConnectionTrait,
    id: Uuid,
) -> Result<Option<exception::Model>, ReportError> {
    exception::Entity::find_by_id(id).one(tx).await.map_err(db)
}

/// 分页列表（按 `receivedAt` 倒序）；返回本页与总数。
///
/// # Errors
/// 数据库读取失败。
pub async fn list(
    tx: &impl ConnectionTrait,
    query: &QueryP,
    take: u64,
    skip: u64,
) -> Result<(Vec<exception::Model>, u64), ReportError> {
    let filter = build_filter(query, true)?;
    let total = exception::Entity::find()
        .filter(filter.clone())
        .count(tx)
        .await
        .map_err(db)?;
    let rows = exception::Entity::find()
        .filter(filter)
        .order_by_desc(exception::Column::ReceivedAt)
        .limit(take)
        .offset(skip)
        .all(tx)
        .await
        .map_err(db)?;
    Ok((rows, total))
}

/// 出现过上报的来源（去重、升序）。
///
/// # Errors
/// 数据库读取失败。
pub async fn distinct_sources(tx: &impl ConnectionTrait) -> Result<Vec<String>, ReportError> {
    let sql = r"
        SELECT DISTINCT source
        FROM exception
        WHERE source IS NOT NULL AND source <> ''
        ORDER BY source ASC
    ";
    let rows = tx
        .query_all_raw(Statement::from_string(DatabaseBackend::Postgres, sql))
        .await
        .map_err(db)?;
    Ok(rows
        .iter()
        .filter_map(|row| row.try_get::<String>("", "source").ok())
        .collect())
}

/// `level ∈ {fatal, error}` 的行数（运维首页的「未处理异常」）。
///
/// # Errors
/// 数据库读取失败。
pub async fn count_open(tx: &impl ConnectionTrait) -> Result<u64, ReportError> {
    exception::Entity::find()
        .filter(exception::Column::Level.is_in(["fatal", "error"]))
        .count(tx)
        .await
        .map_err(db)
}

/// 按 `fingerprint` 聚合的问题分组；每组取最新一行作为样本。
///
/// # Errors
/// 数据库读取失败。
pub async fn groups(
    tx: &impl ConnectionTrait,
    query: &QueryP,
    take: u64,
    skip: u64,
) -> Result<(Vec<GroupAggregate>, u64), ReportError> {
    let where_sql = filter_sql(query, false)?;
    let total_sql = format!(
        r#"SELECT COUNT(DISTINCT fingerprint)::bigint AS total FROM exception e WHERE {where_sql}"#
    );
    let total = query_scalar_u64(tx, &total_sql, &bind_values(query, false)?).await?;
    if total == 0 {
        return Ok((vec![], 0));
    }

    let agg_sql = format!(
        r#"
        SELECT fingerprint,
               COUNT(*)::bigint AS count,
               MAX("receivedAt") AS "lastSeen",
               MIN("receivedAt") AS "firstSeen"
        FROM exception e
        WHERE {where_sql}
        GROUP BY fingerprint
        ORDER BY "lastSeen" DESC
        LIMIT {take} OFFSET {skip}
        "#
    );
    let aggregates = tx
        .query_all_raw(Statement::from_sql_and_values(
            DatabaseBackend::Postgres,
            &agg_sql,
            bind_values(query, false)?,
        ))
        .await
        .map_err(db)?;

    let fingerprints: Vec<String> = aggregates
        .iter()
        .filter_map(|row| row.try_get::<String>("", "fingerprint").ok())
        .collect();

    let samples = exception::Entity::find()
        .filter(exception::Column::Fingerprint.is_in(fingerprints))
        .order_by_asc(exception::Column::Fingerprint)
        .order_by_desc(exception::Column::ReceivedAt)
        .all(tx)
        .await
        .map_err(db)?;

    // 已按 fingerprint asc + receivedAt desc 排过序，每个 fingerprint 的第一条即最新样本。
    let mut sample_by = BTreeMap::<String, exception::Model>::new();
    for sample in samples {
        sample_by
            .entry(sample.fingerprint.clone())
            .or_insert(sample);
    }

    let items = aggregates
        .into_iter()
        .filter_map(|row| {
            let fingerprint = row.try_get::<String>("", "fingerprint").ok()?;
            Some(GroupAggregate {
                count: row.try_get::<i64>("", "count").ok()? as u64,
                last_seen: row
                    .try_get::<DateTime<FixedOffset>>("", "lastSeen")
                    .ok()?
                    .timestamp_millis(),
                first_seen: row
                    .try_get::<DateTime<FixedOffset>>("", "firstSeen")
                    .ok()?
                    .timestamp_millis(),
                sample: sample_by.remove(&fingerprint),
                fingerprint,
            })
        })
        .collect();

    Ok((items, total))
}

/// 一组 `fingerprint` 的聚合结果与样本行。
pub struct GroupAggregate {
    pub fingerprint: String,
    pub count: u64,
    pub last_seen: i64,
    pub first_seen: i64,
    pub sample: Option<exception::Model>,
}

/// 按 `level` / `source` 分组的计数（`total` 为同条件下的总行数）。
///
/// # Errors
/// 数据库读取失败。
pub async fn summary(
    tx: &impl ConnectionTrait,
    query: &QueryP,
) -> Result<(u64, BTreeMap<String, u64>, BTreeMap<String, u64>), ReportError> {
    let where_sql = filter_sql(query, false)?;
    let binds = bind_values(query, false)?;
    let total_sql =
        format!(r#"SELECT COUNT(*)::bigint AS total FROM exception e WHERE {where_sql}"#);
    let total = query_scalar_u64(tx, &total_sql, &binds).await?;
    if total == 0 {
        return Ok((0, BTreeMap::new(), BTreeMap::new()));
    }

    let level_sql = format!(
        r#"SELECT level, COUNT(*)::bigint AS count FROM exception e WHERE {where_sql} GROUP BY level"#
    );
    let source_sql = format!(
        r#"SELECT source, COUNT(*)::bigint AS count FROM exception e WHERE {where_sql} GROUP BY source"#
    );

    let mut by_level = BTreeMap::new();
    for row in tx
        .query_all_raw(Statement::from_sql_and_values(
            DatabaseBackend::Postgres,
            &level_sql,
            binds.clone(),
        ))
        .await
        .map_err(db)?
    {
        let level = row.try_get::<String>("", "level").map_err(db)?;
        by_level.insert(level, row.try_get::<i64>("", "count").unwrap_or(0) as u64);
    }

    let mut by_source = BTreeMap::new();
    for row in tx
        .query_all_raw(Statement::from_sql_and_values(
            DatabaseBackend::Postgres,
            &source_sql,
            binds,
        ))
        .await
        .map_err(db)?
    {
        let source = row.try_get::<String>("", "source").map_err(db)?;
        by_source.insert(source, row.try_get::<i64>("", "count").unwrap_or(0) as u64);
    }

    Ok((total, by_level, by_source))
}

// ---------------------------------------------------------------- 条件拼装

fn build_filter(query: &QueryP, include_fingerprint: bool) -> Result<Condition, ReportError> {
    let mut condition = Condition::all();
    if let Some(source) = query.source.as_deref().filter(|s| !s.is_empty()) {
        condition = condition.add(exception::Column::Source.eq(source));
    }
    if let Some(level) = query.level.as_deref().filter(|s| !s.is_empty()) {
        condition = condition.add(exception::Column::Level.eq(level.to_ascii_lowercase()));
    }
    if include_fingerprint && let Some(fp) = query.fingerprint.as_deref().filter(|s| !s.is_empty())
    {
        condition = condition.add(exception::Column::Fingerprint.eq(fp));
    }
    if let Some(environment) = query.environment.as_deref().filter(|s| !s.is_empty()) {
        condition = condition.add(exception::Column::Environment.eq(environment));
    }
    if let Some(q) = query.q.as_deref().filter(|s| !s.is_empty()) {
        let pattern = format!("%{q}%");
        condition = condition.add(
            Condition::any()
                .add(exception::Column::Message.like(&pattern))
                .add(exception::Column::Url.like(&pattern)),
        );
    }
    if let Some(from) = &query.received_from {
        condition =
            condition.add(exception::Column::ReceivedAt.gte(parse_iso(from, "receivedFrom")?));
    }
    if let Some(to) = &query.received_to {
        condition = condition.add(exception::Column::ReceivedAt.lte(parse_iso(to, "receivedTo")?));
    }
    Ok(condition)
}

/// 动态 WHERE 片段（参数化）；`include_fingerprint=false` 时忽略 fingerprint（groups/summary）。
fn filter_sql(query: &QueryP, include_fingerprint: bool) -> Result<String, ReportError> {
    let mut parts = vec!["TRUE".to_string()];
    let mut idx = 1u32;
    if query.source.as_deref().is_some_and(|s| !s.is_empty()) {
        parts.push(format!(r#"e.source = ${idx}"#));
        idx += 1;
    }
    if query.level.as_deref().is_some_and(|s| !s.is_empty()) {
        parts.push(format!(r#"e.level = ${idx}"#));
        idx += 1;
    }
    if include_fingerprint && query.fingerprint.as_deref().is_some_and(|s| !s.is_empty()) {
        parts.push(format!(r#"e.fingerprint = ${idx}"#));
        idx += 1;
    }
    if query.environment.as_deref().is_some_and(|s| !s.is_empty()) {
        parts.push(format!(r#"e.environment = ${idx}"#));
        idx += 1;
    }
    if query.q.as_deref().is_some_and(|s| !s.is_empty()) {
        parts.push(format!(r#"(e.message ILIKE ${idx} OR e.url ILIKE ${idx})"#));
        idx += 1;
    }
    if query.received_from.is_some() {
        parts.push(format!(r#"e."receivedAt" >= ${idx}"#));
        idx += 1;
    }
    if query.received_to.is_some() {
        parts.push(format!(r#"e."receivedAt" <= ${idx}"#));
        let _ = idx;
    }
    Ok(parts.join(" AND "))
}

fn bind_values(
    query: &QueryP,
    include_fingerprint: bool,
) -> Result<Vec<sea_orm::Value>, ReportError> {
    let mut values = Vec::new();
    if let Some(source) = query.source.as_deref().filter(|s| !s.is_empty()) {
        values.push(source.to_string().into());
    }
    if let Some(level) = query.level.as_deref().filter(|s| !s.is_empty()) {
        values.push(level.to_ascii_lowercase().into());
    }
    if include_fingerprint && let Some(fp) = query.fingerprint.as_deref().filter(|s| !s.is_empty())
    {
        values.push(fp.to_string().into());
    }
    if let Some(environment) = query.environment.as_deref().filter(|s| !s.is_empty()) {
        values.push(environment.to_string().into());
    }
    if let Some(q) = query.q.as_deref().filter(|s| !s.is_empty()) {
        values.push(format!("%{q}%").into());
    }
    if let Some(from) = &query.received_from {
        values.push(parse_iso(from, "receivedFrom")?.into());
    }
    if let Some(to) = &query.received_to {
        values.push(parse_iso(to, "receivedTo")?.into());
    }
    Ok(values)
}

/// # Errors
/// 时间字段不是 ISO8601 时返回 [`ReportError::BadParam`]。
pub fn parse_iso(raw: &str, field: &str) -> Result<DateTime<FixedOffset>, ReportError> {
    DateTime::parse_from_rfc3339(raw)
        .or_else(|_| {
            raw.parse::<DateTime<Utc>>()
                .map(|dt| dt.fixed_offset())
                .map_err(|_| ())
        })
        .map_err(|_| ReportError::BadParam(format!("{field} 须为 ISO8601 时间")))
}

async fn query_scalar_u64(
    tx: &impl ConnectionTrait,
    sql: &str,
    binds: &[sea_orm::Value],
) -> Result<u64, ReportError> {
    let row = tx
        .query_one_raw(Statement::from_sql_and_values(
            DatabaseBackend::Postgres,
            sql,
            binds.to_vec(),
        ))
        .await
        .map_err(db)?
        .ok_or_else(|| ReportError::Db("empty scalar".into()))?;
    Ok(row.try_get::<i64>("", "total").map_err(db)? as u64)
}
