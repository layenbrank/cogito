//! HTTP 访问日志：结构化 tracing（状态 / 参数 / 响应 / IP）。
#![allow(non_snake_case)]

mod body;

use std::rc::Rc;
use std::task::{Context, Poll};

use actix_web::{
    Error, HttpMessage,
    body::{BoxBody, MessageBody, to_bytes},
    dev::{ServiceRequest, ServiceResponse, Transform},
    http::header,
    web::Bytes,
};
use futures::future::{LocalBoxFuture, Ready, ok};
use uuid::Uuid;

use self::body::{
    body_max, buffer_json_body, header_str, preview_body, redact_query, skip_response_peek,
};
use super::trace;

/// 访问日志中间件
pub struct AccessLog;

impl<S, B> Transform<S, ServiceRequest> for AccessLog
where
    S: actix_web::dev::Service<ServiceRequest, Response = ServiceResponse<B>, Error = Error>
        + 'static,
    S::Future: 'static,
    B: MessageBody + 'static,
    B::Error: Into<Error>,
{
    type Response = ServiceResponse<BoxBody>;
    type Error = Error;
    type Transform = AccessLogMiddleware<S>;
    type InitError = ();
    type Future = Ready<Result<Self::Transform, Self::InitError>>;

    fn new_transform(&self, service: S) -> Self::Future {
        ok(AccessLogMiddleware {
            service: Rc::new(service),
            body_max: body_max(),
        })
    }
}

pub struct AccessLogMiddleware<S> {
    service: Rc<S>,
    body_max: usize,
}

impl<S, B> actix_web::dev::Service<ServiceRequest> for AccessLogMiddleware<S>
where
    S: actix_web::dev::Service<ServiceRequest, Response = ServiceResponse<B>, Error = Error>
        + 'static,
    S::Future: 'static,
    B: MessageBody + 'static,
    B::Error: Into<Error>,
{
    type Response = ServiceResponse<BoxBody>;
    type Error = Error;
    type Future = LocalBoxFuture<'static, Result<Self::Response, Self::Error>>;

    fn poll_ready(&self, cx: &mut Context<'_>) -> Poll<Result<(), Self::Error>> {
        self.service.poll_ready(cx)
    }

    fn call(&self, mut req: ServiceRequest) -> Self::Future {
        let service = Rc::clone(&self.service);
        let body_max = self.body_max;

        let req_id = Uuid::new_v4().to_string();
        let method = req.method().as_str().to_string();
        let path = req.path().to_string();
        let query = redact_query(req.query_string());
        let start_time = std::time::Instant::now();
        let client_ip = client_ip(&req);
        let user_agent = header_str(&req, header::USER_AGENT).unwrap_or_else(|| "-".into());
        let content_type = header_str(&req, header::CONTENT_TYPE).unwrap_or_else(|| "-".into());
        let content_length = header_str(&req, header::CONTENT_LENGTH);

        req.extensions_mut().insert(req_id.clone());

        Box::pin(async move {
            let req_body = buffer_json_body(&mut req, &content_type, body_max).await;

            let response = service.call(req).await;
            let duration_ms = start_time.elapsed().as_millis();
            let record = AccessRecord {
                req_id: &req_id,
                method: &method,
                path: &path,
                query: &query,
                client_ip: &client_ip,
                user_agent: &user_agent,
                content_type: &content_type,
                content_length: content_length.as_deref(),
                req_body: req_body.as_deref(),
                duration_ms,
            };

            match response {
                Ok(res) => {
                    let status = res.status().as_u16();
                    let (http_req, http_res) = res.into_parts();

                    let skip = skip_response_peek(&path, http_res.headers(), body_max);
                    if skip {
                        log_access(
                            &record,
                            AccessOutcome::Response {
                                status,
                                res_body: Some("(skipped)"),
                            },
                        );
                        return Ok(ServiceResponse::new(
                            http_req,
                            http_res.map_into_boxed_body(),
                        ));
                    }

                    let status_code = http_res.status();
                    let mut builder = actix_web::HttpResponse::build(status_code);
                    for (k, v) in http_res.headers() {
                        builder.insert_header((k.clone(), v.clone()));
                    }

                    let body_bytes = to_bytes(http_res.into_body())
                        .await
                        .unwrap_or_else(|_| Bytes::new());
                    let res_body = preview_body(&body_bytes, body_max);

                    log_access(
                        &record,
                        AccessOutcome::Response {
                            status,
                            res_body: res_body.as_deref(),
                        },
                    );

                    Ok(ServiceResponse::new(http_req, builder.body(body_bytes)))
                }
                Err(err) => {
                    let err_text = err.to_string();
                    log_access(&record, AccessOutcome::Failed(&err_text));
                    Err(err)
                }
            }
        })
    }
}

fn client_ip(req: &ServiceRequest) -> String {
    let info = req.connection_info();
    info.realip_remote_addr()
        .or_else(|| info.peer_addr())
        .unwrap_or("unknown")
        .to_string()
}

/// 一条访问记录里与响应无关的部分（请求侧 + 耗时）：三个日志分支共用同一份。
struct AccessRecord<'a> {
    req_id: &'a str,
    method: &'a str,
    path: &'a str,
    query: &'a str,
    client_ip: &'a str,
    user_agent: &'a str,
    content_type: &'a str,
    content_length: Option<&'a str>,
    req_body: Option<&'a str>,
    duration_ms: u128,
}

/// 这条记录的结果：要么是一个响应（响应体可能因跳过抓取而标记为 `(skipped)`），
/// 要么是传输层错误（连接断开、处理 panic 等，没有状态码）。
enum AccessOutcome<'a> {
    Response {
        status: u16,
        res_body: Option<&'a str>,
    },
    Failed(&'a str),
}

/// 写一条访问日志。级别由结果决定，字段集合固定——1 处定义，避免三个分支各抄一遍。
/// 写一条访问日志。
///
/// `tracing` 的 `event!` 要求级别是**常量**（`Level::ERROR` 这种路径），所以三个级别只能各写一次；
/// 但字段集合与调用形状通过 [`AccessRecord`] 收成两个参数，调用点不必再排 13 个位置参数。
fn log_access(record: &AccessRecord<'_>, outcome: AccessOutcome<'_>) {
    let query = if record.query.is_empty() {
        "-"
    } else {
        record.query
    };
    let req_body = record.req_body.unwrap_or("-");
    let content_length = record.content_length.unwrap_or("-");
    // 链路 ID 由 Trace 中间件放进任务作用域，AccessLog 始终挂在其内侧
    let trace_id = trace::current_trace_id().unwrap_or_else(|| "-".to_string());

    match outcome {
        AccessOutcome::Failed(err) => tracing::error!(
            reqID = %record.req_id,
            traceID = %trace_id,
            method = %record.method,
            path = %record.path,
            query = %query,
            clientIP = %record.client_ip,
            userAgent = %record.user_agent,
            contentType = %record.content_type,
            contentLength = %content_length,
            reqBody = %req_body,
            error = %err,
            duration = record.duration_ms,
            "http request failed"
        ),
        AccessOutcome::Response { status, res_body } => {
            let res_body = res_body.unwrap_or("-");
            if status >= 500 {
                tracing::error!(
                    reqID = %record.req_id,
                    traceID = %trace_id,
                    method = %record.method,
                    path = %record.path,
                    query = %query,
                    status,
                    clientIP = %record.client_ip,
                    userAgent = %record.user_agent,
                    contentType = %record.content_type,
                    contentLength = %content_length,
                    reqBody = %req_body,
                    resBody = %res_body,
                    duration = record.duration_ms,
                    "http request"
                );
            } else if (400..500).contains(&status) {
                tracing::warn!(
                    reqID = %record.req_id,
                    traceID = %trace_id,
                    method = %record.method,
                    path = %record.path,
                    query = %query,
                    status,
                    clientIP = %record.client_ip,
                    userAgent = %record.user_agent,
                    contentType = %record.content_type,
                    contentLength = %content_length,
                    reqBody = %req_body,
                    resBody = %res_body,
                    duration = record.duration_ms,
                    "http request"
                );
            } else {
                tracing::info!(
                    reqID = %record.req_id,
                    traceID = %trace_id,
                    method = %record.method,
                    path = %record.path,
                    query = %query,
                    status,
                    clientIP = %record.client_ip,
                    userAgent = %record.user_agent,
                    contentType = %record.content_type,
                    contentLength = %content_length,
                    reqBody = %req_body,
                    resBody = %res_body,
                    duration = record.duration_ms,
                    "http request"
                );
            }
        }
    }
}
