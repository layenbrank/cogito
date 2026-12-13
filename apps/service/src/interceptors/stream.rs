//! 流式 / 大响应的**专用出口**：这些响应故意不进 JSON 信封。
//!
//! 信封（[`crate::interceptors::envelope`]）回答的是「一次业务调用成功了吗」，所以它必须
//! 序列化成一个 JSON 对象——而这恰恰是下面几类响应的**错误形状**：套上信封，SSE 客户端
//! 解析不出事件流，下载器拿到的是一个装着 base64 的 JSON，JSON-RPC 客户端认不出 `jsonrpc`
//! 字段，支付渠道看不懂我们的 ack。
//!
//! 所以这里不是「允许例外」，而是**另一条通道**：形状由协议决定，代码里只有这几个构造函数，
//! 想发流式响应就必须经过它们（占位、注释与本文件一起构成排除清单）。
//!
//! | 类别 | 形状 | 为什么不能套信封 |
//! | ---- | ---- | ---------------- |
//! | 模型网关对话 | `text/event-stream` | 边生成边下发，逐 `data:` 帧解析；包成 JSON 就没有"边"了 |
//! | 资产下载 | 原始字节 + `Content-Disposition` | 浏览器/下载器按 Content-Length 落盘，不接受 JSON 包装 |
//! | 审计/对账导出 | 原始 CSV/JSONL + `X-Export-*` | 脚本按行读；截断标记走响应头而不是正文 |
//! | MCP | JSON-RPC 2.0 对象 | 协议字段必须出现在**顶层**（`jsonrpc`/`id`/`result`） |
//! | 支付渠道回调 | 渠道要求的 ack（JSON 或 `success` 文本） | 对端按自己的协议校验，多余字段可能被判失败 |
//! | OIDC 往返 | `302 Location` | 浏览器要跳转，不是给前端读的数据 |
//!
//! 前四类走本文件的构造函数；后两类（渠道 ack、302）形状太贴着协议，留在各自 controller 里，
//! 但**必须**在这张表里出现——新增一条绕过信封的端点时，先来这里登记。

use actix_web::http::header::{ContentDisposition, DispositionParam, DispositionType};
use actix_web::{HttpResponse, web::Bytes};
use futures::Stream;

/// SSE：模型网关的对话流。
///
/// `no-cache` + `X-Accel-Buffering: no` 是给中间层看的：否则 nginx / 反代会攒够一块才转发，
/// 前端看到的就是"卡住很久 → 一次性吐完"。
pub fn sse<S, E>(stream: S) -> HttpResponse
where
    S: Stream<Item = Result<Bytes, E>> + 'static,
    E: Into<Box<dyn std::error::Error>> + 'static,
{
    HttpResponse::Ok()
        .content_type("text/event-stream")
        .insert_header(("Cache-Control", "no-cache"))
        .insert_header(("X-Accel-Buffering", "no"))
        .streaming(stream)
}

/// 附件下载（流式）：带长度与文件名，浏览器可直接落盘。
///
/// 长度必须给：没有 `Content-Length`，下载器只能靠断开连接判断结束，进度条与断点续传都没了。
pub fn attachment_stream<S, E>(stream: S, filename: &str, mime: &str, len: u64) -> HttpResponse
where
    S: Stream<Item = Result<Bytes, E>> + 'static,
    E: Into<Box<dyn std::error::Error>> + 'static,
{
    HttpResponse::Ok()
        .content_type(mime.to_string())
        .insert_header(("Content-Length", len))
        .insert_header(attachment(filename))
        .streaming(stream)
}

/// 附件下载（一次成型）：导出的 CSV/JSONL 已经整体渲染在内存里。
///
/// `extra` 是调用方自己的元数据（如 `X-Export-Rows` / `X-Export-Truncated`）：
/// `HttpResponse` 本身没有 `insert_header`（那只在 builder 上），所以额外头必须在这里给。
#[must_use]
pub fn attachment_text(
    body: impl Into<Bytes>,
    filename: &str,
    mime: &str,
    extra: &[(&'static str, String)],
) -> HttpResponse {
    let mut builder = HttpResponse::Ok();
    builder.content_type(mime.to_string());
    builder.insert_header(attachment(filename));
    for (name, value) in extra {
        builder.insert_header((*name, value.clone()));
    }
    builder.body(body.into())
}

fn attachment(filename: &str) -> ContentDisposition {
    ContentDisposition {
        disposition: DispositionType::Attachment,
        parameters: vec![DispositionParam::Filename(filename.to_string())],
    }
}

#[cfg(test)]
mod tests {
    use std::io;

    use super::*;
    use actix_web::http::header::{CONTENT_DISPOSITION, CONTENT_LENGTH, CONTENT_TYPE};

    fn empty_stream() -> impl Stream<Item = Result<Bytes, io::Error>> {
        futures::stream::empty()
    }

    #[test]
    fn sse_sets_streaming_headers() {
        let response = sse(empty_stream());
        let headers = response.headers();
        assert_eq!(headers.get(CONTENT_TYPE).unwrap(), "text/event-stream");
        assert_eq!(headers.get("cache-control").unwrap(), "no-cache");
        assert_eq!(headers.get("x-accel-buffering").unwrap(), "no");
    }

    #[test]
    fn attachment_stream_carries_length_and_filename() {
        // 用 ASCII 文件名：`Content-Disposition` 的头值不保证是可见 ASCII（中文名会被原样字节写入），
        // 读头就要靠 `to_str()`，非 ASCII 会失败——这是下载头本身的既有约束，不是本函数的
        let response = attachment_stream(empty_stream(), "report.csv", "text/csv", 42);
        let headers = response.headers();
        assert_eq!(headers.get(CONTENT_TYPE).unwrap(), "text/csv");
        assert_eq!(headers.get(CONTENT_LENGTH).unwrap(), "42");
        assert!(
            headers
                .get(CONTENT_DISPOSITION)
                .unwrap()
                .to_str()
                .unwrap()
                .contains("attachment")
        );
    }

    #[test]
    fn attachment_text_is_not_an_envelope() {
        let response = attachment_text(
            "a,b\n1,2\n".to_string(),
            "x.csv",
            "text/csv",
            &[("X-Export-Rows", "2".to_string())],
        );
        let headers = response.headers();
        assert_eq!(headers.get(CONTENT_TYPE).unwrap(), "text/csv");
        // 正文不是 JSON 信封：没有 content-type 的 application/json，文件名也没有被塞进 body
        assert!(headers.get(CONTENT_DISPOSITION).is_some());
        assert_eq!(headers.get("x-export-rows").unwrap(), "2");
    }
}
