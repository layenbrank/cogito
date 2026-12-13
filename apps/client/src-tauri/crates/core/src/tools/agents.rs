//! 子 agent 工具面（S10）：`cogito_agent_spawn` / `cogito_agent_wait` / `cogito_agent_result`。
//!
//! 这里只做**调度与限流**：登记、排队、`maxConcurrent=2`、深度 ≤ 2、摘要 ≤ 2KB。
//! 真正跑一轮的是渲染进程（ACP 连接在那边），所以 `spawn` 只登记 + 由 app 侧
//! emit 事件把活派出去，Rust 不替模型编造结果 —— 没有渲染进程跑，就一直是
//! `queued`，`wait` 超时如实返回 `queued`，而不是伪造一个「已完成」。
//!
//! 三条边界：
//! - **不提权**：子任务用父会话的 provider / model / workspace，模型改不了；
//!   写工具与命令能不能用由父会话的审批档决定（渲染侧 `subagent.ts`）：自动审批 / 目标推进
//!   直接放行，只读档直接拒绝，询问档把卡片提升到父会话等用户点一下。
//! - **深度 ≤ 2**：深度由 Rust 按「父会话 id」自己算（`depth_by_session`），
//!   模型传什么 `depth` 都不作数；子会话建好就 `attach_session` 登记，所以它在**自己跑的
//!   过程中**再 spawn 也是深度 2，再下一层直接拒绝。
//! - **摘要有上限**：`settle` 一律截到 2KB（按 UTF-8 字符边界，不切半个汉字），
//!   截断会在回执里标 `summaryTruncated`。
use std::collections::HashMap;
use std::sync::{Mutex, MutexGuard, OnceLock};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use super::{Effect, ToolSpec};

pub const SPAWN: &str = "cogito_agent_spawn";
pub const WAIT: &str = "cogito_agent_wait";
pub const RESULT: &str = "cogito_agent_result";
pub const CANCEL: &str = "cogito_agent_cancel";

const NAMES: [&str; 4] = [SPAWN, WAIT, RESULT, CANCEL];

/// 同时最多几个子任务（含排队中）。
pub const MAX_CONCURRENT: usize = 2;
/// 允许的最大深度：父会话里 spawn 出来的是 1，子任务里再 spawn 是 2，再到头。
pub const MAX_DEPTH: i64 = 2;
/// 摘要上限（字节）。超了截断并加省略号。
pub const SUMMARY_LIMIT: usize = 2048;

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
/// 任务里保留的 prompt 预览长度（完整 prompt 已经派给渲染进程，board 不留全文）。
const PROMPT_PREVIEW: usize = 120;

/// 任务状态。`Queued` 表示已登记、还没人接手跑。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Status {
    Queued,
    Running,
    Done,
    Failed,
    Cancelled,
}

impl Status {
    fn is_active(self) -> bool {
        matches!(self, Status::Queued | Status::Running)
    }
}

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

/// 任务视图：给 `wait` / `result` 与前端事件用。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Job {
    pub id: String,
    pub status: Status,
    pub depth: i64,
    pub title: String,
    pub prompt_preview: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_session: Option<String>,
    /// 子任务运行目标（诊断用；与父会话一致时也照样带上）
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    /// 摘要被 2KB 上限截过：父 agent 看到这个就知道「完整产物不在摘要里」
    #[serde(default)]
    pub summary_truncated: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// 子会话正卡在「等用户点工具审批」上。
    ///
    /// 父会话 `wait` 超时时必须能看出是这一种，否则「在等审批」与「还没跑完」长得一样，
    /// 模型只会反复重试 spawn。由渲染进程在挂卡/收卡时回填（`agent:subagentApproval`）。
    #[serde(default)]
    pub awaiting_approval: bool,
    pub created_at: i64,
    pub updated_at: i64,
}

/// 渲染进程回填的结果。
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    pub job_id: String,
    #[serde(default)]
    pub ok: bool,
    #[serde(default)]
    pub summary: Option<String>,
    #[serde(default)]
    pub error: Option<String>,
    /// 子会话 id：登记后，这个会话再 spawn 就是深度 +1
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub cancelled: bool,
}

#[derive(Default)]
struct Inner {
    jobs: HashMap<String, Job>,
    /// 登记顺序（列表稳定，不靠 HashMap 的随机序）
    order: Vec<String>,
    /// 子会话 id → 深度
    depth_by_session: HashMap<String, i64>,
}

/// 进程内的任务板。跨请求共享，故用全局单例。
#[derive(Default)]
pub struct Board {
    inner: Mutex<Inner>,
}

fn board() -> &'static Board {
    static BOARD: OnceLock<Board> = OnceLock::new();
    BOARD.get_or_init(Board::default)
}

/// 全局任务板（桥与命令共用同一份）。
pub fn shared() -> &'static Board {
    board()
}

fn lock(board: &Board) -> MutexGuard<'_, Inner> {
    // 毒化的锁不该让整块工具面瘫掉：清掉脏状态继续用（board 里没有跨字段不变量）
    match board.inner.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    }
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

/// 按 UTF-8 字符边界截断，超限时补 `…`。
#[must_use]
pub fn truncate_summary(text: &str, limit: usize) -> String {
    const ELLIPSIS: char = '…';
    if limit < ELLIPSIS.len_utf8() {
        return String::new();
    }
    if text.len() <= limit {
        return text.to_string();
    }
    // 省略号自己也要占预算，否则「2KB 上限」会被它顶破 2 个字节
    let budget = limit - ELLIPSIS.len_utf8();
    let mut out = String::new();
    for ch in text.chars() {
        if out.len() + ch.len_utf8() > budget {
            break;
        }
        out.push(ch);
    }
    out.push(ELLIPSIS);
    out
}

fn preview(prompt: &str) -> String {
    truncate_summary(prompt.trim(), PROMPT_PREVIEW)
}

impl Board {
    /// 登记一个子任务。返回任务视图。
    ///
    /// 失败是**可判定**的：并发满 / 深度超限 / prompt 为空，都给一句能照做的说明。
    pub fn spawn(&self, request: SpawnRequest) -> Result<Job, String> {
        let prompt = request.prompt.trim();
        if prompt.is_empty() {
            return Err("spawn: prompt 不能为空".to_string());
        }
        let mut inner = lock(self);
        let parent_depth = request
            .parent_session
            .as_deref()
            .and_then(|session| inner.depth_by_session.get(session).copied())
            .unwrap_or(0);
        let depth = parent_depth + 1;
        if depth > MAX_DEPTH {
            return Err(format!(
                "spawn: 子任务最多 {MAX_DEPTH} 层（当前已在第 {parent_depth} 层），这一层不能再开子任务；请自己继续做"
            ));
        }
        let active = inner
            .jobs
            .values()
            .filter(|job| job.status.is_active())
            .count();
        if active >= MAX_CONCURRENT {
            return Err(format!(
                "spawn: 已有 {active} 个子任务在跑（上限 {MAX_CONCURRENT}），先 wait 一个或自己继续"
            ));
        }
        let id = uuid::Uuid::new_v4().to_string();
        let timestamp = now_ms();
        let title = request
            .title
            .map(|title| title.trim().to_string())
            .filter(|title| !title.is_empty())
            .unwrap_or_else(|| preview(prompt));
        let job = Job {
            id: id.clone(),
            status: Status::Queued,
            depth,
            title,
            prompt_preview: preview(prompt),
            cwd: request.cwd,
            parent_session: request.parent_session,
            provider: request.provider,
            model: request.model,
            session_id: None,
            summary: None,
            summary_truncated: false,
            error: None,
            awaiting_approval: false,
            created_at: timestamp,
            updated_at: timestamp,
        };
        inner.order.push(id.clone());
        inner.jobs.insert(id, job.clone());
        Ok(job)
    }

    /// 父会话主动中止一个还没收尾的子任务。
    ///
    /// 终态任务不受影响（幂等）：重复取消只回现状。真正的「停掉子会话」由渲染进程做
    /// （本板子只管台账）；这一步先把状态钉成 `Cancelled`，之后子任务再怎么报结果都不会
    /// 把 `cancelled` 盖成 `done`。
    pub fn cancel(&self, job_id: &str, reason: Option<&str>) -> Result<Job, String> {
        let mut inner = lock(self);
        let Some(job) = inner.jobs.get(job_id) else {
            return Err(format!("未知子任务：{job_id}"));
        };
        if !job.status.is_active() {
            return Ok(job.clone());
        }
        let timestamp = now_ms();
        let reason = reason
            .map(str::trim)
            .filter(|reason| !reason.is_empty())
            .map(|reason| truncate_summary(reason, SUMMARY_LIMIT));
        let updated = if let Some(job) = inner.jobs.get_mut(job_id) {
            job.status = Status::Cancelled;
            job.summary = None;
            job.error = reason.or_else(|| Some("父会话取消了该子任务".to_string()));
            job.awaiting_approval = false;
            job.updated_at = timestamp;
            job.clone()
        } else {
            return Err(format!("未知子任务：{job_id}"));
        };
        Ok(updated)
    }

    /// 渲染进程标记「这个子任务正卡在等用户审批」。
    ///
    /// 只改这一个布尔：挂卡与收卡各调一次，父会话 `wait` 超时时据此给出正确解释。
    /// 终态任务忽略（已经收尾的还说自己等审批只会误导）。
    pub fn set_awaiting_approval(&self, job_id: &str, awaiting: bool) -> Result<Job, String> {
        let mut inner = lock(self);
        let Some(job) = inner.jobs.get(job_id) else {
            return Err(format!("未知子任务：{job_id}"));
        };
        if !job.status.is_active() {
            return Ok(job.clone());
        }
        let timestamp = now_ms();
        let updated = if let Some(job) = inner.jobs.get_mut(job_id) {
            job.awaiting_approval = awaiting;
            job.updated_at = timestamp;
            job.clone()
        } else {
            return Err(format!("未知子任务：{job_id}"));
        };
        Ok(updated)
    }

    /// 渲染进程回填结果。幂等：已经收尾的任务再报一次只返回现状，不覆盖终态。
    pub fn settle(&self, report: Report) -> Result<Job, String> {
        let mut inner = lock(self);
        let Some(job) = inner.jobs.get(&report.job_id) else {
            return Err(format!("未知子任务：{}", report.job_id));
        };
        if !job.status.is_active() {
            return Ok(job.clone());
        }
        let timestamp = now_ms();
        let status = if report.cancelled {
            Status::Cancelled
        } else if report.ok {
            Status::Done
        } else {
            Status::Failed
        };
        let summary_source = report
            .summary
            .map(|summary| summary.trim().to_string())
            .filter(|summary| !summary.is_empty());
        // 截断必须**可观察**：只把结果剪短，父 agent 会以为那就是全部内容，
        // 于是照着半截摘要写结论。标记位 + 回执里的提示让它知道去要完整产物。
        let summary_truncated = summary_source
            .as_ref()
            .is_some_and(|summary| summary.len() > SUMMARY_LIMIT);
        let summary = summary_source.map(|summary| truncate_summary(&summary, SUMMARY_LIMIT));
        let error = report
            .error
            .map(|error| truncate_summary(error.trim(), SUMMARY_LIMIT))
            .filter(|error| !error.is_empty());
        let session_id = report.session_id.clone();
        let depth = job.depth;
        let updated = if let Some(job) = inner.jobs.get_mut(&report.job_id) {
            job.status = status;
            job.summary = summary;
            job.summary_truncated = summary_truncated;
            job.error = error;
            job.session_id = session_id;
            job.awaiting_approval = false;
            job.updated_at = timestamp;
            job.clone()
        } else {
            return Err(format!("未知子任务：{}", report.job_id));
        };
        // 子会话登记深度：它之后再 spawn 就是 depth + 1。
        // 失败的任务也登记 —— 它可能已经开过下一层。
        if let Some(session) = updated.session_id.as_deref() {
            inner.depth_by_session.insert(session.to_string(), depth);
        }
        Ok(updated)
    }

    /// 子会话已经开出来了：**在它开始跑之前**把深度登记上。
    ///
    /// 为什么不能等 `settle`：深度是「这一层还能不能再开子任务」的唯一依据，而子会话
    /// 在**自己跑的过程中**就可能 spawn 孙任务 —— 那时 `settle` 还没发生，
    /// `depth_by_session` 里没有它，孙任务会被算成第 1 层，嵌套上限等于失效
    /// （孙任务还能再开曾孙，一路开下去）。渲染进程建完会话就调一次，此后这条线程
    /// 再 spawn 就一定是 depth + 1。
    pub fn attach_session(&self, job_id: &str, session_id: &str) -> Result<Job, String> {
        let session = session_id.trim();
        if session.is_empty() {
            return Err("attach: sessionID 不能为空".to_string());
        }
        let mut inner = lock(self);
        let Some(job) = inner.jobs.get(job_id) else {
            return Err(format!("未知子任务：{job_id}"));
        };
        let depth = job.depth;
        let updated = if let Some(job) = inner.jobs.get_mut(job_id) {
            // 会话 id 在收尾前就对外可见（`agent_result` 能直接给出，便于用户点进去看）
            if job.session_id.is_none() {
                job.session_id = Some(session.to_string());
            }
            job.updated_at = now_ms();
            job.clone()
        } else {
            return Err(format!("未知子任务：{job_id}"));
        };
        inner.depth_by_session.insert(session.to_string(), depth);
        Ok(updated)
    }

    /// 读一个任务的现状。
    pub fn view(&self, job_id: &str) -> Result<Job, String> {
        let inner = lock(self);
        inner
            .jobs
            .get(job_id)
            .cloned()
            .ok_or_else(|| format!("未知子任务：{job_id}"))
    }

    /// 全部任务，按登记顺序（诊断与测试用）。
    pub fn list(&self) -> Vec<Job> {
        let inner = lock(self);
        inner
            .order
            .iter()
            .filter_map(|id| inner.jobs.get(id).cloned())
            .collect()
    }

    /// 只测试用：清空。
    pub fn reset(&self) {
        let mut inner = lock(self);
        inner.jobs.clear();
        inner.order.clear();
        inner.depth_by_session.clear();
    }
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

    fn fresh() -> Board {
        // 每个用例一块独立的任务板：全局单例在 `shared_is_process_wide` 里单独验，
        // 用例之间不共享状态，也就不需要串行执行。
        Board::default()
    }

    fn request(prompt: &str, parent: Option<&str>) -> SpawnRequest {
        SpawnRequest {
            prompt: prompt.to_string(),
            cwd: None,
            title: None,
            parent_session: parent.map(str::to_string),
            provider: None,
            model: None,
        }
    }

    #[test]
    fn spawn_request_rejects_relative_cwd() {
        let error = spawn_request(&json!({ "prompt": "x", "cwd": "relative/dir" }), None)
            .expect_err("相对 cwd 必须拒绝");
        assert!(error.contains("绝对路径"), "{error}");
    }

    #[test]
    fn spawn_assigns_depth_and_previews_prompt() {
        let board = fresh();
        let job = board
            .spawn(request("  把 README 更新一遍  ", None))
            .expect("spawn");
        assert_eq!(job.depth, 1, "顶层会话开出来的子任务是第 1 层");
        assert_eq!(job.status, Status::Queued);
        assert_eq!(job.prompt_preview, "把 README 更新一遍");
        assert_eq!(board.list().len(), 1);
    }

    #[test]
    fn spawn_rejects_empty_prompt() {
        let board = fresh();
        assert!(board.spawn(request("   ", None)).is_err());
    }

    #[test]
    fn concurrency_is_capped_at_two() {
        let board = fresh();
        board.spawn(request("a", None)).expect("第一个");
        board.spawn(request("b", None)).expect("第二个");
        let error = board.spawn(request("c", None)).expect_err("第三个必须被拒");
        assert!(error.contains("上限 2"), "{error}");
        // 收尾一个就能再开
        let first = board.list()[0].id.clone();
        board
            .settle(Report {
                job_id: first,
                ok: true,
                summary: Some("done".to_string()),
                error: None,
                session_id: Some("child-1".to_string()),
                cancelled: false,
            })
            .expect("settle");
        board.spawn(request("c", None)).expect("腾出槽位后可以再开");
    }

    #[test]
    fn depth_is_tracked_by_session_not_by_argument() {
        let board = fresh();
        let root = board.spawn(request("根任务", None)).expect("depth 1");
        board
            .settle(Report {
                job_id: root.id,
                ok: true,
                summary: Some("ok".to_string()),
                error: None,
                session_id: Some("child-a".to_string()),
                cancelled: false,
            })
            .expect("settle");
        // 子会话再开：深度 2
        let nested = board
            .spawn(request("孙任务", Some("child-a")))
            .expect("depth 2 允许");
        assert_eq!(nested.depth, 2);
        board
            .settle(Report {
                job_id: nested.id,
                ok: true,
                summary: Some("ok".to_string()),
                error: None,
                session_id: Some("child-b".to_string()),
                cancelled: false,
            })
            .expect("settle");
        // 第三层：拒绝
        let error = board
            .spawn(request("曾孙任务", Some("child-b")))
            .expect_err("深度 3 必须被拒");
        assert!(error.contains("最多 2 层"), "{error}");
    }

    /// 深度必须在**开跑前**登记：子会话跑的过程中就可能再开孙任务，那时还没有 settle。
    #[test]
    fn attach_session_caps_nesting_before_settle() {
        let board = fresh();
        let job = board.spawn(request("根任务", None)).expect("depth 1");
        board.attach_session(&job.id, "child-x").expect("attach");
        // 还没 settle，孙任务也应该算作第 2 层
        let nested = board
            .spawn(request("孙任务", Some("child-x")))
            .expect("depth 2 允许");
        assert_eq!(nested.depth, 2);
        board.attach_session(&nested.id, "grand-x").expect("attach");
        let error = board
            .spawn(request("曾孙任务", Some("grand-x")))
            .expect_err("深度 3 必须被拒");
        assert!(error.contains("最多 2 层"), "{error}");
    }

    #[test]
    fn attach_session_rejects_unknown_job_and_empty_session() {
        let board = fresh();
        assert!(board.attach_session("nope", "child").is_err());
        let job = board.spawn(request("任务", None)).expect("spawn");
        assert!(board.attach_session(&job.id, "   ").is_err());
    }

    #[test]
    fn settle_truncates_summary_on_char_boundary() {
        let board = fresh();
        let job = board.spawn(request("任务", None)).expect("spawn");
        let long = "汉".repeat(SUMMARY_LIMIT);
        let settled = board
            .settle(Report {
                job_id: job.id,
                ok: true,
                summary: Some(long),
                error: None,
                session_id: None,
                cancelled: false,
            })
            .expect("settle");
        let summary = settled.summary.expect("有摘要");
        assert!(summary.len() <= SUMMARY_LIMIT, "摘要超过 2KB");
        assert!(settled.summary_truncated, "截断必须标记出来");
        assert!(summary.ends_with('…'));
        // 每个字符都是完整汉字：能重新解析回 UTF-8
        assert!(summary.is_char_boundary(summary.len()));
    }

    #[test]
    fn settle_is_idempotent_and_keeps_terminal_state() {
        let board = fresh();
        let job = board.spawn(request("任务", None)).expect("spawn");
        let report = Report {
            job_id: job.id.clone(),
            ok: true,
            summary: Some("第一次".to_string()),
            error: None,
            session_id: Some("child-x".to_string()),
            cancelled: false,
        };
        let first = board.settle(report.clone()).expect("settle");
        assert_eq!(first.status, Status::Done);
        let second = board
            .settle(Report {
                summary: Some("第二次".to_string()),
                ok: false,
                ..report
            })
            .expect("settle 幂等");
        assert_eq!(second.status, Status::Done, "终态不被覆盖");
        assert_eq!(second.summary.as_deref(), Some("第一次"));
    }

    /// 父会话取消：终态钉成 `Cancelled`，之后子任务报「成功」也不能翻案。
    #[test]
    fn parent_cancel_wins_over_late_report() {
        let board = fresh();
        let job = board.spawn(request("长任务", None)).expect("spawn");
        let cancelled = board.cancel(&job.id, Some("用户改主意了")).expect("cancel");
        assert_eq!(cancelled.status, Status::Cancelled);
        assert_eq!(cancelled.error.as_deref(), Some("用户改主意了"));

        let settled = board
            .settle(Report {
                job_id: job.id.clone(),
                ok: true,
                summary: Some("我跑完了".to_string()),
                error: None,
                session_id: None,
                cancelled: false,
            })
            .expect("settle");
        assert_eq!(settled.status, Status::Cancelled, "终态不被覆盖");
        assert_eq!(settled.summary, None, "取消后不该再挂摘要");
    }

    /// 重复取消幂等；未收尾的判定只按台账状态，不假装成功。
    #[test]
    fn cancel_is_idempotent_and_reports_unknown_jobs() {
        let board = fresh();
        let job = board.spawn(request("任务", None)).expect("spawn");
        let first = board.cancel(&job.id, None).expect("cancel");
        let second = board.cancel(&job.id, None).expect("再 cancel");
        assert_eq!(first.status, second.status);
        assert_eq!(
            second.error.as_deref(),
            Some("父会话取消了该子任务"),
            "没给原因时要有可读默认"
        );
        assert!(board.cancel("nope", None).is_err());
    }

    /// 等审批标记：只在对进行中的任务有意义；settle / cancel 都要把它清掉。
    #[test]
    fn awaiting_approval_is_settable_and_cleared_on_settle() {
        let board = fresh();
        let job = board.spawn(request("要写文件的任务", None)).expect("spawn");
        let marked = board
            .set_awaiting_approval(&job.id, true)
            .expect("标记等待审批");
        assert!(marked.awaiting_approval);

        let settled = board
            .settle(Report {
                job_id: job.id.clone(),
                ok: true,
                summary: Some("做完了".to_string()),
                error: None,
                session_id: None,
                cancelled: false,
            })
            .expect("settle");
        assert!(!settled.awaiting_approval, "收尾后不该还挂着「等审批」");

        // 终态之后再标记是空操作，不能把已收尾的任务说成在等审批
        let again = board
            .set_awaiting_approval(&job.id, true)
            .expect("对终态标记");
        assert!(!again.awaiting_approval);
    }

    #[test]
    fn awaiting_approval_is_cleared_by_cancel() {
        let board = fresh();
        let job = board.spawn(request("要写文件的任务", None)).expect("spawn");
        board.set_awaiting_approval(&job.id, true).expect("标记");
        let cancelled = board.cancel(&job.id, None).expect("cancel");
        assert!(!cancelled.awaiting_approval);
    }

    #[test]
    fn cancelled_report_marks_job_cancelled() {
        let board = fresh();
        let job = board.spawn(request("任务", None)).expect("spawn");
        let settled = board
            .settle(Report {
                job_id: job.id,
                ok: false,
                summary: None,
                error: None,
                session_id: None,
                cancelled: true,
            })
            .expect("settle");
        assert_eq!(settled.status, Status::Cancelled);
    }

    #[test]
    fn unknown_job_is_rejected() {
        let board = fresh();
        assert!(board.view("nope").is_err());
        assert!(
            board
                .settle(Report {
                    job_id: "nope".to_string(),
                    ok: true,
                    summary: None,
                    error: None,
                    session_id: None,
                    cancelled: false,
                })
                .is_err()
        );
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
