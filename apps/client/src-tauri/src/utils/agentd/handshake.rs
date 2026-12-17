//! agentd stdout 握手与日志行处理。

use serde::Deserialize;
use tracing::{info, warn};

const READY_PREFIX: &str = "AGENTD_READY ";

/// stdout 握手行载荷（agentd `main.ts` 打的 `AGENTD_READY {...}`）。
#[derive(Debug, Deserialize)]
pub(super) struct ReadyHandshake {
    pub(super) port: u16,
    #[serde(default)]
    pub(super) pid: u32,
}

/// agentd 单行日志的上限：一条 10MB 的 stdout 不该把日志文件撑爆。
const AGENTD_LINE_MAX_CHARS: usize = 4096;

/// agentd 的 stdout（`AGENTD_EVENT {...}` / `[acp] …`）落进应用日志。
///
/// tauri-plugin-log 只收 tracing 的输出：不在这里转发，agentd 的日志就只存在于
/// 它自己的管道里，`logs/` 目录下永远看不到 —— 这正是「没有任何日志」的根因。
pub(super) fn log_agentd_line(line: &str) {
    let text = line.trim_end();
    if text.is_empty() {
        return;
    }
    info!(target: "agentd", "{}", clip_agentd_line(text));
}

/// agentd 的 stderr（goose 的 stderr 也经这里上来）按 warn 记。
pub(super) fn log_agentd_stderr(line: &str) {
    let text = line.trim_end();
    if text.is_empty() {
        return;
    }
    warn!(target: "agentd", "{}", clip_agentd_line(text));
}

pub(super) fn clip_agentd_line(line: &str) -> String {
    if line.chars().count() <= AGENTD_LINE_MAX_CHARS {
        return line.to_string();
    }
    let mut clipped: String = line.chars().take(AGENTD_LINE_MAX_CHARS).collect();
    clipped.push_str("…（截断）");
    clipped
}

/// 从缓冲里摘出完整行；半行留在缓冲里等下一批（stdio 的 chunk 与行边界无关）。
pub(super) fn drain_complete_lines(buffer: &mut String) -> Vec<String> {
    let mut lines = Vec::new();
    while let Some(index) = buffer.find('\n') {
        let mut line: String = buffer.drain(..=index).collect();
        line.pop();
        if line.ends_with('\r') {
            line.pop();
        }
        if !line.trim().is_empty() {
            lines.push(line);
        }
    }
    lines
}

/// 从 stdout 缓冲里取 `AGENTD_READY {json}` 行（半行会留在缓冲里等下一批）。
///
/// 其余完整行交给 `on_other`：它们同样有诊断价值（就绪前的 `AGENTD_EVENT`、
/// 配置错误提示），不能随着握手解析一起被丢掉。
pub(super) fn take_ready_line(buffer: &mut String, on_other: &mut impl FnMut(&str)) -> Option<ReadyHandshake> {
    loop {
        let newline = buffer.find('\n')?;
        let mut line = buffer.drain(..=newline).collect::<String>();
        if line.ends_with('\n') {
            line.pop();
        }
        if line.ends_with('\r') {
            line.pop();
        }
        let Some(rest) = line.strip_prefix(READY_PREFIX) else {
            on_other(&line);
            continue;
        };
        // 坏行不终止扫描：后面可能还有一条好的握手行（agentd 重启时会出现）
        if let Ok(ready) = serde_json::from_str::<ReadyHandshake>(rest.trim()) {
            return Some(ready);
        }
    }
}

