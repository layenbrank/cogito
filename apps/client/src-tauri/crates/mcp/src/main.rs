//! `cogito-mcp` —— 本地工具面的 stdio MCP 侧车（由 goose 按需拉起）。
//!
//! 本进程**不直接打开 `cogito-client.db`**：它把 `tools/list` / `tools/call` 代理到
//! app 内的 loopback 桥（`apps/client/src-tauri/src/bridge`），由 app 侧执行，
//! 保持「app 是数据库唯一写者」。
//!
//! 环境变量（由 ACP 注入）：
//! - `COGITO_BRIDGE_URL`：桥地址
//! - `COGITO_BRIDGE_TOKEN_FILE`：令牌文件路径（`<appLocalData>/bridge/token`，仅当前用户可读）。
//!   令牌只走文件：不进渲染进程，也不走环境变量明文。
//! - `COGITO_SESSION_ID`：本会话标识，随每个请求放进 `x-cogito-session`，桥侧据此做会话绑定
//!
//! 缺 URL 或令牌时退化为只提供 `cogito_ping`，并把原因写进 instructions —— 让模型/用户
//! 看到「工具面未连接」，而不是静默地一无所获。
use std::{
    path::PathBuf,
    sync::{Arc, OnceLock},
};

use rmcp::{
    ErrorData as McpError, ServerHandler, ServiceExt,
    model::{
        CallToolRequestParams, CallToolResponse, CallToolResult, ContentBlock, Implementation,
        JsonObject, ListToolsResult, PaginatedRequestParams, ServerCapabilities, ServerConfig,
        Tool, ToolAnnotations,
    },
    service::{RequestContext, RoleServer},
    transport::stdio,
};
use serde_json::{Value, json};

/// 与 `bridge::constant::TOKEN_HEADER` 对齐。
const TOKEN_HEADER: &str = "x-bridge-token";
/// 与 `bridge::constant::SESSION_HEADER` 对齐。
const SESSION_HEADER: &str = "x-cogito-session";
const BRIDGE_URL_ENV: &str = "COGITO_BRIDGE_URL";
const BRIDGE_TOKEN_FILE_ENV: &str = "COGITO_BRIDGE_TOKEN_FILE";
const SESSION_ENV: &str = "COGITO_SESSION_ID";
/// 只读工具面：plan / ask 会话只挂只读工具，写工具根本不出现在 `tools/list` 里。
/// 这比“让模型调用、再在审批层拒绝”可靠：后者让模型收到“用户拒绝”，会放弃取证。
const READ_ONLY_ENV: &str = "COGITO_READ_ONLY";

/// 返回图片的工具：它的结果必须作为 image content 交给模型
const SCREENSHOT_TOOL: &str = "cogito_browser_screenshot";

/// loopback 桥的客户端；只走 http，故不启用 TLS。
#[derive(Clone)]
struct Bridge {
    url: String,
    /// 每次都重新读：app 重启后令牌会轮换，长期不退出的 MCP 进程要跟上。
    token_file: PathBuf,
    session: String,
    client: reqwest::Client,
}

/// 桥客户端：**必须禁代理**。
///
/// 目标永远是 `127.0.0.1`，但 reqwest 默认会读 `HTTP_PROXY` / `ALL_PROXY` 环境变量
/// （本机常挂着 Clash 一类代理，变量会从 app 一路继承到 goose、再继承到本进程）。
/// 一旦请求被送去代理，回环地址在代理侧不可达，报的却是「桥不可达：
/// error sending request」—— 看上去像 app 没起桥，实际是代理吞掉了连接。
///
/// 超时同理：代理挂住时连接可能长期不返回，而 goose 的工具面探测只有几秒耐心，
/// 于是整轮对话直接降级成「本地工具面不可用」。
///
/// 只限**建连**：工具本身可以跑很久（`cogito_terminal_run` 等一条长命令是常态），
/// 给整轮请求设总超时会把正常的长工具也判成失败。
fn build_client() -> reqwest::Client {
    reqwest::Client::builder()
        .no_proxy()
        .connect_timeout(std::time::Duration::from_secs(10))
        .build()
        .unwrap_or_else(|_| reqwest::Client::new())
}

impl Bridge {
    fn from_env() -> Option<Self> {
        let url = std::env::var(BRIDGE_URL_ENV).ok()?.trim().to_string();
        if url.is_empty() {
            return None;
        }
        let token_file = std::env::var(BRIDGE_TOKEN_FILE_ENV)
            .ok()
            .map(|path| path.trim().to_string())
            .filter(|path| !path.is_empty())
            .map(PathBuf::from)?;
        let session = std::env::var(SESSION_ENV)
            .unwrap_or_default()
            .trim()
            .to_string();
        Some(Self {
            url,
            token_file,
            session,
            client: build_client(),
        })
    }

    /// 极少数情况下 app 刚 rename、文件短暂不可读：读一次，失败隔一下再试一次。
    fn token(&self) -> Result<String, String> {
        for attempt in 0..2 {
            match std::fs::read_to_string(&self.token_file) {
                Ok(raw) => {
                    let token = raw.trim().to_string();
                    if token.is_empty() {
                        return Err(format!("令牌文件为空：{}", self.token_file.display()));
                    }
                    return Ok(token);
                }
                Err(_) if attempt == 0 => std::thread::sleep(std::time::Duration::from_millis(20)),
                Err(error) => {
                    return Err(format!(
                        "读取令牌文件失败（{}）：{error}",
                        self.token_file.display()
                    ));
                }
            }
        }
        Err(format!("读取令牌文件失败：{}", self.token_file.display()))
    }

    /// 带上令牌与会话头的请求构造；令牌读失败直接作为工具错误返回。
    fn request(&self, builder: reqwest::RequestBuilder) -> Result<reqwest::RequestBuilder, String> {
        let builder = builder.header(TOKEN_HEADER, self.token()?);
        if self.session.is_empty() {
            Ok(builder)
        } else {
            Ok(builder.header(SESSION_HEADER, self.session.as_str()))
        }
    }

    async fn list_tools(&self, read_only: bool) -> Result<Vec<Tool>, String> {
        let body = self.get("/internal/tools/list").await?;
        let entries = body
            .get("tools")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        Ok(entries
            .into_iter()
            .filter(|entry| !read_only || is_read_entry(entry))
            .filter_map(to_tool)
            .collect())
    }

    async fn call_tool(&self, name: &str, arguments: Value) -> Result<String, String> {
        let body = self
            .post(
                "/internal/tools/call",
                json!({ "name": name, "arguments": arguments }),
            )
            .await?;
        if body.get("ok").and_then(Value::as_bool) == Some(true) {
            let value = body.get("value").cloned().unwrap_or(Value::Null);
            return Ok(value.to_string());
        }
        Err(body
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or("桥调用失败")
            .to_string())
    }

    async fn get(&self, path: &str) -> Result<Value, String> {
        let request = self.request(self.client.get(format!("{}{path}", self.url)))?;
        let response = request
            .send()
            .await
            .map_err(|error| format!("桥不可达：{}", describe_error(&error)))?;
        read_json(response).await
    }

    async fn post(&self, path: &str, payload: Value) -> Result<Value, String> {
        let request = self.request(self.client.post(format!("{}{path}", self.url)))?;
        let response = request
            .json(&payload)
            .send()
            .await
            .map_err(|error| format!("桥不可达：{}", describe_error(&error)))?;
        read_json(response).await
    }
}

/// reqwest 的 `Display` 只有一句「error sending request」，真正的原因（连接被拒 /
/// 代理拒绝 / 超时）挂在 `source` 链上。不把链带出去的话，「桥没起来」和
/// 「请求被本机代理吞了」在日志里长得一模一样，排查只能靠猜。
fn describe_error(error: &reqwest::Error) -> String {
    use std::error::Error as _;
    let mut detail = error.to_string();
    let mut source = error.source();
    while let Some(cause) = source {
        detail.push_str(" ← ");
        detail.push_str(&cause.to_string());
        source = cause.source();
    }
    if error.is_timeout() {
        detail.push_str("（超时）");
    }
    detail
}

async fn read_json(response: reqwest::Response) -> Result<Value, String> {
    let status = response.status();
    if !status.is_success() {
        let text = response.text().await.unwrap_or_default();
        return Err(format!("桥返回 {status}：{text}"));
    }
    response
        .json::<Value>()
        .await
        .map_err(|error| format!("桥响应不是合法 JSON：{error}"))
}

/// 桥给的 `{name, description, inputSchema, effect}` → MCP `Tool`。
///
/// `effect` 同时映射成 `annotations.readOnlyHint`：goose 的 `smart_approve` 与其它 MCP
/// 客户端有了这个提示就不会把只读工具当成「未知副作用」去问。前端审批另有权威目录
/// （`agent:toolCatalog`），两者同源于 Rust `tools::catalog()`。
fn to_tool(entry: Value) -> Option<Tool> {
    let name = entry.get("name")?.as_str()?.to_string();
    let description = entry
        .get("description")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let schema: JsonObject = entry
        .get("inputSchema")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let mut tool = Tool::new(name, description, Arc::new(schema));
    if let Some(effect) = entry.get("effect").and_then(Value::as_str) {
        let mut annotations = ToolAnnotations::new();
        annotations.read_only_hint = Some(effect == "read");
        tool.annotations = Some(annotations);
    }
    Some(tool)
}

fn ping_tool() -> Tool {
    Tool::new(
        "cogito_ping",
        "连通性探测：返回 pong（桥未连接时的占位工具）",
        Arc::new(JsonObject::new()),
    )
}

/// 桥目录里标记为只读的工具
fn is_read_entry(entry: &Value) -> bool {
    entry.get("effect").and_then(Value::as_str) == Some("read")
}

/// 只读档开关：只认明确的正向值，其它一律当“可写”（fail-open 到旧行为，但调用层还有一道拦截）
fn parse_read_only(value: Option<&str>) -> bool {
    matches!(
        value.map(str::trim).map(str::to_ascii_lowercase).as_deref(),
        Some("1" | "true" | "yes" | "on")
    )
}

/// 把截图工具的返回拆成「一句话 + 一张图」。
///
/// 截图的结果是 base64，**不能**当普通文本塞进上下文：模型既看不懂（它不是文本），
/// 又会白烧几十万 token。MCP 本身支持 image content，走它就够了。
///
/// 文本块里**必须**带落盘路径：下游客户端 / 模型未必接收 image content（现场表现是
/// 只看到「已截取当前页面」一句话），有路径才能退一步用文件读取直接看图。
fn image_blocks(name: &str, payload: &str) -> Option<Vec<ContentBlock>> {
    if name != SCREENSHOT_TOOL {
        return None;
    }
    let value: Value = serde_json::from_str(payload).ok()?;
    let mime = value.get("mimeType")?.as_str()?.to_string();
    let base64 = value.get("base64")?.as_str()?.to_string();
    // base64 长度约是原字节数的 4/3，给模型一个体量参考
    let approx_bytes = base64.len() * 3 / 4;
    let mut text = format!("已截取当前页面（{mime}，约 {approx_bytes} 字节）");
    if let Some(path) = value.get("path").and_then(Value::as_str) {
        text.push_str(&format!(
            "\n图片已落盘：{path}（若图片本体不可见，直接读这个文件）"
        ));
    }
    Some(vec![
        ContentBlock::text(text),
        ContentBlock::image(base64, mime),
    ])
}

#[derive(Clone)]
struct App {
    bridge: Option<Bridge>,
    /// plan / ask 会话的只读工具面
    read_only: bool,
    /// 只读档允许的工具名（首次 `tools/list` 后缓存；调用层再拦一道）
    read_only_tools: Arc<OnceLock<Vec<String>>>,
}

impl ServerHandler for App {
    fn get_info(&self) -> ServerConfig {
        let instructions = if self.bridge.is_some() {
            if self.read_only {
                "cogito 本地工具面（只读）：经 app 内桥读取工作区、代码索引与终端输出。当前会话不允许写入或执行命令；需要取证时用 cogito_workspace_read / cogito_code_* / cogito_terminal_read。"
            } else {
                "cogito 本地工具面：经 app 内桥读写本机数据。要执行命令请优先用 cogito_terminal_run —— 它跑在用户右栏看得见的终端里，用户可以围观并随时接管；长跑命令返回 isRunning=true 后用 cogito_terminal_read 续读。"
            }
        } else {
            "cogito 本地工具面未连接（缺少 COGITO_BRIDGE_URL / COGITO_BRIDGE_TOKEN_FILE），仅 cogito_ping 可用"
        };
        ServerConfig::new(ServerCapabilities::builder().enable_tools().build())
            .with_server_info(Implementation::new("cogito-mcp", env!("CARGO_PKG_VERSION")))
            .with_instructions(instructions)
    }

    async fn list_tools(
        &self,
        _request: Option<PaginatedRequestParams>,
        _context: RequestContext<RoleServer>,
    ) -> Result<ListToolsResult, McpError> {
        let tools = match &self.bridge {
            Some(bridge) => bridge
                .list_tools(self.read_only)
                .await
                .map_err(|error| McpError::internal_error(error, None))?,
            None => vec![ping_tool()],
        };
        if self.read_only {
            let names = tools
                .iter()
                .map(|tool| tool.name.to_string())
                .collect::<Vec<_>>();
            let _ = self.read_only_tools.set(names);
        }
        Ok(ListToolsResult {
            tools,
            ..Default::default()
        })
    }

    async fn call_tool(
        &self,
        request: CallToolRequestParams,
        _context: RequestContext<RoleServer>,
    ) -> Result<CallToolResponse, McpError> {
        let name = request.name.as_ref();
        if name == "cogito_ping" && self.bridge.is_none() {
            return Ok(CallToolResult::success(vec![ContentBlock::text("pong")]).into());
        }

        let Some(bridge) = &self.bridge else {
            return Ok(CallToolResult::error(vec![ContentBlock::text(
                "本地工具面未连接：COGITO_BRIDGE_URL / COGITO_BRIDGE_TOKEN_FILE 缺失",
            )])
            .into());
        };

        // 只读档的第二道闸：即使 goose 拿到了旧工具名，也不允许落到桥的写路径。
        if self.read_only {
            let allowed = match self.read_only_tools.get() {
                Some(names) => names.clone(),
                None => {
                    let tools = bridge
                        .list_tools(true)
                        .await
                        .map_err(|error| McpError::internal_error(error, None))?;
                    let names = tools
                        .iter()
                        .map(|tool| tool.name.to_string())
                        .collect::<Vec<_>>();
                    let _ = self.read_only_tools.set(names.clone());
                    names
                }
            };
            if !allowed
                .iter()
                .any(|allowed_name| allowed_name.as_str() == name)
            {
                return Ok(CallToolResult::error(vec![ContentBlock::text(format!(
                    "只读会话不允许调用工具：{name}（plan/ask 会话只挂只读工具面）"
                ))])
                .into());
            }
        }

        let arguments = request.arguments.map(Value::Object).unwrap_or(Value::Null);
        match bridge.call_tool(name, arguments).await {
            Ok(payload) => {
                let blocks = image_blocks(name, &payload)
                    .unwrap_or_else(|| vec![ContentBlock::text(payload)]);
                Ok(CallToolResult::success(blocks).into())
            }
            // 工具级失败：让模型看到原因，而不是抛协议错误
            Err(error) => Ok(CallToolResult::error(vec![ContentBlock::text(error)]).into()),
        }
    }
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    // stdout 是 JSON-RPC 通道：任何调试输出都只能走 stderr，否则会污染协议流。
    let read_only = parse_read_only(std::env::var(READ_ONLY_ENV).ok().as_deref());
    let app = App {
        bridge: Bridge::from_env(),
        read_only,
        read_only_tools: Arc::new(OnceLock::new()),
    };
    let service = app.serve(stdio()).await?;
    service.waiting().await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn read_only_filter_keeps_only_read_effects() {
        assert!(is_read_entry(&json!({ "effect": "read" })));
        assert!(!is_read_entry(&json!({ "effect": "write" })));
        assert!(!is_read_entry(&json!({})));
    }

    #[test]
    fn screenshot_text_block_carries_spill_path() {
        // 下游不渲染 image content 时，path 是模型唯一能自己看图的线索
        let payload = json!({
            "mimeType": "image/jpeg",
            "base64": "AAAA",
            "path": "C:/cache/screenshots/browser-1.jpg"
        })
        .to_string();
        let blocks = image_blocks(SCREENSHOT_TOOL, &payload).expect("截图应拆成文本 + 图片");
        let text = match &blocks[0] {
            ContentBlock::Text(content) => content.text.clone(),
            other => panic!("第一个块应是文本：{other:?}"),
        };
        assert!(
            text.contains("C:/cache/screenshots/browser-1.jpg"),
            "文本块必须带落盘路径，实际：{text}"
        );
        assert!(matches!(blocks[1], ContentBlock::Image(_)));
    }

    #[test]
    fn read_only_flag_parsing() {
        for value in ["1", "true", "TRUE", "yes", "on"] {
            assert!(parse_read_only(Some(value)), "{value} 应视为只读");
        }
        for value in [None, Some(""), Some("0"), Some("false"), Some("no")] {
            assert!(!parse_read_only(value), "{value:?} 不应视为只读");
        }
    }
}
