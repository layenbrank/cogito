//! HTTP 边界：路由、状态码、回包头。业务判断在 `service`。

pub(crate) mod agent;
pub(crate) mod clip;
pub(crate) mod tool;

use axum::http::{HeaderValue, header};
use axum::response::Response;

/// 给本机 HTTP 面的回包补 CORS。
///
/// `Access-Control-Allow-Origin: *` 在这里是安全的：没有「靠 cookie 才生效」的语义，
/// 身份一律走 `Authorization`。扩展有 host permission，本来不受 CORS 约束；这条是给
/// `curl` 与本地调试页用的。
pub(crate) fn with_cors(mut response: Response) -> Response {
    response.headers_mut().insert(
        header::ACCESS_CONTROL_ALLOW_ORIGIN,
        HeaderValue::from_static("*"),
    );
    response.headers_mut().insert(
        header::ACCESS_CONTROL_ALLOW_METHODS,
        HeaderValue::from_static("GET, POST, OPTIONS"),
    );
    response.headers_mut().insert(
        header::ACCESS_CONTROL_ALLOW_HEADERS,
        HeaderValue::from_static("content-type, authorization, x-api-token"),
    );
    response
}
