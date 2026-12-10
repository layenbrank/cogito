//! 桥的线协议常量。没有分支，没有 IO。

/// 工具桥凭据头。与 `crates/mcp` 的 `TOKEN_HEADER` 是同一个字符串。
pub const TOKEN_HEADER: &str = "x-bridge-token";

/// 工具桥会话头。MCP 每个请求声明自己替哪个 ACP 会话干活。
pub const SESSION_HEADER: &str = "x-cogito-session";

/// Wiki / agent 面的备用令牌头（`Authorization: Bearer` 之外）。
pub const API_TOKEN_HEADER: &str = "x-api-token";

/// `Authorization` 里认的方案前缀，含尾随空格。
pub const BEARER_PREFIX: &str = "Bearer ";

/// ACP 会话 id 前缀。剥掉之后才是 agentd 的 thread id，也是目标行里的裸 id。
pub const GOOSE_ACP_PREFIX: &str = "goose-acp:";

/// Host 允许表：回环地址。比较前会丢掉端口。
pub const HOST_LOOPBACK: &str = "127.0.0.1";

/// Host 允许表：回环名字。比较前会丢掉端口。
pub const HOST_LOCALHOST: &str = "localhost";

/// `agent_goal.status`：这一行还在推进。无人值守写入只认这个状态。
pub const GOAL_STATUS_RUNNING: &str = "running";

/// 浏览器扩展打到本机 agent 代理的路径前缀。其后部分原样转给 agentd。
pub const AGENT_ROUTE_PREFIX: &str = "/api/v1/agent";
