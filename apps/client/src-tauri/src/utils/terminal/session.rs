//! 终端会话本体：PTY 生命周期、回滚缓冲与读线程。

use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Instant;

use portable_pty::{CommandBuilder, MasterPty, PtySize, native_pty_system};
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::{AppHandle, Emitter, Manager};

use super::{READ_BUF_SIZE, RUN_OUTPUT_MAX_CHARS, SCROLLBACK_MAX_BYTES, TerminalExitEvent, default_shell, merge_search_path};
use super::guard;
use cogito_command::terminalText::{strip_ansi, tail_chars};

pub(super) struct Scrollback {
    pub(super) buffer: Vec<u8>,
    /// 因超出上限被丢弃的字节数；绝对游标 = dropped + buffer.len()
    pub(super) dropped: u64,
    pub(super) last_output: Instant,
    pub(super) subscribers: Vec<Channel<InvokeResponseBody>>,
}

impl Scrollback {
    fn new() -> Self {
        Self {
            buffer: Vec::new(),
            dropped: 0,
            last_output: Instant::now(),
            subscribers: Vec::new(),
        }
    }

    /// 绝对游标：跨「缓冲被裁剪」也单调递增，agent 靠它取某次命令之后的输出。
    fn cursor(&self) -> u64 {
        self.dropped + self.buffer.len() as u64
    }
}

pub(super) struct TerminalSession {
    pub(super) cwd: String,
    pub(super) child: Box<dyn portable_pty::Child + Send + Sync>,
    pub(super) master: Box<dyn MasterPty + Send>,
    pub(super) writer: Box<dyn Write + Send>,
    pub(super) shared: Arc<Mutex<Scrollback>>,
}

/// 终端会话表（managed state）。命令与读线程共享；读线程在 EOF 后自清理。
pub struct TerminalHub {
    pub(super) sessions: Arc<Mutex<HashMap<String, TerminalSession>>>,
}

impl TerminalHub {
    pub fn new() -> Self {
        Self {
            sessions: Arc::new(Mutex::new(HashMap::new())),
        }
    }
}

/// 打开一个 PTY 会话：返回会话本体 + 读端（读端交给读线程独占）。
/// `cache_dir` 非空时把 `COGITO_AGENT_CACHE` / `TMP` / `TEMP` 都指向它 —— 于是
/// `mktemp`、`$env:TEMP\x.log`、Node 的 `os.tmpdir()` 全部落到会话缓存目录，
/// 不再散落在仓库根与系统 TEMP（契约见 `utils::agent_cache`）。
fn spawn_session(
    cwd_path: &Path,
    cache_dir: Option<&Path>,
) -> Result<(TerminalSession, Box<dyn Read + Send>), String> {
    let pty_system = native_pty_system();
    let pair = pty_system
        .openpty(PtySize {
            rows: 24,
            cols: 80,
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|err| format!("打开 PTY 失败：{err}"))?;

    let mut cmd = CommandBuilder::new(default_shell());
    cmd.cwd(cwd_path);
    // PATH：宿主在前、注册表拼出的那份在后（去重）。
    //
    // portable-pty 先快照宿主环境，再用注册表 `HKLM/HKCU\Environment` 覆盖，于是
    // `Path` 变成「系统 PATH + 用户 PATH」——启动本进程的终端往里注入的目录
    // （fnm 的 version 目录、scoop、临时工具链）全丢；而注册表那份在部分机器上是
    // REG_SZ、带未展开的 `%LOCALAPPDATA%`，那些条目本身就是死路径。
    // 合并两边：保留继承，也不丢失注册表里的项。
    let host_path = std::env::var_os("PATH");
    let registry_path = cmd.get_env("PATH").map(std::ffi::OsString::from);
    if let Some(path) = merge_search_path(host_path, registry_path) {
        cmd.env("PATH", &path);
    }
    if let Some(dir) = cache_dir {
        let text = dir.display().to_string();
        // 三个变量一起指过去：PowerShell 用 $env:TEMP，mktemp 用 TMP，Node 用 os.tmpdir()
        cmd.env("COGITO_AGENT_CACHE", &text);
        cmd.env("TMP", &text);
        cmd.env("TEMP", &text);
    }
    let child = pair
        .slave
        .spawn_command(cmd)
        .map_err(|err| format!("启动 shell 失败：{err}"))?;

    let reader = pair
        .master
        .try_clone_reader()
        .map_err(|err| format!("克隆 PTY 读端失败：{err}"))?;
    let writer = pair
        .master
        .take_writer()
        .map_err(|err| format!("获取 PTY 写端失败：{err}"))?;

    let session = TerminalSession {
        cwd: cwd_path.display().to_string(),
        child,
        master: pair.master,
        writer,
        shared: Arc::new(Mutex::new(Scrollback::new())),
    };
    Ok((session, reader))
}

/// 会话不存在就建一个；已存在直接复用（视图与 agent 共用同一个 shell）。
pub(super) fn ensure_session(
    hub: &TerminalHub,
    app: &AppHandle,
    id: &str,
    cwd_path: &Path,
) -> Result<Option<u32>, String> {
    let mut sessions = hub
        .sessions
        .lock()
        .map_err(|_| "终端会话表加锁失败".to_string())?;
    if let Some(session) = sessions.get(id) {
        return Ok(session.child.process_id());
    }

    // 会话缓存目录：建不出目录就不注入，不能因为缓存把终端拖挂
    let cache_dir = crate::utils::agent_cache::session_dir_or_none(id);
    let (session, reader) = spawn_session(cwd_path, cache_dir.as_deref())?;
    let pid = session.child.process_id();
    let shared = session.shared.clone();
    sessions.insert(id.to_string(), session);
    drop(sessions);

    spawn_reader(
        hub.sessions.clone(),
        app.clone(),
        id.to_string(),
        shared,
        reader,
    );
    Ok(pid)
}

/// 把一段原始输出写进回滚缓冲并扇出给所有订阅者；发不出去的订阅者直接摘除。
///

pub(super) fn push_output(shared: &Arc<Mutex<Scrollback>>, chunk: &[u8]) {
    let mut subscribers = {
        let Ok(mut guard) = shared.lock() else {
            return;
        };
        guard.buffer.extend_from_slice(chunk);
        if guard.buffer.len() > SCROLLBACK_MAX_BYTES {
            let overflow = guard.buffer.len() - SCROLLBACK_MAX_BYTES;
            guard.buffer.drain(..overflow);
            guard.dropped += overflow as u64;
        }
        guard.last_output = Instant::now();
        std::mem::take(&mut guard.subscribers)
    };
    if subscribers.is_empty() {
        return;
    }
    let payload = chunk.to_vec();
    subscribers.retain(|channel| {
        channel
            .send(InvokeResponseBody::Raw(payload.clone()))
            .is_ok()
    });
    let Ok(mut guard) = shared.lock() else {
        return;
    };
    // 扇出期间 attach 进来的新订阅者已在 guard 里；把仍存活的旧订阅接回去
    guard.subscribers.append(&mut subscribers);
}

/// 取会话共享区（不长期持有会话表锁）。
pub(super) fn find_shared(hub: &TerminalHub, id: &str) -> Result<Arc<Mutex<Scrollback>>, String> {
    let sessions = hub
        .sessions
        .lock()
        .map_err(|_| "终端会话表加锁失败".to_string())?;
    sessions
        .get(id)
        .map(|session| session.shared.clone())
        .ok_or_else(|| format!("终端会话不存在：{id}"))
}

/// 视图接管一个已有会话：登记实时订阅，并把当前回滚缓冲交给调用方经 IPC 回放。
///
/// 克隆缓冲与 `push(subscriber)` 在同一把锁里完成 —— 否则旧字节回放与新字节推送会交错。
/// 回放**不**走 `Channel::send(Raw)`：在 invoke 尚未返回时同步推大块 Raw，WebView2 上经常
/// `Ok` 但前端收不到，只剩光标；改为随 `TerminalCreated.replay` 返回，由前端 `write`。
pub(super) fn attach_channel(
    hub: &TerminalHub,
    id: &str,
    channel: Channel<InvokeResponseBody>,
) -> Result<(Option<u32>, Vec<u8>), String> {
    let (shared, pid) = {
        let sessions = hub
            .sessions
            .lock()
            .map_err(|_| "终端会话表加锁失败".to_string())?;
        let session = sessions
            .get(id)
            .ok_or_else(|| format!("终端会话不存在：{id}"))?;
        (session.shared.clone(), session.child.process_id())
    };

    let mut guard = shared
        .lock()
        .map_err(|_| "终端输出缓冲加锁失败".to_string())?;
    let replay = guard.buffer.clone();
    guard.subscribers.push(channel);
    Ok((pid, replay))
}

/// 向 PTY 写原始字节（不追加、不改写任何东西）。
pub(super) fn write_raw(hub: &TerminalHub, id: &str, data: &[u8]) -> Result<(), String> {
    let mut sessions = hub
        .sessions
        .lock()
        .map_err(|_| "终端会话表加锁失败".to_string())?;
    let session = sessions
        .get_mut(id)
        .ok_or_else(|| format!("终端会话不存在：{id}"))?;
    session
        .writer
        .write_all(data)
        .map_err(|err| format!("写入终端失败：{err}"))?;
    session
        .writer
        .flush()
        .map_err(|err| format!("刷新终端失败：{err}"))
}

pub(super) fn kill_session(hub: &TerminalHub, id: &str) {
    kill_session_in(&hub.sessions, id);
}

/// 与 `kill_session` 同一套动作，但只依赖会话表 —— 闲置回收线程拿不到 `State`。
pub(super) fn kill_session_in(sessions: &Arc<Mutex<HashMap<String, TerminalSession>>>, id: &str) {
    let removed = sessions
        .lock()
        .ok()
        .and_then(|mut sessions| sessions.remove(id));
    let Some(mut session) = removed else {
        return;
    };
    #[cfg(windows)]
    if let Some(pid) = session.child.process_id() {
        terminate_process_tree(pid);
    }
    let _ = session.child.kill();
    // 会话结束即清掉这次会话的缓存目录；进程刚被杀删不掉的，留给启动时的 prune
    let _ = crate::utils::agent_cache::clear_session(id);
    // 会话没了，闸门与忙碌计数也没有意义（长跑应用里不攒空锁）
    guard::forget_session(id);
}

#[tauri::command(rename = "terminal:create")]

fn spawn_reader(
    sessions: Arc<Mutex<HashMap<String, TerminalSession>>>,
    app: AppHandle,
    id: String,
    shared: Arc<Mutex<Scrollback>>,
    mut reader: Box<dyn Read + Send>,
) {
    std::thread::spawn(move || {
        let mut buf = [0u8; READ_BUF_SIZE];
        loop {
            match reader.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => push_output(&shared, &buf[..n]),
                Err(_) => break,
            }
        }

        let exit_code = {
            let Ok(mut guard) = sessions.lock() else {
                return;
            };
            let Some(mut session) = guard.remove(&id) else {
                // 已被 terminal:kill 移除；仍通知前端退出。
                let _ = app.emit(
                    "terminal://exit",
                    TerminalExitEvent {
                        id: id.clone(),
                        exit_code: None,
                    },
                );
                return;
            };
            match session.child.try_wait() {
                // 子进程已退出并被 reap，绝不能再 kill（Unix 上 kill 已 reap 的 PID 可能误伤复用进程）。
                Ok(Some(status)) => Some(status.exit_code()),
                // 读端提前出错 / 无法查询：kill 确保回收，退出码未知。
                _ => {
                    let _ = session.child.kill();
                    None
                }
            }
        };

        let _ = app.emit("terminal://exit", TerminalExitEvent { id, exit_code });
    });
}

/// 向已有 PTY 会话写入原始字节（桥 `cogito_terminal_write` 与 IPC `terminal:write` 共用）
pub fn write_session(hub: &TerminalHub, id: &str, data: &[u8]) -> Result<(), String> {
    let mut sessions = hub
        .sessions
        .lock()
        .map_err(|_| "终端会话表加锁失败".to_string())?;
    let session = sessions
        .get_mut(id)
        .ok_or_else(|| "终端会话不存在".to_string())?;
    session
        .writer
        .write_all(data)
        .map_err(|err| format!("写入终端失败：{err}"))?;
    session
        .writer
        .flush()
        .map_err(|err| format!("刷新终端失败：{err}"))
}

pub(super) fn progress(hub: &TerminalHub, id: &str) -> Result<(u64, Instant), String> {
    let shared = find_shared(hub, id)?;
    let guard = shared
        .lock()
        .map_err(|_| "终端输出缓冲加锁失败".to_string())?;
    Ok((guard.cursor(), guard.last_output))
}

/// 取 `cursor` 之后的输出（环形缓冲已丢弃的部分无法找回，只能从现有最早处开始）
pub(super) fn read_since(hub: &TerminalHub, id: &str, cursor: u64) -> Result<String, String> {
    let shared = find_shared(hub, id)?;
    let guard = shared
        .lock()
        .map_err(|_| "终端输出缓冲加锁失败".to_string())?;
    let offset = usize::try_from(cursor.saturating_sub(guard.dropped)).unwrap_or(0);
    let start = offset.min(guard.buffer.len());
    Ok(tail_chars(
        &strip_ansi(&guard.buffer[start..]),
        RUN_OUTPUT_MAX_CHARS,
    ))
}

/// Windows：终止 `root_pid` 及其所有后代进程。
///
/// ConPTY 下 `TerminateProcess` 只杀 shell 本身，继承 ConPTY 句柄的后代（如 `npm run dev`）
/// 会让读端永不 EOF、读线程永久阻塞；故需按进程树整体回收。

fn terminate_process_tree(root_pid: u32) {
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, PROCESSENTRY32, Process32First, Process32Next, TH32CS_SNAPPROCESS,
    };
    use windows::Win32::System::Threading::{OpenProcess, PROCESS_TERMINATE, TerminateProcess};

    let mut entries: Vec<(u32, u32)> = Vec::new();

    unsafe {
        let Ok(snapshot) = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) else {
            return;
        };

        let mut entry = PROCESSENTRY32::default();
        entry.dwSize = std::mem::size_of::<PROCESSENTRY32>() as u32;

        if Process32First(snapshot, &mut entry).is_ok() {
            loop {
                entries.push((entry.th32ProcessID, entry.th32ParentProcessID));
                if Process32Next(snapshot, &mut entry).is_err() {
                    break;
                }
            }
        }

        let _ = CloseHandle(snapshot);
    }

    // 收集 root_pid 自身及其所有后代。
    let mut targets = vec![root_pid];
    let mut changed = true;
    while changed {
        changed = false;
        for (pid, parent) in &entries {
            if targets.contains(parent) && !targets.contains(pid) {
                targets.push(*pid);
                changed = true;
            }
        }
    }

    // 从叶子到根终止，避免残留子进程。
    for pid in targets.into_iter().rev() {
        unsafe {
            if let Ok(handle) = OpenProcess(PROCESS_TERMINATE, false, pid) {
                let _ = TerminateProcess(handle, 1);
                let _ = CloseHandle(handle);
            }
        }
    }
}

/// 闲置关闭时推给前端的载荷（前端据此写系统行 + 移除 tab）。

pub fn shutdown(app: &AppHandle) {
    let Some(state) = app.try_state::<TerminalHub>() else {
        return;
    };
    let Ok(mut sessions) = state.sessions.lock() else {
        return;
    };
    for (_, mut session) in sessions.drain() {
        // Windows：与 terminal:kill 一致，先按进程树整体终止，避免孤儿子进程残留。
        #[cfg(windows)]
        if let Some(pid) = session.child.process_id() {
            terminate_process_tree(pid);
        }
        let _ = session.child.kill();
    }
}
