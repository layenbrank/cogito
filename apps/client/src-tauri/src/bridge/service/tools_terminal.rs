//! 终端工具：按会话记忆最近终端、输出裁剪与读写。

use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use tauri::{AppHandle, Manager};

use crate::utils::terminal::{TerminalHub, resolve_agent_session_scoped};
use super::tools::{pick_arg, text_arg};

fn last_terminals() -> &'static Mutex<HashMap<String, String>> {
    static MAP: OnceLock<Mutex<HashMap<String, String>>> = OnceLock::new();
    MAP.get_or_init(|| Mutex::new(HashMap::new()))
}

pub(super) fn remember_session_terminal(session: Option<&str>, id: &str) {
    let Some(session) = session.map(str::trim).filter(|value| !value.is_empty()) else {
        return;
    };
    match last_terminals().lock() {
        Ok(mut map) => {
            map.insert(session.to_string(), id.to_string());
        }
        Err(error) => log::warn!("终端会话表锁已污染，跳过记录: {error}"),
    }
}

pub(super) fn find_session_terminal(session: Option<&str>) -> Option<String> {
    let session = session?.trim();
    if session.is_empty() {
        return None;
    }
    match last_terminals().lock() {
        Ok(map) => map.get(session).cloned(),
        Err(error) => {
            log::warn!("终端会话表锁已污染，按没有记录处理: {error}");
            None
        }
    }
}

/// 单次 `cogito_terminal_run` 回给模型的输出上限（字符）。
///
/// 构建/测试日志动耢几十万字符，原样回传等于把整份日志塞进上下文；只保留末尾
/// （报错通常在那里），需要更早的内容让模型用 `cogito_terminal_read` 带 `maxChars` 续读。
const MAX_RUN_OUTPUT_CHARS: usize = 12_000;

/// 输出首行带定位：调用方 `slice(-N)` 或只读 `output` 时，id 也不会被截掉
pub(super) fn decorate_terminal_output(mut value: Value, with_cwd: bool, max_chars: Option<usize>) -> Value {
    let Some(record) = value.as_object_mut() else {
        return value;
    };
    let id = record
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let raw_output = record
        .get("output")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let total_chars = raw_output.chars().count();
    let (output, truncated) = match max_chars {
        Some(limit) if total_chars > limit => (
            raw_output
                .chars()
                .skip(total_chars - limit)
                .collect::<String>(),
            true,
        ),
        _ => (raw_output, false),
    };
    let header = if with_cwd {
        let cwd = record
            .get("cwd")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let is_running = record
            .get("isRunning")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        format!("[terminal id={id} cwd={cwd} isRunning={is_running}]")
    } else {
        format!("[terminal id={id}]")
    };
    record.insert(
        "output".to_string(),
        Value::String(format!("{header}\n{output}")),
    );
    if truncated {
        record.insert("truncated".to_string(), Value::Bool(true));
        record.insert("outputChars".to_string(), json!(total_chars));
        record.insert(
            "hint".to_string(),
            json!("输出过长，只保留了末尾部分；需要更早的内容用 cogito_terminal_read 带 maxChars / lines"),
        );
    }
    value
}

/// 终端定位缺失时的提示：带正确参数名与已知候选，让模型下一轮能自纠
fn missing_terminal_hint(app: &AppHandle) -> String {
    let mut ids: Vec<String> = Vec::new();
    if let Ok(Value::Array(rows)) = terminal_list(app) {
        for row in rows {
            if let Some(id) = row.get("id").and_then(Value::as_str) {
                ids.push(id.to_string());
            }
        }
    }
    let base = "缺少终端定位：`id` 是终端会话 id（**不是** `sessionId`），也可传 `cwd`（绝对路径，同目录复用同一个 tab）";
    if ids.is_empty() {
        format!("{base}；当前没有打开的终端，先用 cogito_terminal_run 跑一条命令")
    } else {
        format!("{base}；当前打开的终端：{}", ids.join(" / "))
    }
}


pub(super) async fn terminal_run(
    app: &AppHandle,
    arguments: &Value,
    session: Option<&str>,
) -> Result<Value, String> {
    let command = text_arg(arguments, "command")
        .ok_or_else(|| "缺少 command".to_string())?
        .to_string();
    let cwd = text_arg(arguments, "cwd").map(str::to_string);
    let quiet_ms = arguments.get("quietMs").and_then(Value::as_u64);
    let timeout_ms = arguments.get("timeoutMs").and_then(Value::as_u64);
    // 作用域（线程 id）：给了就落到 `agent:<cwd>#<scope>`，两个线程在同目录跑命令
    // 时不再共用同一个 PTY；不给退化为旧的 `agent:<cwd>`（兼容旧调用方）。
    let scope = text_arg(arguments, "scope").map(str::to_string);

    let state = app.state::<TerminalHub>();
    let run = crate::utils::terminal::terminal_run(
        app.clone(),
        state,
        command,
        cwd,
        None,
        scope,
        quiet_ms,
        timeout_ms,
    )
    .await?;
    remember_session_terminal(session, &run.id);
    let value =
        serde_json::to_value(run).map_err(|error| format!("终端结果不可序列化：{error}"))?;
    Ok(decorate_terminal_output(
        value,
        true,
        Some(MAX_RUN_OUTPUT_CHARS),
    ))
}

pub(super) fn terminal_read(
    app: &AppHandle,
    arguments: &Value,
    session: Option<&str>,
) -> Result<Value, String> {
    let id = match pick_arg(arguments, &["id", "sessionId", "session_id", "session"]) {
        Some(id) => id.to_string(),
        None => match pick_arg(arguments, &["cwd", "workdir", "dir"]) {
            Some(cwd) => resolve_agent_session_scoped(cwd, text_arg(arguments, "scope"))?,
            // 什么都没传：读「本会话最近一次跑命令的那个终端」，这是模型最常见的意图
            None => find_session_terminal(session).ok_or_else(|| missing_terminal_hint(app))?,
        },
    };
    let max_chars = arguments
        .get("maxChars")
        .and_then(Value::as_u64)
        .map(|value| value as usize)
        // 模型常按 `tail -n` 传 `lines`：粗折算成字符（每行约 200）
        .or_else(|| {
            arguments
                .get("lines")
                .and_then(Value::as_u64)
                .map(|value| (value as usize).saturating_mul(200))
        });

    let state = app.state::<TerminalHub>();
    let read = crate::utils::terminal::terminal_read(state, id, max_chars)?;
    let value =
        serde_json::to_value(read).map_err(|error| format!("终端输出不可序列化：{error}"))?;
    Ok(decorate_terminal_output(value, false, None))
}

pub(super) async fn terminal_write(
    app: &AppHandle,
    arguments: &Value,
    session: Option<&str>,
) -> Result<Value, String> {
    // 允许纯空白（例如只发换行）；缺字段才报错
    let data = arguments
        .get("data")
        .and_then(Value::as_str)
        .ok_or_else(|| "缺少 data".to_string())?;
    let id = match pick_arg(arguments, &["id", "sessionId", "session_id", "session"]) {
        Some(id) => id.to_string(),
        None => match pick_arg(arguments, &["cwd", "workdir", "dir"]) {
            Some(cwd) => resolve_agent_session_scoped(cwd, text_arg(arguments, "scope"))?,
            None => find_session_terminal(session).ok_or_else(|| missing_terminal_hint(app))?,
        },
    };
    let state = app.state::<TerminalHub>();
    // 只写不等是「交互输入」的语义；但 agent 拿它跑命令时，回执里只有字节数，命令报错
    // 看起来和成功一样。`quietMs` 让它在写完后把这段输出与 isRunning 一起回。
    let quiet_ms = arguments.get("quietMs").and_then(Value::as_u64);
    match quiet_ms {
        Some(quiet_ms) => {
            let timeout_ms = arguments
                .get("timeoutMs")
                .and_then(Value::as_u64)
                .unwrap_or(30_000);
            let (output, is_running, elapsed_ms) = crate::utils::terminal::write_and_wait(
                state.inner(),
                &id,
                data.as_bytes(),
                quiet_ms,
                timeout_ms,
            )
            .await?;
            Ok(json!({
                "id": id,
                "bytes": data.len(),
                "output": format!("[terminal id={id}]\n{output}"),
                "isRunning": is_running,
                "elapsedMs": elapsed_ms,
                "hint": if is_running {
                    TERMINAL_STILL_RUNNING_HINT
                } else {
                    TERMINAL_OUTPUT_HINT
                }
            }))
        }
        None => {
            crate::utils::terminal::write_session(state.inner(), &id, data.as_bytes())?;
            Ok(json!({
                "id": id,
                "bytes": data.len(),
                "hint": TERMINAL_WRITE_ONLY_HINT
            }))
        }
    }
}

/// 写了但没等：回执里没有任何「命令成功了吗」的信号，必须说清楚。
const TERMINAL_WRITE_ONLY_HINT: &str = "写入只代表文本进了终端，**不代表命令成功**：要结果用 cogito_terminal_read 续读，\
     或直接给 quietMs 让它写完把输出读回来（跑命令优先用 cogito_terminal_run）";
const TERMINAL_OUTPUT_HINT: &str = "quietMs 内已安静，输出即这段命令的结果";
const TERMINAL_STILL_RUNNING_HINT: &str =
    "仍在输出（未安静）：用 cogito_terminal_read 续读，别当成已完成";

pub(super) fn terminal_list(app: &AppHandle) -> Result<Value, String> {
    let state = app.state::<TerminalHub>();
    let sessions = crate::utils::terminal::terminal_list(state)?;
    serde_json::to_value(sessions).map_err(|error| format!("终端会话不可序列化：{error}"))
}

