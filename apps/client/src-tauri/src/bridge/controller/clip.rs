//! 剪藏与 Wiki HTTP：路由、状态码、端口绑定。准入与检索在 `service`。

use std::sync::atomic::Ordering;

use axum::extract::{Query, Request, State};
use axum::http::{HeaderMap, StatusCode};
use axum::middleware::{Next, from_fn};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde_json::json;
use tauri::AppHandle;
use tokio::net::TcpListener;

use super::agent;
use super::with_cors;
use crate::bridge::schema::{SearchBody, SearchQuery};
use crate::bridge::service::{self, ClipAccept, WikiHttpState};
pub use crate::utils::instance::clip_port;

fn routes() -> Router<WikiHttpState> {
    Router::new()
        .route("/health", get(clip_health))
        .route("/clip", post(clip_handler).options(clip_options))
        .route("/api/v1/health", get(api_health))
        .route("/api/v1/bases", get(api_spaces))
        .route("/api/v1/search", post(api_search).get(api_search_get))
        .merge(agent::router())
}

fn host_gated<S>(router: Router<S>) -> Router<S>
where
    S: Clone + Send + Sync + 'static,
{
    router.layer(from_fn(gate_loopback_host))
}

async fn gate_loopback_host(request: Request, next: Next) -> Response {
    if service::request_host_allowed(request.headers()) {
        return next.run(request).await;
    }
    (
        StatusCode::FORBIDDEN,
        Json(json!({ "error": "Host 不是本机地址" })),
    )
        .into_response()
}

async fn bind_and_serve(app: AppHandle, storage: cogito_database::Storage) {
    let host = service::bind_host();
    let port = clip_port();
    let listener = match TcpListener::bind((host, port)).await {
        Ok(listener) => listener,
        Err(error) => {
            log::warn!("知识剪藏/API 端口 {port} 绑定 {host} 失败: {error}");
            service::mark_clip_running(false);
            return;
        }
    };

    let state = service::wiki_runtime(Some(app), storage);
    let router = host_gated(routes()).with_state(state);
    let (tx, rx) = tokio::sync::oneshot::channel::<()>();
    service::install_shutdown(tx);

    service::mark_clip_running(true);
    log::info!("知识剪藏/API 监听 {host}:{port}");
    if let Err(error) = axum::serve(listener, router)
        .with_graceful_shutdown(async {
            let _ = rx.await;
        })
        .await
    {
        log::error!("知识剪藏/API HTTP 服务退出: {error}");
    }
    service::mark_clip_running(false);
}

async fn restart_server() {
    if let Some(tx) = service::take_shutdown() {
        let _ = tx.send(());
    }
    tokio::time::sleep(std::time::Duration::from_millis(150)).await;
    let Some((app, storage)) = service::boot_pair() else {
        log::warn!("wiki http restart: missing boot handles");
        return;
    };
    bind_and_serve(app, storage).await;
}

pub(crate) fn schedule_restart() {
    tauri::async_runtime::spawn(async {
        restart_server().await;
    });
}

/// 尝试绑定固定端口；失败只打日志，不阻断 app 启动。
pub async fn start(app: AppHandle, storage: cogito_database::Storage) {
    service::remember_boot(app.clone(), storage.clone());
    tauri::async_runtime::spawn(async move {
        bind_and_serve(app, storage).await;
    });
}

async fn clip_options() -> Response {
    with_cors(StatusCode::NO_CONTENT.into_response())
}

async fn clip_health(State(state): State<WikiHttpState>) -> Response {
    with_cors(
        Json(json!({
            "ok": true,
            "service": "cogito-clip",
            "port": clip_port(),
            "running": true,
            "clipCount": state.clip_count.load(Ordering::Relaxed),
            "lastClipAt": state.last_clip_at.load(Ordering::Relaxed),
        }))
        .into_response(),
    )
}

async fn clip_handler(
    State(state): State<WikiHttpState>,
    Json(body): Json<crate::bridge::schema::ClipPayload>,
) -> Response {
    match service::accept_clip(&state, &body) {
        ClipAccept::Empty => with_cors(
            (
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": "empty clip" })),
            )
                .into_response(),
        ),
        ClipAccept::EmitFailed => with_cors(
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "error": "emit failed" })),
            )
                .into_response(),
        ),
        ClipAccept::Stored => with_cors(StatusCode::OK.into_response()),
    }
}

async fn api_health(State(state): State<WikiHttpState>, headers: HeaderMap) -> Response {
    let enabled = state.api_enabled.load(Ordering::Relaxed);
    let auth_ok = service::is_wiki_authorized(&state, &headers);
    if enabled && !auth_ok {
        return with_cors(
            (
                StatusCode::UNAUTHORIZED,
                Json(json!({ "ok": false, "error": "unauthorized" })),
            )
                .into_response(),
        );
    }
    let allow_lan = state.allow_lan_access.load(Ordering::Relaxed);
    with_cors(
        Json(json!({
            "ok": true,
            "status": if enabled { "running" } else { "disabled" },
            "enabled": enabled,
            "mcpEnabled": state.mcp_enabled.load(Ordering::Relaxed),
            "authRequired": !state.allow_unauthenticated.load(Ordering::Relaxed),
            "authConfigured": service::is_api_token_configured(&state.api_token),
            "allowUnauthenticated": state.allow_unauthenticated.load(Ordering::Relaxed),
            "allowLanAccess": allow_lan,
            "bindHost": service::bind_host_label(allow_lan),
            "port": clip_port(),
            "clip": {
                "running": service::is_clip_running(),
                "path": "/clip",
                "health": "/health"
            }
        }))
        .into_response(),
    )
}

async fn api_spaces(State(state): State<WikiHttpState>, headers: HeaderMap) -> Response {
    if !service::is_wiki_authorized(&state, &headers) {
        return with_cors(
            (
                StatusCode::UNAUTHORIZED,
                Json(json!({ "error": "unauthorized" })),
            )
                .into_response(),
        );
    }
    match service::list_wiki_spaces(&state.storage).await {
        Ok(bases) => with_cors(Json(bases).into_response()),
        Err(error) => with_cors(
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "error": error })),
            )
                .into_response(),
        ),
    }
}

async fn api_search(
    State(state): State<WikiHttpState>,
    headers: HeaderMap,
    Json(body): Json<SearchBody>,
) -> Response {
    run_search(state, headers, body.query, body.space_id, body.top_k).await
}

async fn api_search_get(
    State(state): State<WikiHttpState>,
    headers: HeaderMap,
    Query(query): Query<SearchQuery>,
) -> Response {
    run_search(
        state,
        headers,
        query.q.unwrap_or_default(),
        query.space_id,
        query.top_k,
    )
    .await
}

async fn run_search(
    state: WikiHttpState,
    headers: HeaderMap,
    query: String,
    space_id: Option<String>,
    top_k: Option<u32>,
) -> Response {
    if !service::is_wiki_authorized(&state, &headers) {
        return with_cors(
            (
                StatusCode::UNAUTHORIZED,
                Json(json!({ "error": "unauthorized" })),
            )
                .into_response(),
        );
    }
    match service::search_wiki(&state.storage, &query, space_id.as_deref(), top_k).await {
        Ok(hits) => with_cors(Json(json!({ "hits": hits })).into_response()),
        Err(error) => with_cors(
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "error": error })),
            )
                .into_response(),
        ),
    }
}

#[cfg(test)]
mod spec {
    use std::sync::atomic::{AtomicBool, AtomicU64};
    use std::sync::{Arc, Mutex};

    use axum::body::Body;
    use axum::http::{Request, StatusCode, header};
    use tower::ServiceExt;

    use super::{host_gated, routes};
    use crate::bridge::constant::AGENT_ROUTE_PREFIX;
    use crate::bridge::service::WikiHttpState;

    async fn probe_state() -> WikiHttpState {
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

    fn host_request(path: &str, host: &str) -> Request<Body> {
        Request::builder()
            .uri(path)
            .header(header::HOST, host)
            .body(Body::empty())
            .expect("request")
    }

    /// `Host: evil.example` 进不了剪藏，也进不了挂在同一层的 agent 路由。
    /// `127.0.0.1:19828` 仍打到 `/health`。
    #[tokio::test]
    async fn foreign_host_is_rejected_and_loopback_reaches_handler() {
        let state = probe_state().await;
        let rejected = host_gated(routes())
            .with_state(state.clone())
            .oneshot(host_request("/health", "evil.example"))
            .await
            .expect("route");
        assert_eq!(rejected.status(), StatusCode::FORBIDDEN);

        let agent_rejected = host_gated(routes())
            .with_state(state.clone())
            .oneshot(host_request(
                &format!("{AGENT_ROUTE_PREFIX}/status"),
                "evil.example",
            ))
            .await
            .expect("route");
        assert_eq!(agent_rejected.status(), StatusCode::FORBIDDEN);

        let allowed = host_gated(routes())
            .with_state(state)
            .oneshot(host_request("/health", "127.0.0.1:19828"))
            .await
            .expect("route");
        assert_eq!(allowed.status(), StatusCode::OK);
        let bytes = axum::body::to_bytes(allowed.into_body(), usize::MAX)
            .await
            .expect("body");
        let text = String::from_utf8(bytes.to_vec()).expect("utf8");
        assert!(
            text.contains("cogito-clip"),
            "回环 Host 应到达原来的 /health：{text}"
        );
    }
}
