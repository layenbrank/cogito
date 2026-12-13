# 响应形状：JSON 信封是默认，流式/大响应走专用通道

> 结论：`apps/service` 的 HTTP 响应分两条路。**普通 JSON 一律套信封**（`{code, success, msg, data, timestamp, traceID}`，
> 由 `interceptors::envelope` 构造）；**流式与大响应不套**，只能通过 `interceptors::stream` 的构造函数发出。
> 「某些端点不套信封」不是散落的例外，而是一张**有名字的排除清单**（见 `src/interceptors/stream.rs` 模块文档）。

## 为什么不是「全都统一」

早先的取舍文章里出现过「为了一致性把流式也包进信封」的想法。那个方向是错的：信封回答的是
「**一次**业务调用成功了吗」，它必须整体序列化成一个 JSON 对象；而下面这些响应一旦被包住就**不再可用**：

| 类别 | 对端怎么读 | 包进信封后 |
| ---- | ---------- | ---------- |
| 模型网关对话（SSE） | 逐 `data:` 帧增量解析 | 没有「增量」，要等整个响应结束 |
| 资产下载 | 浏览器/下载器按 `Content-Length` 落盘 | 拿到一个装着 base64 的 JSON 文件 |
| 审计/对账导出 | 脚本按行读 CSV / JSONL | 同上；`X-Export-Truncated` 这类元数据也无处放 |
| MCP | JSON-RPC 2.0：`jsonrpc`/`id`/`result` 必须在顶层 | 协议字段被埋进 `data`，客户端直接报错 |
| 支付渠道回调 | 渠道自己的 ack（`success` 文本或约定 JSON） | 对端按自己协议校验，多余字段可能被判失败 |
| OIDC 往返 | 浏览器按 `302 Location` 跳转 | 前端拿到一段 JSON 而不会跳转 |

## 怎么做

- 前四类**只有一条路**：`interceptors::stream` 的 `sse` / `attachment_stream` / `attachment_text`。
  想发流式响应就必须经过它们，形状（`text/event-stream`、`Content-Length`、`Content-Disposition`）由那里统一。
- 后两类（渠道 ack、302）形状太贴着协议，留在各自 controller；但**必须**在 `stream.rs` 的清单里出现。
- 新增一条绕过信封的端点：先在 `stream.rs` 的表格里登记「为什么不能套信封」，再写代码。没登记的一律按 bug 处理。

## 与其它文档的关系

- 信封与错误码：`src/filters/exception.rs`（错误侧）、`src/interceptors/envelope.rs`（成功侧）。
- 客户端契约（`spec/openapi.json`）由 `oas_consistency` 测试与 CI 的 `git diff --exit-code spec/` 守住；
  两条通道都不改变契约，只改变响应体的**形状**（且在契约里本来就是 `text/csv` / `text/event-stream`）。
