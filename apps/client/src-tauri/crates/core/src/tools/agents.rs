//! 子 agent 工具面（S10）：`cogito_agent_spawn` / `cogito_agent_wait` / `cogito_agent_result`
//! / `cogito_agent_cancel` 的工具描述、参数校验与等待超时钳制。
//!
//! 任务台账、并发/深度限制与结果截断已经下沉到 agentd `/subagents`；
//! 这里只保留工具目录与入参形状（core 不依赖 tauri / HTTP）。
use serde_json::{Value, json};

use super::{Effect, ToolSpec};

pub const SPAWN: &str = "cogito_agent_spawn";
pub const WAIT: &str = "cogito_agent_wait";
pub const RESULT: &str = "cogito_agent_result";
pub const CANCEL: &str = "cogito_agent_cancel";

const NAMES: [&str; 4] = [SPAWN, WAIT, RESULT, CANCEL];

/// 摘要被截断时给父 agent 的提示。
///
/// 两个取结果的工具（`wait` / `result`）必须回**同一句**：只在 `wait` 里说、`result` 里
/// 不说，用 `result` 取结果的路径就会把半截摘要当全部内容。
#[must_use]
pub const fn summary_hint(truncated: bool) -> Option<&'static str> {
    if truncated {
        Some("摘要已截到 2KB：完整产物让子任务写进文件，再用 jobID 对应的会话取文件路径")
    } else {
        None
    }
}
/// `wait` 默认等多久：太短会让模型以为失败，太长会卡住它自己的回合。
pub const DEFAULT_WAIT_MS: u64 = 30_000;
pub const MAX_WAIT_MS: u64 = 120_000;
/// 一次 spawn 的入参（由桥从工具参数 + 会话头拼出来）。
#[derive(Debug, Clone)]
pub struct SpawnRequest {
    pub prompt: String,
    pub cwd: Option<String>,
    pub title: Option<String>,
    /// 发起方会话 id（桥从 `x-cogito-session` 拿）；没有则按顶层会话算深度 1
    pub parent_session: Option<String>,
    /// 显式覆盖（仅调试用）；缺省表示继承父会话
    pub provider: Option<String>,
    pub model: Option<String>,
}

#[must_use]
pub fn owns(name: &str) -> bool {
    NAMES.contains(&name)
}

#[must_use]
pub fn specs() -> Vec<ToolSpec> {
    vec![
        super::describe_with_risk(
            SPAWN,
            "开一个子任务（并行会话）去干一件独立的事，立刻返回 jobID，不阻塞你当前回合。子任务用同一个 provider / model / workspace，最多同时 2 个、最多 2 层。它能用的工具由你这条会话的审批档决定：只读工具无条件可用；写文件与执行命令在「自动审批」下直接放行，在「询问审批」下会弹卡等用户点（子会话自己不会问），在「只读」下直接拒绝 —— 所以派活前先想好它到底需不需要写盘。干完用 cogito_agent_wait 等结果、cogito_agent_result 取摘要（摘要上限 2KB，summaryTruncated 为 true 说明被截了，让它把完整产物写进文件再回传路径）。",
            Effect::Write,
            super::Risk::Write,
            json!({
                "type": "object",
                "properties": {
                    "prompt": {
                        "type": "string",
                        "description": "交给子任务的完整指令：它看不到你的对话，把背景、要做什么、怎么算完成写清楚"
                    },
                    "cwd": {
                        "type": "string",
                        "description": "子任务的工作目录；省略则用当前会话的工作目录"
                    },
                    "title": {
                        "type": "string",
                        "description": "会话标题（左栏可见），省略则取 prompt 开头"
                    }
                },
                "required": ["prompt"]
            }),
        ),
        super::describe(
            WAIT,
            "等一个子任务收尾（默认最多 30 秒，最多 120 秒）。返回 status 与摘要；超时返回当前状态（可能仍是 running），不会伪造完成。",
            Effect::Read,
            json!({
                "type": "object",
                "properties": {
                    "jobID": { "type": "string", "description": "cogito_agent_spawn 返回的 jobID" },
                    "timeoutMs": {
                        "type": "integer",
                        "description": "最多等多少毫秒（默认 30000，上限 120000）"
                    }
                },
                "required": ["jobID"]
            }),
        ),
        super::describe(
            RESULT,
            "取子任务的最终结果（摘要已截到 2KB）。任务还没收尾时返回 status，不会阻塞。",
            Effect::Read,
            json!({
                "type": "object",
                "properties": {
                    "jobID": { "type": "string", "description": "cogito_agent_spawn 返回的 jobID" }
                },
                "required": ["jobID"]
            }),
        ),
        super::describe(
            CANCEL,
            "中止一个还没收尾的子任务。父会话不取消就只能等它跑完（wait 超时只是「还没完」）。\
             取消后 status 变 cancelled，子会话会收到终止信号；已完成/已失败的任务不受影响（幂等）。",
            Effect::Write,
            json!({
                "type": "object",
                "properties": {
                    "jobID": { "type": "string", "description": "cogito_agent_spawn 返回的 jobID" },
                    "reason": {
                        "type": "string",
                        "description": "可选：写进任务记录的取消原因（给用户看的）"
                    }
                },
                "required": ["jobID"]
            }),
        ),
    ]
}

/// 把工具参数解析成 SpawnRequest（桥侧用；参数非法给可读错误）。
pub fn spawn_request(
    arguments: &Value,
    parent_session: Option<&str>,
) -> Result<SpawnRequest, String> {
    let prompt = arguments
        .get("prompt")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|prompt| !prompt.is_empty())
        .ok_or_else(|| "spawn: 缺少 prompt".to_string())?;
    let cwd = arguments
        .get("cwd")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|cwd| !cwd.is_empty())
        .map(str::to_string);
    // 启动前就把「目录不存在」挡掉：以前它会先回 queued，再由渲染进程失败
    if let Some(path) = cwd.as_deref() {
        let target = std::path::Path::new(path);
        if !target.is_absolute() {
            return Err("spawn: cwd 必须是绝对路径".to_string());
        }
        if !target.is_dir() {
            return Err(format!("spawn: cwd 不存在或不是目录：{path}"));
        }
    }
    let title = arguments
        .get("title")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|title| !title.is_empty())
        .map(str::to_string);
    let provider = arguments
        .get("provider")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string);
    let model = arguments
        .get("model")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string);
    Ok(SpawnRequest {
        prompt: prompt.to_string(),
        cwd,
        title,
        parent_session: parent_session.map(str::to_string),
        provider,
        model,
    })
}

/// `wait` 的超时钳制：没传用默认，太离谱按上限。
#[must_use]
pub fn clamp_wait_ms(value: Option<u64>) -> u64 {
    value.unwrap_or(DEFAULT_WAIT_MS).clamp(50, MAX_WAIT_MS)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn spawn_request_rejects_relative_cwd() {
        let error = spawn_request(&json!({ "prompt": "x", "cwd": "relative/dir" }), None)
            .expect_err("相对 cwd 必须拒绝");
        assert!(error.contains("绝对路径"), "{error}");
    }

    #[test]
    fn wait_timeout_is_clamped() {
        assert_eq!(clamp_wait_ms(None), DEFAULT_WAIT_MS);
        assert_eq!(clamp_wait_ms(Some(1)), 50);
        assert_eq!(clamp_wait_ms(Some(u64::MAX)), MAX_WAIT_MS);
    }

    #[test]
    fn specs_are_object_schemas_with_required_fields() {
        let specs = specs();
        assert_eq!(specs.len(), 4);
        for spec in &specs {
            assert_eq!(spec.input_schema["type"], "object", "{}", spec.name);
        }
        let spawn = &specs[0];
        assert_eq!(spawn.effect, Effect::Write, "spawn 有副作用");
        assert_eq!(spawn.input_schema["required"][0], "prompt");
        let wait = &specs[1];
        assert_eq!(wait.input_schema["required"][0], "jobID");
        assert!(specs[2].input_schema["properties"].get("jobID").is_some());
        let cancel = &specs[3];
        assert_eq!(cancel.name, CANCEL, "取消排在取结果之后");
        assert_eq!(cancel.effect, Effect::Write, "取消会改台账");
        assert_eq!(cancel.input_schema["required"][0], "jobID");
    }

    /// 截断提示只有一句，两个取结果的工具必须拿到同一份。
    #[test]
    fn summary_hint_is_shared_by_wait_and_result() {
        assert_eq!(summary_hint(false), None);
        let hint = summary_hint(true).expect("截断必须有提示");
        assert!(hint.contains("2KB"), "{hint}");
        assert!(
            hint.contains("写进文件"),
            "要指向「产物写文件」这条正解：{hint}"
        );
    }
}
