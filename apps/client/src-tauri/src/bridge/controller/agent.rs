//! 本机 Agent 代理的 HTTP 边界：一条通配路由，换令牌后逐块转发。
//!
//! 准入顺序在 `service::admit_agent`。这里不比较令牌，也不读库。

use axum::body::{Body, Bytes};
use axum::extract::{DefaultBodyLimit, OriginalUri, State};
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::any;
use axum::{Json, Router};
use futures_util::stream;
use serde_json::json;
use tauri::Manager;

use super::with_cors;
use crate::bridge::constant::AGENT_ROUTE_PREFIX;
use crate::bridge::service::{self, AgentAdmit, WikiHttpState};
use crate::utils::agentd::{AgentdEndpoint, AgentdState};
use crate::utils::instance::clip_port;

const PREFIX: &str = AGENT_ROUTE_PREFIX;

/// 挂到剪藏 Router 上（同一个端口、同一套状态）。
///
/// 只注册一条通配路由。`status` 在 handler 里按路径分派：matchit 虽然支持
/// 静态段与通配共存，但一旦写错就是「整个剪藏口起不来」。
pub(crate) fn router() -> Router<WikiHttpState> {
    Router::new()
        .route(&format!("{PREFIX}/{{*path}}"), any(handle))
        .layer(DefaultBodyLimit::max(16 * 1024 * 1024))
}

fn find_endpoint(state: &WikiHttpState) -> Option<AgentdEndpoint> {
    state.app.as_ref()?.try_state::<AgentdState>()?.endpoint()
}

fn problem(status: StatusCode, message: &str) -> Response {
    with_cors((status, Json(json!({ "error": message }))).into_response())
}

fn status_response(state: &WikiHttpState, headers: &HeaderMap) -> Response {
    let endpoint = find_endpoint(state);
    let restarts = state
        .app
        .as_ref()
        .and_then(|app| app.try_state::<AgentdState>())
        .map(|agentd| agentd.restarts())
        .unwrap_or(0);
    with_cors(
        Json(json!({
            "enabled": state.agent_enabled.load(std::sync::atomic::Ordering::Relaxed),
            "authRequired": true,
            "authConfigured": service::is_api_token_configured(&state.api_token),
            "authorized": service::is_agent_authorized(state, headers),
            "lanExposed": state.allow_lan_access.load(std::sync::atomic::Ordering::Relaxed),
            "agentdReady": endpoint.is_some(),
            "agentdVersion": endpoint.as_ref().map(|value| value.version.clone()),
            "restarts": restarts,
            "port": clip_port(),
            "basePath": PREFIX,
        }))
        .into_response(),
    )
}

async fn handle(
    State(state): State<WikiHttpState>,
    method: Method,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let endpoint = find_endpoint(&state);
    let is_status = uri.path() == format!("{PREFIX}/status");
    match service::admit_agent(
        &state,
        method == Method::OPTIONS,
        is_status,
        &headers,
        endpoint.is_some(),
    ) {
        AgentAdmit::Options => return with_cors(StatusCode::NO_CONTENT.into_response()),
        AgentAdmit::Status => return status_response(&state, &headers),
        AgentAdmit::ForbiddenLan => {
            return problem(
                StatusCode::FORBIDDEN,
                "agent 代理不允许在局域网可达时使用：请关闭「允许局域网访问」",
            );
        }
        AgentAdmit::Disabled => {
            return problem(
                StatusCode::SERVICE_UNAVAILABLE,
                "agent 代理未启用：请到桌面端 设置 → 本机 API 打开开关",
            );
        }
        AgentAdmit::Unauthorized => return problem(StatusCode::UNAUTHORIZED, "unauthorized"),
        AgentAdmit::AgentdDown => return problem(StatusCode::SERVICE_UNAVAILABLE, "agentd 未就绪"),
        AgentAdmit::Forward => {}
    }
    let Some(endpoint) = endpoint else {
        log::error!("agent 代理准入已通过，但 endpoint 丢失");
        return problem(StatusCode::SERVICE_UNAVAILABLE, "agentd 未就绪");
    };

    let suffix = uri.path().strip_prefix(PREFIX).unwrap_or(uri.path());
    let mut target = format!("{}{}", endpoint.base_url.trim_end_matches('/'), suffix);
    if let Some(query) = uri.query() {
        target.push('?');
        target.push_str(query);
    }

    let mut request = service::proxy_client()
        .request(method, &target)
        .header(header::AUTHORIZATION, format!("Bearer {}", endpoint.token));
    if let Some(content_type) = headers.get(header::CONTENT_TYPE) {
        request = request.header(header::CONTENT_TYPE, content_type.clone());
    }
    if let Some(accept) = headers.get(header::ACCEPT) {
        request = request.header(header::ACCEPT, accept.clone());
    }
    if !body.is_empty() {
        request = request.body(body);
    }

    let upstream = match request.send().await {
        Ok(response) => response,
        Err(error) => {
            log::warn!("agent 代理转发 {target} 失败: {error}");
            return problem(StatusCode::BAD_GATEWAY, "agentd 转发失败");
        }
    };

    let status = upstream.status();
    let content_type = upstream.headers().get(header::CONTENT_TYPE).cloned();
    let cache_control = upstream.headers().get(header::CACHE_CONTROL).cloned();

    let chunks = stream::unfold(upstream, |mut response| async move {
        match response.chunk().await {
            Ok(Some(chunk)) => Some((Ok::<Bytes, std::io::Error>(chunk), response)),
            Ok(None) => None,
            Err(error) => Some((Err(std::io::Error::other(error)), response)),
        }
    });

    let mut builder = Response::builder().status(status);
    if let Some(value) = content_type {
        builder = builder.header(header::CONTENT_TYPE, value);
    }
    if let Some(value) = cache_control {
        builder = builder.header(header::CACHE_CONTROL, value);
    }
    builder = builder.header("x-accel-buffering", HeaderValue::from_static("no"));

    let response = builder
        .body(Body::from_stream(chunks))
        .unwrap_or_else(|error| {
            log::warn!("agent 代理构造回包失败: {error}");
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        });

    with_cors(response)
}

#[cfg(test)]
mod spec {
    //! 闸的状态码。SSE 在 `handle` 里用 `stream::unfold` + `Body::from_stream` 逐块转发，
    //! 不经 `bytes()` 收全；没有 agentd 上游时到不了那条分支，这里不改转发。

    use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
    use std::sync::{Arc, Mutex};

    use axum::body::Body;
    use axum::http::{Request, StatusCode, header};
    use serde_json::{Value, json};
    use tower::ServiceExt;

    use super::{PREFIX, router};
    use crate::bridge::service::WikiHttpState;

    async fn gate_state() -> WikiHttpState {
        let connection = cogito_database::initialize("sqlite::memory:")
            .await
            .expect("内存库");
        WikiHttpState {
            app: None,
            storage: cogito_database::Storage::new(connection),
            api_enabled: Arc::new(AtomicBool::new(true)),
            allow_unauthenticated: Arc::new(AtomicBool::new(true)),
            allow_lan_access: Arc::new(AtomicBool::new(false)),
            mcp_enabled: Arc::new(AtomicBool::new(true)),
            agent_enabled: Arc::new(AtomicBool::new(false)),
            api_token: Arc::new(Mutex::new(String::new())),
            last_clip_at: Arc::new(AtomicU64::new(0)),
            clip_count: Arc::new(AtomicU64::new(0)),
        }
    }

    fn agent_request(path: &str, bearer: Option<&str>) -> Request<Body> {
        let mut builder = Request::builder()
            .uri(path)
            .header(header::HOST, "127.0.0.1");
        if let Some(token) = bearer {
            builder = builder.header(header::AUTHORIZATION, format!("Bearer {token}"));
        }
        builder.body(Body::empty()).expect("request")
    }

    async fn call(
        state: WikiHttpState,
        path: &str,
        bearer: Option<&str>,
    ) -> axum::response::Response {
        router()
            .with_state(state)
            .oneshot(agent_request(path, bearer))
            .await
            .expect("route")
    }

    #[tokio::test]
    async fn disabled_agent_returns_service_unavailable() {
        let response = call(gate_state().await, &format!("{PREFIX}/threads"), None).await;
        assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
    }

    /// `allow_lan_access` 为真时，非 status 路径在开关判断之前直接 403。
    #[tokio::test]
    async fn lan_access_returns_forbidden() {
        let state = gate_state().await;
        state.agent_enabled.store(true, Ordering::Relaxed);
        state.allow_lan_access.store(true, Ordering::Relaxed);
        let response = call(state, &format!("{PREFIX}/threads"), Some("secret")).await;
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
    }

    #[tokio::test]
    async fn status_does_not_require_a_token() {
        let state = gate_state().await;
        state.allow_lan_access.store(true, Ordering::Relaxed);
        let response = call(state, &format!("{PREFIX}/status"), None).await;
        assert_eq!(response.status(), StatusCode::OK);
        let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .expect("body");
        let body: Value = serde_json::from_slice(&bytes).expect("json");
        assert_eq!(body["authRequired"], json!(true));
        assert_eq!(body["authorized"], json!(false));
        assert!(body.get("token").is_none());
        assert!(body.get("baseUrl").is_none());
    }

    #[tokio::test]
    async fn missing_or_empty_token_is_unauthorized() {
        let state = gate_state().await;
        state.agent_enabled.store(true, Ordering::Relaxed);
        let mut token = state.api_token.lock().expect("token lock");
        *token = "secret".to_string();
        drop(token);
        let missing = call(state.clone(), &format!("{PREFIX}/threads"), None).await;
        assert_eq!(missing.status(), StatusCode::UNAUTHORIZED);
        let empty = call(state, &format!("{PREFIX}/threads"), Some("")).await;
        assert_eq!(empty.status(), StatusCode::UNAUTHORIZED);
    }
}
