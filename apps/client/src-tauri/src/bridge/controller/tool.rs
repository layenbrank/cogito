//! 工具桥的 HTTP 边界：`/internal/tools/list` 与 `/internal/tools/call`。
//!
//! 鉴权、无人值守注入和工具执行在 `service`。这里只绑端口、对状态码。

use std::sync::Arc;

use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use cogito_database::Storage;
use serde_json::json;
use tauri::AppHandle;
use tokio::net::TcpListener;

use crate::bridge::schema::CallBody;
use crate::bridge::service::{self, SessionRegistry, ToolReply, ToolState};

fn map_reply(outcome: ToolReply) -> Response {
    match outcome {
        ToolReply::Unauthorized(reason) => {
            (StatusCode::UNAUTHORIZED, Json(json!({ "error": reason }))).into_response()
        }
        ToolReply::Value(value) => Json(value).into_response(),
    }
}

async fn list_tools(State(state): State<ToolState>, headers: HeaderMap) -> Response {
    map_reply(service::reply_tool_catalog(&state, &headers).await)
}

async fn call_tool(
    State(state): State<ToolState>,
    headers: HeaderMap,
    Json(body): Json<CallBody>,
) -> Response {
    map_reply(service::reply_tool_call(&state, &headers, &body.name, body.arguments).await)
}

fn router_with(
    storage: Storage,
    token: String,
    app: Option<AppHandle>,
    sessions: Arc<SessionRegistry>,
    require_session: bool,
) -> Router {
    Router::new()
        .route("/internal/tools/list", get(list_tools))
        .route("/internal/tools/call", post(call_tool))
        .with_state(ToolState {
            storage,
            token: Arc::from(token),
            app,
            sessions,
            require_session,
        })
}

/// 绑定随机端口并后台运行；返回可直接注入给侧车的 `{url, tokenFile}`。
pub async fn start(
    storage: Storage,
    app: AppHandle,
) -> anyhow::Result<crate::bridge::service::BridgeState> {
    let token = uuid::Uuid::new_v4().to_string();
    // 先落盘再起服务：MCP 可能在桥就绪后的任意时刻被拉起，读不到文件就会退化成「只提供 cogito_ping」。
    let token_file = crate::bridge::token::write_token(&app, &token)
        .map_err(|error| anyhow::anyhow!("桥令牌落盘失败: {error}"))?;
    let listener = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0)).await?;
    let address = listener.local_addr()?;
    let sessions = Arc::new(SessionRegistry::default());
    let router = router_with(storage, token, Some(app), sessions.clone(), true);

    // 端口是内核随机分配的，不回读日志就没法判断「cogito-mcp 报桥不可达」到底是
    // 桥没起来、还是请求打到了别处。这一行是排查那条链路的唯一锚点。
    log::info!("本地工具桥监听 http://{address}");

    tauri::async_runtime::spawn(async move {
        if let Err(error) = axum::serve(listener, router).await {
            log::error!("cogito 桥退出: {error}");
        }
    });

    Ok(crate::bridge::service::BridgeState::new(
        crate::bridge::schema::BridgeInfo {
            url: format!("http://{address}"),
            token_file: token_file.to_string_lossy().into_owned(),
        },
        sessions,
    ))
}

#[cfg(test)]
fn router(storage: Storage, token: String) -> Router {
    router_with(
        storage,
        token,
        None,
        Arc::new(SessionRegistry::default()),
        false,
    )
}

#[cfg(test)]
fn router_with_session(storage: Storage, token: String, sessions: Arc<SessionRegistry>) -> Router {
    router_with(storage, token, None, sessions, true)
}

#[cfg(test)]
mod spec {
    use std::sync::Arc;

    use axum::body::Body;
    use axum::http::{Request, StatusCode, header};
    use cogito_database::Storage;
    use serde_json::{Value, json};
    use tower::ServiceExt;

    use super::{router, router_with_session};
    use crate::bridge::constant::{SESSION_HEADER, TOKEN_HEADER};
    use crate::bridge::service::SessionRegistry;
    use cogito_core::tools::workspace::UNATTENDED_KEY;

    async fn test_storage() -> Storage {
        let connection = cogito_database::initialize("sqlite::memory:")
            .await
            .expect("connect in-memory sqlite");
        cogito_database::migration::run(&connection)
            .await
            .expect("migration should succeed");
        Storage::new(connection)
    }

    fn request(path: &str, token: Option<&str>) -> Request<Body> {
        let mut builder = Request::builder().uri(path);
        if let Some(token) = token {
            builder = builder.header(TOKEN_HEADER, token);
        }
        builder.body(Body::empty()).expect("request")
    }

    fn request_with_session(path: &str, token: &str, session: Option<&str>) -> Request<Body> {
        let mut builder = Request::builder().uri(path).header(TOKEN_HEADER, token);
        if let Some(session) = session {
            builder = builder.header(SESSION_HEADER, session);
        }
        builder.body(Body::empty()).expect("request")
    }

    #[tokio::test]
    async fn rejects_missing_token() {
        let app = router(test_storage().await, "secret".to_string());
        let response = app
            .oneshot(request("/internal/tools/list", None))
            .await
            .expect("route");
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    }

    /// 被拒的调用同样留痕（S6）：401 到不了 `tools::call`，只能由桥自己记。
    #[tokio::test]
    async fn rejected_call_is_audited() {
        let storage = test_storage().await;
        let app = router(storage.clone(), "secret".to_string());
        let body = serde_json::to_vec(&json!({
            "name": "cogito_workspace_write",
            "arguments": { "path": "a.txt", "content": "机密" }
        }))
        .expect("json");
        let response = app
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/internal/tools/call")
                    .header(TOKEN_HEADER, "wrong")
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(body))
                    .expect("request"),
            )
            .await
            .expect("route");
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);

        let rows = cogito_core::tools::audit::recent(storage.connection(), 10)
            .await
            .expect("读审计");
        assert_eq!(rows.len(), 1, "被拒请求要落一行");
        assert_eq!(rows[0].tool_name, "cogito_workspace_write");
        assert!(!rows[0].ok);
        assert_eq!(rows[0].error.as_deref(), Some("token 无效"));
        assert_eq!(rows[0].effect, "write");
        assert_eq!(rows[0].risk, "guarded");
    }

    #[tokio::test]
    async fn lists_tools_with_effect_and_risk() {
        let app = router(test_storage().await, "secret".to_string());
        let response = app
            .oneshot(request("/internal/tools/list", Some("secret")))
            .await
            .expect("route");
        assert_eq!(response.status(), StatusCode::OK);
        let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .expect("body");
        let body: Value = serde_json::from_slice(&bytes).expect("json");
        let names: Vec<&str> = body["tools"]
            .as_array()
            .expect("tools array")
            .iter()
            .filter_map(|tool| tool["name"].as_str())
            .collect();
        assert!(names.contains(&"cogito_calendar_read"));
        assert!(names.contains(&"cogito_workspace_list"));
        assert!(names.contains(&"cogito_workspace_write"));
        assert!(names.contains(&"cogito_workspace_patch"));
        let guarded = body["tools"]
            .as_array()
            .expect("tools array")
            .iter()
            .find(|tool| tool["name"] == json!("cogito_workspace_write"))
            .expect("cogito_workspace_write 必须在目录里");
        assert_eq!(guarded["effect"], json!("write"));
        assert_eq!(guarded["risk"], json!("guarded"));
    }

    #[tokio::test]
    async fn calls_calendar_read_against_empty_db() {
        let app = router(test_storage().await, "secret".to_string());
        let body = serde_json::to_vec(&json!({
            "name": "cogito_calendar_read",
            "arguments": { "from": 0, "to": 1 }
        }))
        .expect("json");
        let response = app
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/internal/tools/call")
                    .header(TOKEN_HEADER, "secret")
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(body))
                    .expect("request"),
            )
            .await
            .expect("route");
        assert_eq!(response.status(), StatusCode::OK);
        let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .expect("body");
        let body: Value = serde_json::from_slice(&bytes).expect("json");
        assert_eq!(body["ok"], Value::Bool(true), "{body}");
        assert_eq!(body["value"], json!([]));
    }

    #[tokio::test]
    async fn rejects_missing_session_when_binding_is_on() {
        let sessions = Arc::new(SessionRegistry::default());
        let app = router_with_session(test_storage().await, "secret".to_string(), sessions);
        let response = app
            .oneshot(request_with_session("/internal/tools/list", "secret", None))
            .await
            .expect("route");
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    }

    #[tokio::test]
    async fn rejects_unregistered_session() {
        let sessions = Arc::new(SessionRegistry::default());
        sessions.register("goose-acp:aaaa");
        let app = router_with_session(test_storage().await, "secret".to_string(), sessions);
        let response = app
            .oneshot(request_with_session(
                "/internal/tools/list",
                "secret",
                Some("goose-acp:bbbb"),
            ))
            .await
            .expect("route");
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    }

    #[tokio::test]
    async fn accepts_registered_session() {
        let sessions = Arc::new(SessionRegistry::default());
        sessions.register("goose-acp:aaaa");
        let app = router_with_session(test_storage().await, "secret".to_string(), sessions);
        let response = app
            .oneshot(request_with_session(
                "/internal/tools/list",
                "secret",
                Some("goose-acp:aaaa"),
            ))
            .await
            .expect("route");
        assert_eq!(response.status(), StatusCode::OK);
    }

    #[tokio::test]
    async fn rejects_foreign_host() {
        let app = router(test_storage().await, "secret".to_string());
        let response = app
            .oneshot(
                Request::builder()
                    .uri("/internal/tools/list")
                    .header(TOKEN_HEADER, "secret")
                    .header(header::HOST, "evil.example")
                    .body(Body::empty())
                    .expect("request"),
            )
            .await
            .expect("route");
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    }

    fn goal_row(session_id: &str, status: &str) -> cogito_database::entity::agent_goal::Write {
        cogito_database::entity::agent_goal::Write {
            id: None,
            sessionID: session_id.to_string(),
            summary: "写受保护文件".to_string(),
            detail: "目标推进".to_string(),
            budget: 6,
            used: 0,
            progressDone: None,
            progressTotal: None,
            status: status.to_string(),
            approvalBefore: None,
            expectedPrompt: None,
            leaseRunID: None,
            leaseUntil: None,
            modeBefore: None,
            createdAt: None,
            updatedAt: None,
        }
    }

    /// 工作区根 + 一行 `agent_goal`。`session_id` 是库里的裸 thread id。
    async fn goal_workspace(
        session_id: &str,
        status: &str,
    ) -> (Storage, std::path::PathBuf, std::path::PathBuf) {
        use sea_orm::{ConnectionTrait, DatabaseBackend, Statement};

        let storage = test_storage().await;
        let base = std::env::temp_dir().join(format!("cogito-unattended-{}", uuid::Uuid::new_v4()));
        let root = base.join("root");
        std::fs::create_dir_all(&root).expect("工作区目录");
        let path_sql = root.to_string_lossy().replace('\'', "''");
        let statements = [
            "INSERT INTO agent_workspace (id,title,icon,color,pinned,createdAt,updatedAt) \
             VALUES ('w1','工作区','folder','#166534',0,1,1)"
                .to_string(),
            format!(
                "INSERT INTO agent_workspace_folder \
                 (id,\"workspaceID\",path,sort,\"createdAt\",\"updatedAt\") \
                 VALUES ('f1','w1','{path_sql}',0,1,1)"
            ),
        ];
        for statement in statements {
            storage
                .connection()
                .execute(Statement::from_string(DatabaseBackend::Sqlite, statement))
                .await
                .expect("写入工作区夹具");
        }
        cogito_core::agent_goal::Service::toWrite(
            storage.connection(),
            cogito_database::entity::agent_goal::WriteP::One(goal_row(session_id, status)),
        )
        .await
        .expect("写入目标行");
        (storage, base, root)
    }

    async fn post_write(storage: Storage, session: &str, arguments: Value) -> Value {
        let app = router(storage, "secret".to_string());
        let body = serde_json::to_vec(&json!({
            "name": "cogito_workspace_write",
            "arguments": arguments
        }))
        .expect("json");
        let response = app
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/internal/tools/call")
                    .header(TOKEN_HEADER, "secret")
                    .header(SESSION_HEADER, session)
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(body))
                    .expect("request"),
            )
            .await
            .expect("route");
        assert_eq!(response.status(), StatusCode::OK);
        let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .expect("body");
        serde_json::from_slice(&bytes).expect("json")
    }

    fn env_arguments(root: &std::path::Path, unattended: Option<bool>) -> Value {
        let mut arguments = json!({
            "path": root.join(".env").to_string_lossy(),
            "content": "SECRET=1"
        });
        if let Some(flag) = unattended {
            arguments[UNATTENDED_KEY] = Value::Bool(flag);
        }
        arguments
    }

    #[tokio::test]
    async fn running_goal_injects_unattended_for_goose_acp_session() {
        let (storage, base, root) = goal_workspace("t1", "running").await;
        let body = post_write(storage.clone(), "goose-acp:t1", env_arguments(&root, None)).await;
        let written = std::fs::read_to_string(root.join(".env")).ok();
        let git_dir = root.join(".git").join("hooks");
        std::fs::create_dir_all(&git_dir).expect("git dir");
        let git_body = post_write(
            storage,
            "goose-acp:t1",
            json!({
                "path": git_dir.join("pre-commit").to_string_lossy(),
                "content": "x"
            }),
        )
        .await;
        let _ = std::fs::remove_dir_all(&base);

        assert_eq!(body["ok"], Value::Bool(true), "{body}");
        assert_eq!(body["value"]["guard"], json!("unattended"), "{body}");
        assert_eq!(written.as_deref(), Some("SECRET=1"));
        assert_eq!(git_body["ok"], Value::Bool(false), "{git_body}");
        let git_error = git_body["error"].as_str().unwrap_or("");
        assert!(git_error.contains(".git"), "{git_error}");
    }

    #[tokio::test]
    async fn paused_goal_does_not_inject_unattended() {
        let (storage, base, root) = goal_workspace("t1", "paused").await;
        let body = post_write(storage, "goose-acp:t1", env_arguments(&root, None)).await;
        let exists = root.join(".env").exists();
        let _ = std::fs::remove_dir_all(&base);

        assert_eq!(body["ok"], Value::Bool(false), "{body}");
        let error = body["error"].as_str().unwrap_or("");
        assert!(error.contains("受保护文件"), "{error}");
        assert!(!exists, "暂停的目标不应写出 .env");
    }

    /// 模型自己带的 `__unattended` 不作数：在跑会被改成 true，不在跑会被拿掉。
    #[tokio::test]
    async fn model_unattended_is_overwritten() {
        let (running_storage, running_base, running_root) = goal_workspace("t1", "running").await;
        let forced = post_write(
            running_storage,
            "goose-acp:t1",
            env_arguments(&running_root, Some(false)),
        )
        .await;
        let forced_text = std::fs::read_to_string(running_root.join(".env")).ok();
        let _ = std::fs::remove_dir_all(&running_base);

        let (paused_storage, paused_base, paused_root) = goal_workspace("t1", "paused").await;
        let forged = post_write(
            paused_storage,
            "goose-acp:t1",
            env_arguments(&paused_root, Some(true)),
        )
        .await;
        let forged_exists = paused_root.join(".env").exists();
        let _ = std::fs::remove_dir_all(&paused_base);

        assert_eq!(forced["ok"], Value::Bool(true), "{forced}");
        assert_eq!(forced["value"]["guard"], json!("unattended"), "{forced}");
        assert_eq!(forced_text.as_deref(), Some("SECRET=1"));
        assert_eq!(forged["ok"], Value::Bool(false), "{forged}");
        let error = forged["error"].as_str().unwrap_or("");
        assert!(error.contains("受保护文件"), "{error}");
        assert!(!forged_exists, "伪造的 __unattended 不能在暂停时放行");
    }
}
