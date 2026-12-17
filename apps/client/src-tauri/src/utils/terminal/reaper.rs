//! 闲置 agent 会话回收：只关 `agent:` 前缀且无 run 在跑的会话。

use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};

use super::{AGENT_ID_PREFIX, TerminalHub};
use super::guard;
use super::session::{Scrollback, kill_session_in, push_output};

/// 闲置会话被关闭时广播的事件：前端据此写系统行并移除 tab。
const IDLE_CLOSED_EVENT: &str = "terminal://idle-closed";

/// 闲置回收扫描间隔。
const REAPER_TICK: Duration = Duration::from_secs(60);

#[derive(Clone, Serialize)]
struct TerminalIdleEvent {
    id: String,
    cwd: String,
    text: String,
}

/// 系统行文案（与前端写入 xterm 的内容保持一致）。
pub const IDLE_CLOSED_TEXT: &str = "会话已结束（闲置）";

/// 闲置回收的唯一判据：只碰 agent 会话（用户手开的 tab 不替他关）、没有 run 在跑、
/// 且静默超过 TTL。抽成纯函数是为了能单测 —— 回收器跑在裸线程里，没法断言。
pub fn should_reap(id: &str, idle: Duration, busy: bool, ttl: Duration) -> bool {
    id.starts_with(AGENT_ID_PREFIX) && !busy && idle >= ttl
}

/// 起一个只回收 agent 会话的线程：`IDLE_TTL` 内无输出且没有在跑的 run 就 kill。
///
/// - 用户手开的 tab（uuid id）不受影响 —— 那是他自己开的，不该替他关；
/// - 有 run 在跑（`guard::is_busy`）的跳过，长命令不会被误杀；
/// - `COGITO_TERMINAL_IDLE_CLOSE=0` 可整体停用（排查用）。
pub fn start_idle_reaper(app: AppHandle) {
    let sessions = {
        let hub = app.state::<TerminalHub>();
        Arc::clone(&hub.sessions)
    };
    std::thread::spawn(move || {
        loop {
            std::thread::sleep(REAPER_TICK);
            if std::env::var("COGITO_TERMINAL_IDLE_CLOSE").as_deref() == Ok("0") {
                continue;
            }
            let mut victims: Vec<(String, String, Arc<Mutex<Scrollback>>)> = Vec::new();
            if let Ok(sessions) = sessions.lock() {
                for (id, session) in sessions.iter() {
                    if !id.starts_with(AGENT_ID_PREFIX) {
                        continue;
                    }
                    let busy = guard::is_busy(id);
                    let idle = session
                        .shared
                        .lock()
                        .map(|shared| shared.last_output.elapsed())
                        .unwrap_or_default();
                    if should_reap(id, idle, busy, guard::IDLE_TTL) {
                        victims.push((
                            id.clone(),
                            session.cwd.clone(),
                            Arc::clone(&session.shared),
                        ));
                    }
                }
            }
            for (id, cwd, shared) in victims {
                // 先往 scrollback 写一行系统提示：仍 attached 的 xterm 会实时收到，
                // 用户看到的是「会话已结束（闲置）」而不是终端凭空消失。
                let notice = format!("\r\n\x1b[33m{IDLE_CLOSED_TEXT}\x1b[0m\r\n");
                push_output(&shared, notice.as_bytes());
                let _ = app.emit(
                    IDLE_CLOSED_EVENT,
                    TerminalIdleEvent {
                        id: id.clone(),
                        cwd,
                        text: IDLE_CLOSED_TEXT.to_string(),
                    },
                );
                kill_session_in(&sessions, &id);
                tracing::info!(target: "terminal", "闲置回收：{id}");
            }
        }
    });
}
