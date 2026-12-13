//! 异常上报与运维查询的用例编排。
//!
//! 本层只做三件事：校验入参、把契约摊成 [`NewException`]、把行摊成 [`ExceptionR`]。
//! 条件拼装与原生 SQL 都在 [`super::repository`]。

use entity::exception;
use serde_json::Value;
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::guards::platform::PlatformScope;
use crate::services::exception::error::ReportError;
use crate::services::exception::repository::{self, NewException};
use crate::services::exception::schema::{
    ExceptionR, GroupPageR, GroupR, LEVELS, PageR, QueryP, SummaryR, WriteP,
};

const PAGE_SIZE: u64 = 50;
const MAX_TAKE: u64 = 100;

pub struct ExceptionService;

impl ExceptionService {
    /// 客户端上报（eventID 由客户端提供；fingerprint 可缺省生成）。
    ///
    /// # Errors
    /// 任一字段不合法，或 `eventID` 已存在。
    pub async fn to_write(
        scope: &PlatformScope,
        body: WriteP,
        session_user: Option<Uuid>,
        default_env: &str,
    ) -> Result<ExceptionR, ReportError> {
        let validated = validate_write(body)?;
        let fingerprint = parse_fingerprint(
            &validated.message,
            &validated.url,
            validated.status,
            validated.fingerprint.as_deref(),
        );
        let source = validated.source.unwrap_or_else(|| "client".to_string());
        let level = validated.level.unwrap_or_else(|| "error".to_string());
        let user_id = match validated.user_id {
            Some(id) if !id.is_empty() => Some(id),
            _ => session_user.map(|id| id.to_string()),
        };
        let environment = validated
            .environment
            .filter(|value| !value.is_empty())
            .or_else(|| {
                if default_env.is_empty() {
                    None
                } else {
                    Some(default_env.to_string())
                }
            });

        let inserted = repository::insert(
            scope.tx(),
            NewException {
                event_id: validated.event_id,
                fingerprint,
                source,
                level,
                message: validated.message,
                stack: validated.stack,
                status: validated.status,
                method: validated.method,
                url: validated.url,
                req_id: validated.req_id,
                ip: validated.ip,
                user_agent: validated.user_agent,
                user_id,
                environment,
                release: validated.release,
                context: validated.context,
                timestamp: validated.timestamp,
            },
            session_user,
        )
        .await?;
        Ok(into_r(inserted))
    }

    /// # Errors
    /// 查询条件不合法，或数据库读取失败。
    pub async fn to_list(scope: &PlatformScope, query: QueryP) -> Result<PageR, ReportError> {
        validate_query(&query)?;
        let (take, skip) = page_bounds(&query)?;
        let (rows, total) = repository::list(scope.tx(), &query, take, skip).await?;
        Ok(PageR {
            items: rows.into_iter().map(into_r).collect(),
            total,
        })
    }

    /// # Errors
    /// 事件不存在，或数据库读取失败。
    pub async fn to_read(scope: &PlatformScope, id: Uuid) -> Result<ExceptionR, ReportError> {
        let row = repository::find(scope.tx(), id)
            .await?
            .ok_or(ReportError::NotFound)?;
        Ok(into_r(row))
    }

    /// # Errors
    /// 事件不存在，或数据库写入失败。
    pub async fn to_remove(scope: &PlatformScope, id: Uuid) -> Result<(), ReportError> {
        if repository::delete(scope.tx(), id).await? {
            Ok(())
        } else {
            Err(ReportError::NotFound)
        }
    }

    /// 按 `fingerprint` 聚合的问题分组（每组带最新一条样本）。
    ///
    /// # Errors
    /// 查询条件不合法，或数据库读取失败。
    pub async fn groups(scope: &PlatformScope, query: QueryP) -> Result<GroupPageR, ReportError> {
        validate_query(&query)?;
        let (take, skip) = page_bounds(&query)?;
        let (aggregates, total) = repository::groups(scope.tx(), &query, take, skip).await?;

        let items = aggregates
            .into_iter()
            .map(|group| {
                let sample = group.sample;
                GroupR {
                    fingerprint: group.fingerprint,
                    count: group.count,
                    last_seen: group.last_seen,
                    first_seen: group.first_seen,
                    message: sample
                        .as_ref()
                        .map(|s| s.message.clone())
                        .unwrap_or_default(),
                    level: sample
                        .as_ref()
                        .map(|s| s.level.clone())
                        .unwrap_or_else(|| "error".into()),
                    source: sample
                        .as_ref()
                        .map(|s| s.source.clone())
                        .unwrap_or_else(|| "client".into()),
                    url: sample.as_ref().map(|s| s.url.clone()).unwrap_or_default(),
                    environment: sample.as_ref().and_then(|s| s.environment.clone()),
                    status: sample.as_ref().and_then(|s| s.status),
                }
            })
            .collect();

        Ok(GroupPageR { items, total })
    }

    /// # Errors
    /// 数据库读取失败。
    pub async fn sources(scope: &PlatformScope) -> Result<Vec<String>, ReportError> {
        repository::distinct_sources(scope.tx()).await
    }

    /// # Errors
    /// 查询条件不合法，或数据库读取失败。
    pub async fn summary(scope: &PlatformScope, query: QueryP) -> Result<SummaryR, ReportError> {
        validate_query(&query)?;
        let (total, by_level, by_source) = repository::summary(scope.tx(), &query).await?;
        Ok(SummaryR {
            total,
            by_level,
            by_source,
        })
    }
}

#[derive(Debug)]
struct ValidatedWrite {
    event_id: String,
    message: String,
    timestamp: i64,
    url: String,
    stack: Option<String>,
    level: Option<String>,
    status: Option<i32>,
    method: Option<String>,
    req_id: Option<String>,
    ip: Option<String>,
    user_agent: Option<String>,
    user_id: Option<String>,
    environment: Option<String>,
    release: Option<String>,
    context: Option<Value>,
    fingerprint: Option<String>,
    source: Option<String>,
}

fn validate_write(body: WriteP) -> Result<ValidatedWrite, ReportError> {
    let event_id = body.event_id.trim().to_string();
    Uuid::parse_str(&event_id)
        .map_err(|_| ReportError::BadParam("eventID 必须是合法 UUID".into()))?;

    let message = body.message.trim().to_string();
    if message.is_empty() {
        return Err(ReportError::BadParam("message 不能为空".into()));
    }
    if message.len() > 2000 {
        return Err(ReportError::BadParam("message 过长（≤2000）".into()));
    }

    if body.timestamp <= 0 {
        return Err(ReportError::BadParam(
            "timestamp 必须为正数毫秒时间戳".into(),
        ));
    }

    let url = body.url.trim().to_string();
    if url.is_empty() || url.len() > 2000 {
        return Err(ReportError::BadParam("url 无效或过长（≤2000）".into()));
    }
    if url::Url::parse(&url).is_err() {
        return Err(ReportError::BadParam("url 不是合法 URL".into()));
    }

    let stack = truncate_opt(body.stack, 20_000, "stack")?;
    let level = match body.level {
        Some(raw) => {
            let level = raw.trim().to_ascii_lowercase();
            if !LEVELS.contains(&level.as_str()) {
                return Err(ReportError::BadParam(
                    "level 仅允许 fatal|error|warning|info".into(),
                ));
            }
            Some(level)
        }
        None => None,
    };
    let status = match body.status {
        Some(code) if (100..=599).contains(&code) => Some(code),
        Some(_) => return Err(ReportError::BadParam("status 须在 100–599".into())),
        None => None,
    };
    let method = truncate_opt(body.method, 16, "method")?;
    let req_id = truncate_opt(body.req_id, 128, "reqID")?;
    let ip = truncate_opt(body.ip, 64, "ip")?;
    let user_agent = truncate_opt(body.user_agent, 500, "userAgent")?;
    let user_id = truncate_opt(body.user_id, 128, "userID")?;
    let environment = truncate_opt(body.environment, 32, "environment")?;
    let release = truncate_opt(body.release, 64, "release")?;
    let fingerprint = truncate_opt(body.fingerprint, 64, "fingerprint")?;
    let source = truncate_opt(body.source, 64, "source")?;
    let context = body.context.filter(|value| !value.is_null());

    Ok(ValidatedWrite {
        event_id,
        message,
        timestamp: body.timestamp,
        url,
        stack,
        level,
        status,
        method,
        req_id,
        ip,
        user_agent,
        user_id,
        environment,
        release,
        context,
        fingerprint,
        source,
    })
}

/// 查询条件的长度 / 枚举 / 时间格式校验（拼 SQL 的那一层假定入参已合法）。
fn validate_query(query: &QueryP) -> Result<(), ReportError> {
    if let Some(source) = query.source.as_deref().filter(|s| !s.is_empty())
        && source.len() > 64
    {
        return Err(ReportError::BadParam("source 过长（≤64）".into()));
    }
    if let Some(level) = query.level.as_deref().filter(|s| !s.is_empty())
        && !LEVELS.contains(&level.to_ascii_lowercase().as_str())
    {
        return Err(ReportError::BadParam(
            "level 仅允许 fatal|error|warning|info".into(),
        ));
    }
    if let Some(fp) = query.fingerprint.as_deref().filter(|s| !s.is_empty())
        && fp.len() > 64
    {
        return Err(ReportError::BadParam("fingerprint 过长（≤64）".into()));
    }
    if let Some(environment) = query.environment.as_deref().filter(|s| !s.is_empty())
        && environment.len() > 32
    {
        return Err(ReportError::BadParam("environment 过长（≤32）".into()));
    }
    if let Some(q) = query.q.as_deref().filter(|s| !s.is_empty())
        && q.len() > 200
    {
        return Err(ReportError::BadParam("q 过长（≤200）".into()));
    }
    if let Some(from) = &query.received_from {
        repository::parse_iso(from, "receivedFrom")?;
    }
    if let Some(to) = &query.received_to {
        repository::parse_iso(to, "receivedTo")?;
    }
    Ok(())
}

fn truncate_opt(
    value: Option<String>,
    max: usize,
    field: &str,
) -> Result<Option<String>, ReportError> {
    match value {
        None => Ok(None),
        Some(raw) => {
            let trimmed = raw.trim().to_string();
            if trimmed.is_empty() {
                return Ok(None);
            }
            if trimmed.len() > max {
                return Err(ReportError::BadParam(format!("{field} 过长（≤{max}）")));
            }
            Ok(Some(trimmed))
        }
    }
}

fn parse_fingerprint(
    message: &str,
    url: &str,
    status: Option<i32>,
    fingerprint: Option<&str>,
) -> String {
    if let Some(fp) = fingerprint.filter(|s| !s.is_empty()) {
        return fp.chars().take(64).collect();
    }
    let status_part = status.map(|s| s.to_string()).unwrap_or_default();
    let raw = format!("{message}|{url}|{status_part}");
    let digest = Sha256::digest(raw.as_bytes());
    let mut out = String::with_capacity(64);
    for byte in digest {
        out.push_str(&format!("{byte:02x}"));
    }
    out
}

fn page_bounds(query: &QueryP) -> Result<(u64, u64), ReportError> {
    let take = query.take.unwrap_or(PAGE_SIZE);
    if !(1..=MAX_TAKE).contains(&take) {
        return Err(ReportError::BadParam(format!("take 须在 1–{MAX_TAKE}")));
    }
    Ok((take, query.skip.unwrap_or(0)))
}

fn into_r(model: exception::Model) -> ExceptionR {
    ExceptionR {
        id: model.id.to_string(),
        event_id: model.event_id,
        fingerprint: model.fingerprint,
        source: model.source,
        level: model.level,
        message: model.message,
        stack: model.stack,
        status: model.status,
        method: model.method,
        url: model.url,
        req_id: model.req_id,
        ip: model.ip,
        user_agent: model.user_agent,
        user_id: model.user_id,
        environment: model.environment,
        release: model.release,
        context: model.context,
        timestamp: model.timestamp,
        received_at: model.received_at.timestamp_millis(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fingerprint_uses_client_value_when_present() {
        let fp = parse_fingerprint("m", "http://a", Some(500), Some("custom-fp"));
        assert_eq!(fp, "custom-fp");
    }

    #[test]
    fn fingerprint_hashes_message_url_status() {
        let a = parse_fingerprint("boom", "http://x", Some(500), None);
        let b = parse_fingerprint("boom", "http://x", Some(500), None);
        let c = parse_fingerprint("boom", "http://x", Some(400), None);
        assert_eq!(a, b);
        assert_ne!(a, c);
        assert_eq!(a.len(), 64);
    }

    fn query() -> QueryP {
        QueryP {
            source: None,
            level: None,
            fingerprint: None,
            environment: None,
            q: None,
            received_from: None,
            received_to: None,
            take: None,
            skip: None,
        }
    }

    #[test]
    fn write_rejects_bad_event_id() {
        let err = validate_write(WriteP {
            event_id: "not-uuid".into(),
            message: "x".into(),
            timestamp: 1,
            url: "http://localhost/".into(),
            stack: None,
            level: None,
            status: None,
            method: None,
            req_id: None,
            ip: None,
            user_agent: None,
            user_id: None,
            environment: None,
            release: None,
            context: None,
            fingerprint: None,
            source: None,
        })
        .unwrap_err();
        assert!(matches!(err, ReportError::BadParam(_)));
    }

    /// 拼 SQL 的那一层假定入参已合法，所以长度 / 枚举 / 时间格式必须先在这里被拦下。
    #[test]
    fn query_validation_rejects_before_sql_is_built() {
        assert!(validate_query(&query()).is_ok());

        let too_long = QueryP {
            source: Some("s".repeat(65)),
            ..query()
        };
        assert!(matches!(
            validate_query(&too_long),
            Err(ReportError::BadParam(_))
        ));

        let bad_level = QueryP {
            level: Some("critical".into()),
            ..query()
        };
        assert!(matches!(
            validate_query(&bad_level),
            Err(ReportError::BadParam(_))
        ));

        let bad_time = QueryP {
            received_from: Some("昨天".into()),
            ..query()
        };
        assert!(matches!(
            validate_query(&bad_time),
            Err(ReportError::BadParam(msg)) if msg.contains("receivedFrom")
        ));
    }
}
