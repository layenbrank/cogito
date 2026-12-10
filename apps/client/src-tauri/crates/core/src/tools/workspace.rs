//! `cogito_workspace_*`：Agent 工作区的目录白名单与受限读写。
//!
//! 越界判定：目标与白名单目录都先 `canonicalize`，再按路径分量比对前缀 ——
//! symlink 指向白名单之外时会被解析成真实路径再拒绝（不是字符串前缀匹配）。
//! 单次读取有字节上限：读进整个仓库会把上下文撑爆。
//!
//! 写入（S3）：Agent 只能经 `cogito_workspace_write` / `cogito_workspace_patch` 改文件，
//! goose 内置 `text_editor` / `str_replace` / `apply_patch` 在审批层被 `never_allow`。
//! 路径守卫分两档：
//! - **HARD**：目标路径里出现 `.git` 分量 → 永久拒绝（改 hook 等于拿到执行权）；
//! - **SOFT**：`.env` / `.env.*` / `*.pem` / `*.key` / `*.p12` / `*.pfx` / `id_rsa*` 等
//!   → 需要用户确认（前端审批卡），工具侧必须收到 `confirm: true` 才落盘。
//!
//! 每次写入前把旧内容快照到临时目录（`cogito-agent-snapshots`），回执里同时给出
//! `previous`（前 20000 字符）与 `snapshotPath`，供 diff 卡 / 回滚复用。
use std::{
    ffi::OsString,
    fs,
    path::{Component, Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};

use cogito_database::entity::agent_workspace_folder as schema;
use sea_orm::DatabaseConnection;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use super::{Effect, Risk, ToolSpec, describe, describe_with_risk};
use crate::agent_workspace_folder::Service;

pub const LIST: &str = "cogito_workspace_list";
pub const READ: &str = "cogito_workspace_read";
pub const WRITE: &str = "cogito_workspace_write";
pub const PATCH: &str = "cogito_workspace_patch";
pub const SEARCH: &str = "cogito_workspace_search";
pub const GLOB: &str = "cogito_workspace_glob";

/// 默认读取上限 256 KB；硬上限 1 MB。
const DEFAULT_MAX_BYTES: u64 = 256 * 1024;
const HARD_MAX_BYTES: u64 = 1024 * 1024;
/// 默认单次返回行数（不传 `limit` 时）与单次硬上限。
///
/// 工具输出是模型上下文里最大的一块：读一个 2000 行的文件等于把整份源码再回传一遍。
/// 默认只给 400 行，模型需要更多时带 `offset` 续读。
const DEFAULT_READ_LINES: usize = 400;
const MAX_READ_LINES: usize = 5_000;
/// 单次写入上限 2 MB：再大就不是「改代码」，而是二进制搬运。
const MAX_WRITE_BYTES: usize = 2 * 1024 * 1024;
/// 文本搜索：默认/最多返回条数；单文件大小与扫描文件数都有上限（巨型仓库不能把一轮拖死）。
const DEFAULT_SEARCH_HITS: usize = 50;
const MAX_SEARCH_HITS: usize = 200;
/// glob 默认/最多返回条数。
const DEFAULT_GLOB_RESULTS: usize = 200;
const MAX_GLOB_RESULTS: usize = 1_000;
const MAX_SEARCH_FILE_BYTES: u64 = 512 * 1024;
const MAX_SEARCH_FILES: usize = 5_000;
/// 命中行只给定位与片段，全文仍要 read。
const SEARCH_LINE_MAX_CHARS: usize = 300;
/// 不可能包含业务代码的目录：不进去，免得搜索变成磁盘扫描。
const SKIP_DIRS: &[&str] = &[
    ".git",
    "node_modules",
    "target",
    "dist",
    "build",
    ".next",
    ".turbo",
    "coverage",
    ".venv",
    "venv",
    "__pycache__",
];
/// 回执里带回的旧内容预览长度。
const PREVIEW_CHARS: usize = 20_000;
/// 回执里每个替换区域的 diff 行数上限（多了会把模型上下文吃光）。
const DIFF_MAX_REGION_LINES: usize = 40;
/// 回执里 diff 的总字符上限。
const DIFF_MAX_CHARS: usize = 6_000;
/// 快照目录（系统临时目录下，随机器清理）。
const SNAPSHOT_DIR: &str = "cogito-agent-snapshots";

/// 永久禁止 Agent 写入的目录分量。
const LOCKED_SEGMENTS: &[&str] = &[".git"];
/// 需要逐次确认的文件前缀（`.env` / `.env.local` / `id_rsa.pub` …）。
const CONFIRM_PREFIXES: &[&str] = &[".env", "id_rsa", "id_ed25519", "id_ecdsa"];
/// 需要逐次确认的扩展名。
const CONFIRM_EXTENSIONS: &[&str] = &["pem", "key", "p12", "pfx"];
/// 桥注入的「无人值守」标记（目标模式）。键名固定，**模型无法伪造**：
/// 桥在调工具前会按 `agent_goal.status` 覆写这个字段。
pub const UNATTENDED_KEY: &str = "__unattended";

/// 写路径守卫结论。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WriteGuard {
    Allow,
    /// 受保护文件：需要用户确认（前端审批卡）。
    Confirm,
    /// 永久拒绝：`.git` 之类。
    Locked,
}

/// 这个模块是否接管该工具名（供 `tools::call` 分发）。
#[must_use]
pub fn owns(name: &str) -> bool {
    name == LIST || name == READ || name == WRITE || name == PATCH || name == SEARCH || name == GLOB
}

/// 去掉 Windows verbatim 前缀（`\\?\C:\x` → `C:\x`、`\\?\UNC\srv\s\x` → `\\srv\x`）。
///
/// `fs::canonicalize` 在 Windows 上一定返回 verbatim 形式。内部做前缀比较没问题
/// （两边都经过同一条路），但**一旦写进回执或错误文案**，模型看到的就是「我没传过的
/// 路径」—— 实测子任务因此怀疑工具跑到了别的目录，下游拼正则、做字符串比较也全对不上。
#[must_use]
pub fn plain(path: PathBuf) -> PathBuf {
    #[cfg(windows)]
    {
        if let Some(text) = path.to_str() {
            if let Some(rest) = text.strip_prefix(r"\\?\UNC\") {
                return PathBuf::from(format!(r"\\{rest}"));
            }
            if let Some(rest) = text.strip_prefix(r"\\?\") {
                return PathBuf::from(rest);
            }
        }
    }
    path
}

/// `fs::canonicalize` + 去 verbatim 前缀：本模块的路径**只从这一条路进来**。
fn canonical(path: &Path) -> std::io::Result<PathBuf> {
    fs::canonicalize(path).map(plain)
}

/// 越界报错：把**可用的根**一起说清楚。
///
/// 只说「不在白名单」会让模型反复换路径试错 —— 它根本不知道白名单是什么。
fn outside_roots(path: &Path, roots: &[PathBuf]) -> String {
    let listed = roots
        .iter()
        .map(|root| root.display().to_string())
        .collect::<Vec<_>>()
        .join(" | ");
    format!(
        "{} 不在已登记的工作区目录内；可用的根：{listed}（传 cwd / path 时用它下面的绝对路径）",
        path.display()
    )
}

/// 把可选的 `cwd` 收敛成「要遍历的根」。
///
/// `cwd` 常常是**会话 cwd**，而会话没绑工作区时它是用户家目录 —— 直接报错等于
/// 「第一次调用必然失败」，模型只能靠猜。这里统一三条：
/// 1. 在某个根内 → 就只搜那一个；
/// 2. 不在任何根内 → 报错并列出可用的根（不静默替换成别的目录：那会让「0 个匹配」变成谎话）；
/// 3. 传的是文件 → 报错。
fn scope_roots(roots: Vec<PathBuf>, raw: Option<&str>) -> Result<(Vec<PathBuf>, Option<String>), String> {
    let Some(raw) = raw.map(str::trim).filter(|value| !value.is_empty()) else {
        return Ok((roots, None));
    };
    let target = canonical(Path::new(raw)).map_err(|error| format!("无法访问 {raw}：{error}"))?;
    if !target.is_dir() {
        return Err(format!("{} 不是目录", target.display()));
    }
    if roots.iter().any(|root| target.starts_with(root)) {
        let shown = target.display().to_string();
        return Ok((vec![target], Some(shown)));
    }
    Err(outside_roots(&target, &roots))
}

#[must_use]
pub fn specs() -> Vec<ToolSpec> {
    vec![
        list_spec(),
        read_spec(),
        write_spec(),
        patch_spec(),
        search_spec(),
        glob_spec(),
    ]
}

fn list_spec() -> ToolSpec {
    describe_with_risk(
        LIST,
        "列出 Agent 工作区已登记的目录（可按 workspaceID 过滤）。这些目录是读写文件的允许范围。",
        Effect::Read,
        Risk::Read,
        json!({
            "type": "object",
            "properties": {
                "workspaceID": { "type": "string", "description": "只列该工作区的目录；省略则列全部" }
            },
            "additionalProperties": false
        }),
    )
}

fn read_spec() -> ToolSpec {
    describe_with_risk(
        READ,
        "读取工作区目录内的文本文件（超出白名单或非 UTF-8 会被拒绝）。默认只返回 400 行，\
         需要更多时带 offset（起始行，从 1 开始）与 limit（行数）续读；回执里的 nextOffset\
         就是下一页的起点。只要结构/签名时优先用 cogito_code_outline，不要整文件读。",
        Effect::Read,
        Risk::Read,
        json!({
            "type": "object",
            "properties": {
                "path": { "type": "string", "description": "文件绝对路径；必须在已登记的工作区目录内" },
                "workspaceID": { "type": "string", "description": "限定只在该工作区的目录内查找" },
                "offset": { "type": "integer", "minimum": 1, "description": "起始行（从 1 开始），默认 1" },
                "limit": { "type": "integer", "minimum": 1, "maximum": MAX_READ_LINES, "description": "本次返回多少行，默认 400" },
                "maxBytes": { "type": "integer", "description": "文件读取字节上限，默认 262144，最大 1048576" }
            },
            "required": ["path"],
            "additionalProperties": false
        }),
    )
}

fn search_spec() -> ToolSpec {
    describe_with_risk(
        SEARCH,
        "在工作区目录内搜索文件内容或文件名（默认遵守 .gitignore，跳过依赖/构建产物）：返回 `path:line:text`。\
         找「这个词 / 这个函数名在哪」先用它；要看结构（类/函数/引用）用 cogito_code_outline / cogito_code_refs；\
         要按 glob 列文件用 cogito_workspace_glob。",
        Effect::Read,
        Risk::Read,
        json!({
            "type": "object",
            "properties": {
                "pattern": { "type": "string", "description": "要搜的文本片段；regex=true 时按正则解释" },
                "regex": { "type": "boolean", "description": "把 pattern 当正则（Rust regex 语法），默认 false" },
                "mode": {
                    "type": "string",
                    "enum": ["content", "files"],
                    "description": "content=返回命中行（默认）；files=只返回命中的文件路径"
                },
                "exclude": {
                    "type": "array",
                    "items": { "type": "string" },
                    "description": "额外排除的 glob（相对工作区根），例如 **/__snapshots__/**"
                },
                "workspaceID": { "type": "string", "description": "限定只在该工作区的目录内搜索" },
                "maxHits": { "type": "integer", "minimum": 1, "maximum": MAX_SEARCH_HITS, "description": "最多返回多少条，默认 50" },
                "context": { "type": "integer", "minimum": 0, "maximum": 5, "description": "每条命中带回上下各 N 行，默认 0" },
                "caseSensitive": { "type": "boolean", "description": "是否区分大小写，默认 false" }
            },
            "required": ["pattern"],
            "additionalProperties": false
        }),
    )
}

fn glob_spec() -> ToolSpec {
    describe(
        GLOB,
        "按 glob 列出工作区内的文件/目录（默认遵守 .gitignore，跳过 node_modules/target 等）。pattern 相对 cwd（不传 cwd 时相对每个工作区根）。例如 `**/*.ts`、`src/**/mod.rs`、`*.md`。",
        Effect::Read,
        json!({
            "type": "object",
            "properties": {
                "pattern": { "type": "string", "description": "glob，例如 `**/*.ts`（支持 * ? ** {a,b}）" },
                "cwd": { "type": "string", "description": "限定在某个目录下搜索（绝对路径，必须在工作区内）" },
                "exclude": {
                    "type": "array",
                    "items": { "type": "string" },
                    "description": "额外排除的 glob，例如 **/__snapshots__/**"
                },
                "includeDirs": { "type": "boolean", "description": "是否把目录也列出来，默认 false" },
                "maxResults": { "type": "integer", "minimum": 1, "maximum": MAX_GLOB_RESULTS, "description": "最多返回多少条，默认 200" },
                "workspaceID": { "type": "string", "description": "限定只在该工作区的目录内查找" }
            },
            "required": ["pattern"],
            "additionalProperties": false
        }),
    )
}

fn write_spec() -> ToolSpec {
    describe_with_risk(
        WRITE,
        "在工作区内写入/覆盖一个文本文件（整文件写入）。`.git` 内的路径永久拒绝；`.env` / `*.pem` 等受保护文件需要用户确认后带 confirm=true 重试。",
        Effect::Write,
        Risk::Guarded,
        json!({
            "type": "object",
            "properties": {
                "path": { "type": "string", "description": "文件绝对路径；必须在已登记的工作区目录内" },
                "content": { "type": "string", "description": "写入的完整内容（UTF-8），最大 2 MB" },
                "workspaceID": { "type": "string", "description": "限定只在该工作区的目录内查找" },
                "createParents": { "type": "boolean", "description": "父目录不存在时是否创建，默认 false" },
                "confirm": { "type": "boolean", "description": "受保护文件（.env / *.pem 等）必须由用户确认后置 true" },
                "expectedHash": { "type": "string", "description": "cogito_workspace_read 返回的 hash；带上它可防止覆盖读后被外部改过的文件" }
            },
            "required": ["path", "content"],
            "additionalProperties": false
        }),
    )
}

fn patch_spec() -> ToolSpec {
    describe_with_risk(
        PATCH,
        "在工作区内做定点替换：`path + edits`（单文件）或 `files[]`（多文件、要么全成功要么一个不落盘）。\
         edits 支持文本锚点（oldText，先精确后容忍 CRLF/行尾空白）或行号锚点（startLine/endLine，1 开始、含端点）；\
         多段编辑按数组顺序应用，行号以应用那一刻的文本为准。\
         回执带 matches（命中行号与精度）与 diff；`preview:true` 只校验并返回 diff/matches，不落盘。\
         跨文件重构（改名/改签名）优先用 files 一次提交。`.git` 永久拒绝；受保护文件需要 confirm=true。",
        Effect::Write,
        Risk::Guarded,
        json!({
            "type": "object",
            "properties": {
                "path": { "type": "string", "description": "文件绝对路径；必须在已登记的工作区目录内" },
                "edits": {
                    "type": "array",
                    "description": "按顺序应用的替换列表",
                    "items": {
                        "type": "object",
                        "properties": {
                            "oldText": { "type": "string", "description": "要替换的原文（必须唯一命中，除非 replaceAll）；用 startLine 时可省略" },
                            "newText": { "type": "string", "description": "替换后的文本" },
                            "replaceAll": { "type": "boolean", "description": "命中多处时全部替换，默认 false" },
                            "startLine": { "type": "integer", "minimum": 1, "description": "1 开始的起始行（含）；给出后可不传 oldText" },
                            "endLine": { "type": "integer", "minimum": 1, "description": "结束行（含），省略 = 只改 startLine 一行" }
                        },
                        "required": ["newText"],
                        "additionalProperties": false
                    }
                },
                "files": {
                    "type": "array",
                    "description": "多文件原子修改（与 path/edits 二选一）",
                    "items": {
                        "type": "object",
                        "properties": {
                            "path": { "type": "string", "description": "文件绝对路径" },
                            "edits": {
                                "type": "array",
                                "items": {
                                    "type": "object",
                                    "properties": {
                                        "oldText": { "type": "string" },
                                        "newText": { "type": "string" },
                                        "replaceAll": { "type": "boolean" },
                                        "startLine": { "type": "integer", "minimum": 1 },
                                        "endLine": { "type": "integer", "minimum": 1 }
                                    },
                                    "required": ["newText"],
                                    "additionalProperties": false
                                }
                            },
                            "expectedHash": { "type": "string", "description": "该文件 read 返回的 hash" },
                            "confirm": { "type": "boolean", "description": "受保护文件逐文件确认" }
                        },
                        "required": ["path", "edits"],
                        "additionalProperties": false
                    }
                },
                "workspaceID": { "type": "string", "description": "限定只在该工作区的目录内查找" },
                "confirm": { "type": "boolean", "description": "受保护文件（.env / *.pem 等）必须由用户确认后置 true" },
                "expectedHash": { "type": "string", "description": "cogito_workspace_read 返回的 hash；带上它可防止改到读后被外部改过的文件" },
                "preview": { "type": "boolean", "description": "只校验并返回 diff/matches，不写盘（默认 false）" }
            },
            "required": [],
            "anyOf": [
                { "required": ["path", "edits"] },
                { "required": ["files"] }
            ],
            "additionalProperties": false
        }),
    )
}

pub async fn call(db: &DatabaseConnection, name: &str, arguments: &Value) -> Result<Value, String> {
    match name {
        LIST => list(db, arguments).await,
        READ => read(db, arguments).await,
        WRITE => write(db, arguments).await,
        PATCH => patch(db, arguments).await,
        SEARCH => search(db, arguments).await,
        GLOB => glob(db, arguments).await,
        other => Err(format!("未知工具：{other}")),
    }
}

async fn list(db: &DatabaseConnection, arguments: &Value) -> Result<Value, String> {
    let params = schema::ReadP::One(schema::Read {
        id: None,
        workspaceID: arguments
            .get("workspaceID")
            .and_then(Value::as_str)
            .map(str::to_string),
    });
    let rows = Service::toRead(db, params)
        .await
        .map_err(|error| error.to_string())?;
    serde_json::to_value(rows).map_err(|error| error.to_string())
}

async fn read(db: &DatabaseConnection, arguments: &Value) -> Result<Value, String> {
    let raw = arguments
        .get("path")
        .and_then(Value::as_str)
        .ok_or_else(|| "缺少参数 path".to_string())?;
    let max_bytes = arguments
        .get("maxBytes")
        .and_then(Value::as_u64)
        .unwrap_or(DEFAULT_MAX_BYTES)
        .clamp(1, HARD_MAX_BYTES);

    let roots = find_roots(db, arguments.get("workspaceID").and_then(Value::as_str)).await?;
    if roots.is_empty() {
        return Err("没有可用的工作区目录（未登记或目录不存在）".to_string());
    }

    let target = canonical(Path::new(raw)).map_err(|error| format!("无法访问 {raw}：{error}"))?;
    let Some(root) = roots.iter().find(|root| target.starts_with(root)) else {
        return Err(outside_roots(&target, &roots));
    };
    let metadata = fs::metadata(&target).map_err(|error| format!("读取失败：{error}"))?;
    if !metadata.is_file() {
        return Err(format!("{} 不是文件", target.display()));
    }

    let bytes = fs::read(&target).map_err(|error| format!("读取失败：{error}"))?;
    let capped = &bytes[..(max_bytes as usize).min(bytes.len())];
    // 截断可能切在多字节字符中间：lossy 解码，宁可多一个替换符也不要报错
    let full = String::from_utf8_lossy(capped);
    let page = paginate_lines(
        &full,
        arguments.get("offset").and_then(Value::as_u64),
        arguments.get("limit").and_then(Value::as_u64),
    );
    let bytes_truncated = capped.len() < bytes.len();

    Ok(json!({
        "path": target.to_string_lossy(),
        "root": root.to_string_lossy(),
        "bytes": bytes.len(),
        // 全文指纹（不是分页内容的）：写回时带 expectedHash 即可发现「读到之后文件被改过」
        "hash": content_hash(&bytes),
        // `truncated` 同时覆盖「字节被截」与「还有下一页」：模型只需看这一个标志
        "truncated": bytes_truncated || page.next_offset.is_some(),
        "bytesTruncated": bytes_truncated,
        "startLine": page.start_line,
        "endLine": page.end_line,
        "totalLines": page.total_lines,
        "nextOffset": page.next_offset,
        "content": page.content,
    }))
}

/// 一次读取返回的窗口。
struct ReadPage {
    content: String,
    start_line: usize,
    end_line: usize,
    total_lines: usize,
    next_offset: Option<usize>,
}

/// 按行切片：`offset` 从 1 开始；不给 `limit` 时取默认值（宁可多一次续读，也不默整文件回传）。
fn paginate_lines(content: &str, offset: Option<u64>, limit: Option<u64>) -> ReadPage {
    let total_lines = content.lines().count();
    let start = offset.unwrap_or(1).max(1) as usize;
    let take = limit
        .map(|value| value as usize)
        .unwrap_or(DEFAULT_READ_LINES)
        .clamp(1, MAX_READ_LINES);
    let body: Vec<&str> = content.lines().skip(start - 1).take(take).collect();
    let lines = body.len();
    let end_line = if lines == 0 {
        start.saturating_sub(1)
    } else {
        start + lines - 1
    };
    let next_offset = (end_line < total_lines).then_some(end_line + 1);
    ReadPage {
        content: body.join("\n"),
        start_line: start,
        end_line,
        total_lines,
        next_offset,
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct SearchHit {
    path: String,
    line: usize,
    text: String,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    before: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    after: Vec<String>,
}

#[derive(Debug, Default)]
struct SearchStats {
    files_scanned: usize,
    skipped_large: usize,
    scan_truncated: bool,
}

/// 一次搜索的匹配器：字面量（大小写可选）或正则。
struct SearchPattern {
    needle: String,
    needle_fold: String,
    case_sensitive: bool,
    regex: Option<regex::Regex>,
}

impl SearchPattern {
    fn build(pattern: &str, case_sensitive: bool, regex_mode: bool) -> Result<Self, String> {
        let compiled = if regex_mode {
            let mut builder = regex::RegexBuilder::new(pattern);
            builder
                .case_insensitive(!case_sensitive)
                .size_limit(4 * 1024 * 1024);
            Some(
                builder
                    .build()
                    .map_err(|error| format!("正则不合法：{error}"))?,
            )
        } else {
            None
        };
        Ok(Self {
            needle: pattern.to_string(),
            needle_fold: pattern.to_lowercase(),
            case_sensitive,
            regex: compiled,
        })
    }

    fn matches(&self, line: &str) -> bool {
        if let Some(regex) = &self.regex {
            return regex.is_match(line);
        }
        if self.case_sensitive {
            line.contains(&self.needle)
        } else {
            line.to_lowercase().contains(&self.needle_fold)
        }
    }
}

/// 递归扫一棵目录树：遵守 `.gitignore`，跳过构建产物/依赖/.git，只读文本文件。
fn find_hits(
    root: &Path,
    pattern: &SearchPattern,
    max_hits: usize,
    files_only: bool,
    context: usize,
    excludes: &[String],
) -> Result<(Vec<SearchHit>, SearchStats), String> {
    let mut hits = Vec::new();
    let mut stats = SearchStats::default();

    let mut overrides = ignore::overrides::OverrideBuilder::new(root);
    for exclude in excludes {
        overrides
            .add(&format!("!{exclude}"))
            .map_err(|error| format!("exclude 不是合法 glob：{error}"))?;
    }
    let overrides = overrides
        .build()
        .map_err(|error| format!("glob 编译失败：{error}"))?;

    let mut builder = ignore::WalkBuilder::new(root);
    builder
        .hidden(false)
        .parents(false)
        .git_global(false)
        .git_ignore(true)
        .git_exclude(true)
        .require_git(false)
        .ignore(true)
        .follow_links(false)
        .overrides(overrides)
        .filter_entry(|entry| !is_skipped_dir(entry));

    for entry in builder.build() {
        let Ok(entry) = entry else {
            continue;
        };
        let Some(file_type) = entry.file_type() else {
            continue;
        };
        if !file_type.is_file() {
            continue;
        }
        if stats.files_scanned >= MAX_SEARCH_FILES {
            stats.scan_truncated = true;
            break;
        }
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        if meta.len() > MAX_SEARCH_FILE_BYTES {
            stats.skipped_large += 1;
            continue;
        }
        stats.files_scanned += 1;
        let path = entry.path();
        let Ok(bytes) = fs::read(path) else {
            continue;
        };
        // 二进制（非 UTF-8）直接跳过：多数是图片/编译产物
        let Ok(display) = String::from_utf8(bytes) else {
            continue;
        };
        let lines: Vec<&str> = display.lines().collect();
        for (index, line) in lines.iter().enumerate() {
            if !pattern.matches(line) {
                continue;
            }
            let (before, after) = if files_only || context == 0 {
                (Vec::new(), Vec::new())
            } else {
                let from = index.saturating_sub(context);
                let to = (index + context + 1).min(lines.len());
                (
                    lines[from..index]
                        .iter()
                        .map(|value| truncate_chars(value.trim(), SEARCH_LINE_MAX_CHARS))
                        .collect(),
                    lines[index + 1..to]
                        .iter()
                        .map(|value| truncate_chars(value.trim(), SEARCH_LINE_MAX_CHARS))
                        .collect(),
                )
            };
            hits.push(SearchHit {
                path: path.to_string_lossy().to_string(),
                line: if files_only { 0 } else { index + 1 },
                text: if files_only {
                    String::new()
                } else {
                    truncate_chars(line.trim(), SEARCH_LINE_MAX_CHARS)
                },
                before,
                after,
            });
            if hits.len() >= max_hits {
                return Ok((hits, stats));
            }
            if files_only {
                break;
            }
        }
    }
    Ok((hits, stats))
}

fn truncate_chars(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        return text.to_string();
    }
    let mut out: String = text.chars().take(max).collect();
    out.push('…');
    out
}

async fn search(db: &DatabaseConnection, arguments: &Value) -> Result<Value, String> {
    let pattern = arguments
        .get("pattern")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    if pattern.is_empty() {
        return Err("缺少参数 pattern（要搜索的文本片段）".to_string());
    }
    let case_sensitive = arg_bool(arguments, "caseSensitive");
    let regex_mode = arg_bool(arguments, "regex");
    let files_only = arguments.get("mode").and_then(Value::as_str) == Some("files");
    let matcher = SearchPattern::build(pattern, case_sensitive, regex_mode)?;
    let max_hits = arguments
        .get("maxHits")
        .and_then(Value::as_u64)
        .map(|value| value as usize)
        .unwrap_or(DEFAULT_SEARCH_HITS)
        .clamp(1, MAX_SEARCH_HITS);
    let context = arguments
        .get("context")
        .and_then(Value::as_u64)
        .unwrap_or(0)
        .clamp(0, 5) as usize;
    let excludes = string_list(arguments, "exclude");

    let roots = find_roots(db, arguments.get("workspaceID").and_then(Value::as_str)).await?;
    if roots.is_empty() {
        return Err("没有可用的工作区目录（未登记或目录不存在）".to_string());
    }
    // spec 一直写着 `cwd`，实现里却从来没读过它：模型传了「只在某目录下搜」却被
    // 全工作区扫一遍，命中里混着别的仓库的同名文件。收敛口径与 glob 一致。
    let (roots, cwd_shown) = scope_roots(roots, arguments.get("cwd").and_then(Value::as_str))?;

    let mut hits: Vec<SearchHit> = Vec::new();
    let mut stats = SearchStats::default();
    for root in &roots {
        let remaining = max_hits.saturating_sub(hits.len());
        if remaining == 0 {
            break;
        }
        let (mut found, part) = find_hits(root, &matcher, remaining, files_only, context, &excludes)?;
        hits.append(&mut found);
        stats.files_scanned += part.files_scanned;
        stats.skipped_large += part.skipped_large;
        stats.scan_truncated |= part.scan_truncated;
    }

    if files_only {
        let mut files: Vec<String> = hits.into_iter().map(|hit| hit.path).collect();
        files.sort();
        files.dedup();
        let count = files.len();
        return Ok(json!({
            "pattern": pattern,
            "mode": "files",
            "count": count,
            "truncated": stats.scan_truncated || count >= max_hits,
            "filesScanned": stats.files_scanned,
            "skippedLarge": stats.skipped_large,
            "files": files,
        }));
    }

    let mut payload = json!({
        "pattern": pattern,
        "mode": "content",
        "count": hits.len(),
        // `truncated` = 还能搜到更多（命中满额）或扫描到了文件数上限
        "truncated": stats.scan_truncated || hits.len() >= max_hits,
        "filesScanned": stats.files_scanned,
        "skippedLarge": stats.skipped_large,
        "hits": hits,
    });
    if let Some(shown) = cwd_shown {
        payload["cwd"] = json!(shown);
    }
    Ok(payload)
}

/// 目录遍历时统一跳过的目录（与内容搜索同一份名单）。
fn is_skipped_dir(entry: &ignore::DirEntry) -> bool {
    entry.file_type().is_some_and(|kind| kind.is_dir())
        && SKIP_DIRS
            .iter()
            .any(|skip| entry.file_name().to_string_lossy() == *skip)
}

/// 按 glob 列出工作区内的文件/目录：默认遵守 `.gitignore`，跳过依赖与构建产物。
///
/// 模型目前没有「列目录」能力（`cogito_workspace_list` 列的是登记根），
/// 想找 `**/*.ts` 只能先猜路径再试读，是长任务里最常见的无效往返。
async fn glob(db: &DatabaseConnection, arguments: &Value) -> Result<Value, String> {
    let pattern = arguments
        .get("pattern")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    if pattern.is_empty() {
        return Err("缺少参数 pattern（glob，例如 **/*.ts）".to_string());
    }
    let include_dirs = arg_bool(arguments, "includeDirs");
    let max_results = arguments
        .get("maxResults")
        .and_then(Value::as_u64)
        .map(|value| value as usize)
        .unwrap_or(DEFAULT_GLOB_RESULTS)
        .clamp(1, MAX_GLOB_RESULTS);

    let roots = find_roots(db, arguments.get("workspaceID").and_then(Value::as_str)).await?;
    if roots.is_empty() {
        return Err("没有可用的工作区目录（未登记或目录不存在）".to_string());
    }
    let (roots, cwd_shown) = scope_roots(roots, arguments.get("cwd").and_then(Value::as_str))?;
    let excludes = string_list(arguments, "exclude");

    let mut matches: Vec<Value> = Vec::new();
    let mut truncated = false;
    'roots: for root in &roots {
        let mut overrides = ignore::overrides::OverrideBuilder::new(root);
        overrides
            .add(pattern)
            .map_err(|error| format!("pattern 不是合法 glob：{error}"))?;
        for exclude in &excludes {
            overrides
                .add(&format!("!{exclude}"))
                .map_err(|error| format!("exclude 不是合法 glob：{error}"))?;
        }
        let overrides = overrides
            .build()
            .map_err(|error| format!("glob 编译失败：{error}"))?;

        let mut builder = ignore::WalkBuilder::new(root);
        builder
            .hidden(false)
            .parents(false)
            .git_global(false)
            .git_ignore(true)
            .git_exclude(true)
            .ignore(true)
            .follow_links(false)
            .overrides(overrides)
            .filter_entry(|entry| !is_skipped_dir(entry));
        for entry in builder.build() {
            let Ok(entry) = entry else {
                continue;
            };
            let path = entry.path();
            if path == root.as_path() {
                continue;
            }
            let Some(file_type) = entry.file_type() else {
                continue;
            };
            if file_type.is_dir() && !include_dirs {
                continue;
            }
            matches.push(json!({
                "path": path.to_string_lossy(),
                "isDir": file_type.is_dir(),
                "size": entry.metadata().ok().map(|meta| meta.len()),
            }));
            if matches.len() >= max_results {
                truncated = true;
                break 'roots;
            }
        }
    }
    matches.sort_by(|left, right| {
        left["path"]
            .as_str()
            .unwrap_or_default()
            .cmp(right["path"].as_str().unwrap_or_default())
    });

    let count = matches.len();
    let mut payload = json!({
        "pattern": pattern,
        "count": count,
        "truncated": truncated,
        "matches": matches,
    });
    // 回执里写明**实际遍历的目录**：模型传的 cwd 与最终根不一致时（比如根收敛）
    // 它必须能看出「这 0 个匹配是关于哪个目录的」
    if let Some(shown) = cwd_shown {
        payload["cwd"] = json!(shown);
    }
    if count == 0 {
        payload["hint"] = json!(
            "没有匹配：确认 pattern 的写法（相对 cwd），以及目标是否被 .gitignore 忽略。"
        );
    }
    Ok(payload)
}

async fn write(db: &DatabaseConnection, arguments: &Value) -> Result<Value, String> {
    let raw = arguments
        .get("path")
        .and_then(Value::as_str)
        .ok_or_else(|| "缺少参数 path".to_string())?;
    let content = arguments
        .get("content")
        .and_then(Value::as_str)
        .ok_or_else(|| "缺少参数 content".to_string())?;
    if content.len() > MAX_WRITE_BYTES {
        return Err(format!(
            "内容 {} 字节，超过单次写入上限 {MAX_WRITE_BYTES} 字节；请拆成多次写入",
            content.len()
        ));
    }

    let target = resolve_write_target(
        db,
        arguments.get("workspaceID").and_then(Value::as_str),
        raw,
        arg_bool(arguments, "createParents"),
    )
    .await?;
    let guard = guard_for(&target);
    let unattended = arg_bool(arguments, UNATTENDED_KEY);
    check_guard(&target, arg_bool(arguments, "confirm"), unattended)?;

    let previous_bytes = fs::read(&target).ok();
    if let Some(expected) = arguments.get("expectedHash").and_then(Value::as_str) {
        match previous_bytes.as_deref() {
            Some(bytes) if content_hash(bytes) == expected => {}
            Some(bytes) => {
                return Err(format!(
                    "文件已被改动：expectedHash={expected}，当前 hash={}。请先重新 cogito_workspace_read 再写。",
                    content_hash(bytes)
                ));
            }
            None => {
                return Err(
                    "文件不存在，无法校验 expectedHash；新建文件请去掉该参数".to_string()
                );
            }
        }
    }
    let created = previous_bytes.is_none();
    let snapshot = write_snapshot(&target, previous_bytes.as_deref())?;
    write_atomic(&target, content.as_bytes())?;

    Ok(json!({
        "path": target.to_string_lossy(),
        "guard": guard_label(guard, unattended),
        "created": created,
        "bytes": content.len(),
        "hash": content_hash(content.as_bytes()),
        "previous": previous_bytes.as_deref().map(preview),
        "snapshotPath": snapshot,
    }))
}

/// 一次多文件修改的输入：`path + edits` 与 `files[]` 二选一。
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct FilePatch {
    path: String,
    edits: Vec<Edit>,
    #[serde(default)]
    expected_hash: Option<String>,
    #[serde(default)]
    confirm: bool,
}

/// 通过预检、尚未落盘的一次文件修改。
struct PreparedPatch {
    target: PathBuf,
    guard: WriteGuard,
    previous: Vec<u8>,
    outcome: EditOutcome,
}

fn read_patches(arguments: &Value) -> Result<Vec<FilePatch>, String> {
    if let Some(value) = arguments.get("files") {
        let patches: Vec<FilePatch> = serde_json::from_value(value.clone())
            .map_err(|error| format!("files 结构不合法：{error}"))?;
        if patches.is_empty() {
            return Err("files 不能为空".to_string());
        }
        for (index, patch) in patches.iter().enumerate() {
            if patch.edits.is_empty() {
                return Err(format!("第 {} 个文件的 edits 不能为空", index + 1));
            }
        }
        return Ok(patches);
    }

    let path = arguments
        .get("path")
        .and_then(Value::as_str)
        .ok_or_else(|| "缺少参数 path（或用 files 做多文件修改）".to_string())?
        .to_string();
    let edits: Vec<Edit> = serde_json::from_value(
        arguments
            .get("edits")
            .cloned()
            .ok_or_else(|| "缺少参数 edits".to_string())?,
    )
    .map_err(|error| format!("edits 结构不合法：{error}"))?;
    if edits.is_empty() {
        return Err("edits 不能为空".to_string());
    }
    Ok(vec![FilePatch {
        path,
        edits,
        expected_hash: arguments
            .get("expectedHash")
            .and_then(Value::as_str)
            .map(str::to_string),
        confirm: arg_bool(arguments, "confirm"),
    }])
}

async fn patch(db: &DatabaseConnection, arguments: &Value) -> Result<Value, String> {
    let unattended = arg_bool(arguments, UNATTENDED_KEY);
    let global_confirm = arg_bool(arguments, "confirm");
    let patches = read_patches(arguments)?;

    // 1) 预检：所有文件的路径 / 守卫 / hash / 替换全部通过后，才允许落盘
    let mut prepared = Vec::with_capacity(patches.len());
    for patch in &patches {
        let target = resolve_write_target(
            db,
            arguments.get("workspaceID").and_then(Value::as_str),
            &patch.path,
            false,
        )
        .await?;
        let guard = guard_for(&target);
        check_guard(&target, patch.confirm || global_confirm, unattended)?;

        let previous = fs::read(&target)
            .map_err(|error| format!("读取 {} 失败：{error}", target.display()))?;
        let original = String::from_utf8(previous.clone())
            .map_err(|_| format!("{} 不是 UTF-8 文本，无法按文本替换", target.display()))?;
        if let Some(expected) = &patch.expected_hash {
            let current = content_hash(&previous);
            if expected != &current {
                return Err(format!(
                    "文件已被改动：{} expectedHash={expected}，当前 hash={current}（{} 行）。请先重新 cogito_workspace_read，再按最新内容改。",
                    target.display(),
                    original.lines().count()
                ));
            }
        }
        let outcome = apply_edits(original, &patch.edits)?;
        if outcome.text.len() > MAX_WRITE_BYTES {
            return Err(format!(
                "{} 替换后 {} 字节，超过单次写入上限 {MAX_WRITE_BYTES} 字节",
                target.display(),
                outcome.text.len()
            ));
        }
        prepared.push(PreparedPatch {
            target,
            guard,
            previous,
            outcome,
        });
    }

    // 1.5) 预演：校验、替换与 diff 全做，但不落盘（模型先确认再提交）
    if arg_bool(arguments, "preview") {
        let mut previews = Vec::with_capacity(prepared.len());
        for patch in &prepared {
            previews.push(json!({
                "path": patch.target.to_string_lossy(),
                "guard": guard_label(patch.guard, unattended),
                "applied": patch.outcome.applied,
                "bytes": patch.outcome.text.len(),
                "hash": content_hash(patch.outcome.text.as_bytes()),
                "matches": patch.outcome.matches,
                "diff": patch.outcome.diff,
            }));
        }
        if arguments.get("files").is_none() {
            let mut single = previews.into_iter().next().expect("single patch");
            single["edits"] = json!(patches[0].edits.len());
            single["previous"] = json!(preview(&prepared[0].previous));
            single["preview"] = json!(true);
            single["snapshotPath"] = Value::Null;
            return Ok(single);
        }
        let edits: usize = prepared.iter().map(|patch| patch.outcome.applied).sum();
        return Ok(json!({
            "preview": true,
            "files": previews,
            "filesChanged": prepared.len(),
            "edits": edits,
        }));
    }

    // 2) 落盘：逐文件原子替换；任一失败就把已写的文件恢复成原内容
    let mut written: Vec<usize> = Vec::new();
    let mut files = Vec::with_capacity(prepared.len());
    for (index, patch) in prepared.iter().enumerate() {
        let snapshot = match write_snapshot(&patch.target, Some(&patch.previous)) {
            Ok(value) => value,
            Err(error) => {
                rollback_written(&prepared, &written);
                return Err(error);
            }
        };
        if let Err(error) = write_atomic(&patch.target, patch.outcome.text.as_bytes()) {
            rollback_written(&prepared, &written);
            return Err(error);
        }
        written.push(index);
        files.push(json!({
            "path": patch.target.to_string_lossy(),
            "guard": guard_label(patch.guard, unattended),
            "applied": patch.outcome.applied,
            "bytes": patch.outcome.text.len(),
            "hash": content_hash(patch.outcome.text.as_bytes()),
            "matches": patch.outcome.matches,
            "diff": patch.outcome.diff,
            "snapshotPath": snapshot,
        }));
    }

    // 3) 单文件保持旧回执形状（前端与已有测试都在用）；多文件返回汇总
    if arguments.get("files").is_none() {
        let mut single = files.into_iter().next().expect("single patch");
        let patch = &prepared[0];
        single["edits"] = json!(patches[0].edits.len());
        single["previous"] = json!(preview(&patch.previous));
        return Ok(single);
    }

    let edits: usize = prepared.iter().map(|patch| patch.outcome.applied).sum();
    Ok(json!({
        "files": files,
        "filesChanged": prepared.len(),
        "edits": edits,
    }))
}

/// 同目录临时文件 + rename：进程被杀也不会留下半个文件。
fn write_atomic(target: &Path, bytes: &[u8]) -> Result<(), String> {
    let parent = target
        .parent()
        .ok_or_else(|| format!("{} 没有父目录", target.display()))?;
    let name = target
        .file_name()
        .and_then(|value| value.to_str())
        .unwrap_or("cogito");
    let temp = parent.join(format!(".{name}.{}.tmp", uuid::Uuid::new_v4()));
    fs::write(&temp, bytes)
        .map_err(|error| format!("写入临时文件 {} 失败：{error}", temp.display()))?;
    if let Err(error) = fs::rename(&temp, target) {
        fs::remove_file(&temp).ok();
        return Err(format!("替换 {} 失败：{error}", target.display()));
    }
    Ok(())
}

fn rollback_written(prepared: &[PreparedPatch], written: &[usize]) {
    for index in written.iter().rev() {
        let patch = &prepared[*index];
        if let Err(error) = fs::write(&patch.target, &patch.previous) {
            tracing::warn!("回滚 {} 失败：{error}", patch.target.display());
        }
    }
}

/// 一处定点替换：文本锚点（oldText）或行号锚点（startLine/endLine）二选一。
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Edit {
    /// 行号模式可省略；给出行范围时仅作一致性校验。
    #[serde(default)]
    old_text: String,
    new_text: String,
    #[serde(default)]
    replace_all: bool,
    /// 1 开始的起始行（含）。
    #[serde(default)]
    start_line: Option<usize>,
    /// 1 开始的结束行（含）；省略 = 只改 startLine 一行。
    #[serde(default)]
    end_line: Option<usize>,
}

/// 匹配精度：从严格到宽松。模型给的 `oldText` 常常只差换行或缩进，
/// 逐级放宽比直接报错更有用（报错会让模型原样重试十几次）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
enum MatchKind {
    Exact,
    Crlf,
    Whitespace,
    Line,
}

impl MatchKind {
    fn label(self) -> &'static str {
        match self {
            Self::Exact => "精确",
            Self::Crlf => "换行归一",
            Self::Whitespace => "空白归一",
            Self::Line => "行范围",
        }
    }
}

/// 一处替换在**当轮文本**里的落点。
#[derive(Debug, Clone, Copy)]
struct Span {
    start: usize,
    end: usize,
    kind: MatchKind,
}

/// 回执里的命中明细：模型据此知道「改到了第几行、按哪一级匹配到的」。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct MatchInfo {
    index: usize,
    #[serde(rename = "match")]
    kind: MatchKind,
    line: usize,
    removed_lines: usize,
    added_lines: usize,
}

#[derive(Debug)]
struct EditOutcome {
    text: String,
    applied: usize,
    matches: Vec<MatchInfo>,
    diff: String,
}

/// 按顺序应用替换；任何一处没命中都整体失败（不做半截写入）。
fn apply_edits(mut text: String, edits: &[Edit]) -> Result<EditOutcome, String> {
    let mut applied = 0;
    let mut matches = Vec::new();
    let mut diff = String::new();
    let mut omitted = 0;

    for (offset, edit) in edits.iter().enumerate() {
        let index = offset + 1;
        let range = edit
            .start_line
            .map(|start| (start, edit.end_line.unwrap_or(start)));
        let spans = match range {
            Some((start, end)) => vec![line_span(&text, start, end, index)?],
            None => {
                if edit.old_text.is_empty() {
                    return Err(format!(
                        "第 {index} 处替换的 oldText 不能为空（或改用 startLine/endLine）"
                    ));
                }
                locate(&text, &edit.old_text, edit.replace_all, index)?
            }
        };
        if let Some((start, end)) = range
            && !edit.old_text.is_empty()
            && !loose_equal(&text[spans[0].start..spans[0].end], &edit.old_text)
        {
            return Err(format!(
                "第 {index} 处行范围 {start}-{end} 的内容与 oldText 不一致（文件可能已变）。请重新 cogito_workspace_read 后再改。"
            ));
        }
        let line = line_of(&text, spans[0].start);
        let newline = file_newline(&text);
        let replacement = match spans[0].kind {
            MatchKind::Exact => edit.new_text.clone(),
            _ => with_newline(&edit.new_text, newline),
        };
        let removed = text[spans[0].start..spans[0].end].to_string();
        let removed_lines = removed.lines().count();
        let added_lines = replacement.lines().count();

        // 从后往前替换，保证前面 span 的偏移仍然有效
        for span in spans.iter().rev() {
            let value = match span.kind {
                MatchKind::Exact => edit.new_text.clone(),
                _ => with_newline(&edit.new_text, newline),
            };
            text.replace_range(span.start..span.end, &value);
        }

        matches.push(MatchInfo {
            index,
            kind: spans[0].kind,
            line,
            removed_lines,
            added_lines,
        });
        if diff.len() < DIFF_MAX_CHARS {
            diff.push_str(&region_diff(line, &removed, &replacement, spans[0].kind));
            diff.push('\n');
        } else {
            omitted += 1;
        }
        applied += 1;
    }

    if omitted > 0 {
        diff.push_str(&format!("…（另有 {omitted} 处替换的 diff 已省略）"));
    }
    Ok(EditOutcome {
        text,
        applied,
        matches,
        diff,
    })
}

/// 行号锚点：把 `startLine..=endLine` 映射成字节区间。
fn line_span(text: &str, start: usize, end: usize, index: usize) -> Result<Span, String> {
    if start == 0 {
        return Err(format!("第 {index} 处 startLine 从 1 开始"));
    }
    if end < start {
        return Err(format!(
            "第 {index} 处 endLine({end}) 不能小于 startLine({start})"
        ));
    }
    let mut spans = line_spans(text);
    // 文件以换行结尾时 line_spans 会多一个空 span：它不对应真实的一行
    if text.ends_with('\n') && spans.last().is_some_and(|(from, to)| from == to) {
        spans.pop();
    }
    if end > spans.len() {
        return Err(format!(
            "第 {index} 处行范围 {start}-{end} 超出文件（共 {} 行）",
            spans.len()
        ));
    }
    Ok(Span {
        start: spans[start - 1].0,
        end: spans[end - 1].1,
        kind: MatchKind::Line,
    })
}

/// 行范围与 `oldText` 的一致性：忽略换行风格与每行首尾空白。
fn loose_equal(actual: &str, expected: &str) -> bool {
    let normalize = |value: &str| -> String {
        value
            .replace("\r\n", "\n")
            .lines()
            .map(str::trim)
            .collect::<Vec<_>>()
            .join("\n")
    };
    normalize(actual) == normalize(expected)
}

/// 定位 `oldText`：精确 → 换行归一 → 空白归一。
fn locate(text: &str, old: &str, replace_all: bool, index: usize) -> Result<Vec<Span>, String> {
    let exact: Vec<Span> = text
        .match_indices(old)
        .map(|(start, matched)| Span {
            start,
            end: start + matched.len(),
            kind: MatchKind::Exact,
        })
        .collect();
    if !exact.is_empty() {
        return ensure_unique(text, exact, replace_all, index);
    }

    // 只差换行符：两边都折成 LF 再比，命中偏移再映射回原文
    let (lf_text, map) = to_lf(text);
    let lf_old = old.replace("\r\n", "\n");
    if lf_text != text || lf_old != old {
        let crlf: Vec<Span> = lf_text
            .match_indices(&lf_old)
            .map(|(start, matched)| {
                let mut end = map[start + matched.len()];
                // 命中末尾落在 `\r\n` 的 `\n` 上时，前面的 `\r` 不属于被替换的文本
                if end > 0
                    && text.as_bytes().get(end) == Some(&b'\n')
                    && text.as_bytes().get(end - 1) == Some(&b'\r')
                {
                    end -= 1;
                }
                Span {
                    start: map[start],
                    end,
                    kind: MatchKind::Crlf,
                }
            })
            .collect();
        if !crlf.is_empty() {
            return ensure_unique(text, crlf, replace_all, index);
        }
    }

    let whitespace = whitespace_spans(text, old);
    if !whitespace.is_empty() {
        return ensure_unique(text, whitespace, replace_all, index);
    }

    Err(format!(
        "第 {index} 处替换没找到 oldText（已尝试精确 / 换行 / 空白三级匹配）。{}",
        describe_miss(text, old)
    ))
}

fn ensure_unique(
    text: &str,
    spans: Vec<Span>,
    replace_all: bool,
    index: usize,
) -> Result<Vec<Span>, String> {
    if spans.len() > 1 && !replace_all {
        let lines: Vec<String> = spans
            .iter()
            .take(5)
            .map(|span| line_of(text, span.start).to_string())
            .collect();
        return Err(format!(
            "第 {index} 处 oldText 在文件里出现 {} 次（行 {}）；请补足上下文或设置 replaceAll=true",
            spans.len(),
            lines.join(", ")
        ));
    }
    Ok(spans)
}

/// 把 CRLF 折成 LF，并给出一张「LF 字节位置 → 原文字节位置」的映射表。
fn to_lf(text: &str) -> (String, Vec<usize>) {
    let bytes = text.as_bytes();
    let mut out = String::with_capacity(text.len());
    let mut map = Vec::with_capacity(text.len() + 1);
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'\r' && bytes.get(index + 1) == Some(&b'\n') {
            index += 1;
            continue;
        }
        let ch = text[index..].chars().next().expect("char boundary");
        out.push(ch);
        for offset in 0..ch.len_utf8() {
            map.push(index + offset);
        }
        index += ch.len_utf8();
    }
    map.push(text.len());
    (out, map)
}

/// 每一行的 `(起始, 结束)` 字节偏移，结束位置**不含**换行符。
fn line_spans(text: &str) -> Vec<(usize, usize)> {
    let mut spans = Vec::new();
    let mut start = 0;
    for (index, ch) in text.char_indices() {
        if ch != '\n' {
            continue;
        }
        let mut end = index;
        if end > start && text.as_bytes()[end - 1] == b'\r' {
            end -= 1;
        }
        spans.push((start, end));
        start = index + 1;
    }
    spans.push((start, text.len()));
    spans
}

/// 按「整行窗口」做空白不敏感匹配：先只忽略行尾空白，再忽略行首缩进。
fn whitespace_spans(text: &str, old: &str) -> Vec<Span> {
    let old_body = old.trim_end_matches(['\r', '\n']);
    if old_body.trim().is_empty() {
        return Vec::new();
    }
    let old_lines: Vec<&str> = old_body
        .split('\n')
        .map(|line| line.trim_end_matches('\r'))
        .collect();
    let spans = line_spans(text);
    if old_lines.len() > spans.len() {
        return Vec::new();
    }

    let collect = |trim_leading: bool| -> Vec<Span> {
        let mut hits = Vec::new();
        for start in 0..=(spans.len() - old_lines.len()) {
            let matched = old_lines.iter().enumerate().all(|(offset, expected)| {
                let (from, to) = spans[start + offset];
                let actual = &text[from..to];
                if trim_leading {
                    actual.trim() == expected.trim()
                } else {
                    actual.trim_end() == expected.trim_end()
                }
            });
            if matched {
                hits.push(Span {
                    start: spans[start].0,
                    end: spans[start + old_lines.len() - 1].1,
                    kind: MatchKind::Whitespace,
                });
            }
        }
        hits
    };

    let trailing = collect(false);
    if !trailing.is_empty() {
        return trailing;
    }
    collect(true)
}

fn line_of(text: &str, offset: usize) -> usize {
    text.as_bytes()[..offset.min(text.len())]
        .iter()
        .filter(|byte| **byte == b'\n')
        .count()
        + 1
}

fn file_newline(text: &str) -> &'static str {
    if text.contains("\r\n") { "\r\n" } else { "\n" }
}

fn with_newline(value: &str, newline: &str) -> String {
    let lf = value.replace("\r\n", "\n");
    if newline == "\n" {
        lf
    } else {
        lf.replace('\n', newline)
    }
}

/// 单个替换区域的 `-`/`+` 片段：给模型自查「我到底改成了什么」。
fn region_diff(line: usize, removed: &str, added: &str, kind: MatchKind) -> String {
    let mut out = format!("@@ 第 {line} 行（{}）", kind.label());
    let removed_lines = removed.lines().count();
    let added_lines = added.lines().count();
    for (index, value) in removed.lines().enumerate() {
        if index < DIFF_MAX_REGION_LINES {
            out.push_str("\n-");
            out.push_str(value);
        }
    }
    if removed_lines > DIFF_MAX_REGION_LINES {
        out.push_str(&format!(
            "\n-…（另有 {} 行）",
            removed_lines - DIFF_MAX_REGION_LINES
        ));
    }
    for (index, value) in added.lines().enumerate() {
        if index < DIFF_MAX_REGION_LINES {
            out.push_str("\n+");
            out.push_str(value);
        }
    }
    if added_lines > DIFF_MAX_REGION_LINES {
        out.push_str(&format!(
            "\n+…（另有 {} 行）",
            added_lines - DIFF_MAX_REGION_LINES
        ));
    }
    out
}

/// 文件内容指纹（FNV-1a 64）：只用于「读后写」的过期检测，不是安全哈希。
fn content_hash(bytes: &[u8]) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in bytes {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!("{hash:016x}")
}

/// oldText 没命中时给一条**能照着改**的说明。
///
/// 只回「没找到」是最没用的反馈：模型会原样重试十几次，用户看到的就是「工具调用频繁失败」。
/// 这里区分三种真实原因（换行符不一致 / 空白不一致 / 内容真的变了），并把文件里
/// 实际的那几行原样带回去 —— 有了它，下一次调用能直接改对。
fn describe_miss(text: &str, old_text: &str) -> String {
    let lf_text = text.replace("\r\n", "\n");
    let lf_old = old_text.replace("\r\n", "\n");

    // 1. 只差换行符：Windows 仓库里文件是 CRLF，而模型给的字符串是 LF
    if (lf_text != text || lf_old != old_text) && lf_text.contains(&lf_old) {
        return "原因：只差换行符（文件是 CRLF，oldText 是 LF）。把 oldText 里的换行改成 \\r\\n，或改用不含换行的唯一锚点后重试。".to_string();
    }

    // 2. 只差空白：缩进 / 行尾空格 / 换行位置不同，压成空白分隔再比一次
    let squash = |value: &str| value.split_whitespace().collect::<Vec<_>>().join(" ");
    if squash(&lf_text).contains(&squash(&lf_old)) {
        return "原因：只差空白（缩进 / 空格 / 换行位置）。改用相邻的唯一单行锚点，或把 oldText 收成不跨行的片段后重试。".to_string();
    }

    // 3. 内容真的变了：用首行定位，把文件里那一段原文带回去
    if let Some(anchor) = lf_old
        .lines()
        .find(|line| !line.trim().is_empty())
        .map(|line| line.trim().to_string())
    {
        if let Some(position) = lf_text.lines().position(|line| line.trim() == anchor) {
            let snippet: Vec<&str> = lf_text.lines().skip(position).take(3).collect();
            return format!(
                "原因：这一处的首行在第 {} 行还在，但上下文已经和 oldText 不一样（文件被改过）。文件里现在是：{}。请按这段原文重写 oldText。",
                position + 1,
                snippet.join(" ⏎ ")
            );
        }
        return format!(
            "原因：连首行「{anchor}」都不在文件里。可能是路径指错了，或文件已被改动，请重新读取后再试。"
        );
    }

    "oldText 里没有可定位的内容（全是空白）。".to_string()
}

/// 写路径守卫：`.git` 永久拒；受保护文件要 `confirm`。
pub fn guard_for(path: &Path) -> WriteGuard {
    for component in path.components() {
        if let Component::Normal(name) = component
            && LOCKED_SEGMENTS
                .iter()
                .any(|segment| name.eq_ignore_ascii_case(segment))
        {
            return WriteGuard::Locked;
        }
    }

    let name = path
        .file_name()
        .and_then(|value| value.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    if CONFIRM_PREFIXES
        .iter()
        .any(|prefix| name == *prefix || name.starts_with(&format!("{prefix}.")))
    {
        return WriteGuard::Confirm;
    }
    if let Some(extension) = path.extension().and_then(|value| value.to_str())
        && CONFIRM_EXTENSIONS
            .iter()
            .any(|candidate| extension.eq_ignore_ascii_case(candidate))
    {
        return WriteGuard::Confirm;
    }
    WriteGuard::Allow
}

fn check_guard(target: &Path, confirm: bool, unattended: bool) -> Result<(), String> {
    match guard_for(target) {
        WriteGuard::Allow => Ok(()),
        WriteGuard::Locked => Err(format!(
            "{} 位于版本库元数据目录（.git）内：Agent 永久不可写。要改 git 行为请让用户在终端里操作",
            target.display()
        )),
        // `unattended` = 目标推进（无人值守）由桥注入的事实：受保护文件自动放行，
        // `.git` 不在这条豁免里。实际放行会写回执（`guard` 字段）并进审计行。
        WriteGuard::Confirm if confirm || unattended => Ok(()),
        WriteGuard::Confirm => Err(format!(
            "{} 是受保护文件（.env / 密钥类）。请先向用户说明将要改动哪些键，得到同意后带 confirm=true 重试",
            target.display()
        )),
    }
}

/// 回执里的守卫标记：让「为什么这次能写」有据可查（目标模式的放行不能是隐形的）
fn guard_label(guard: WriteGuard, unattended: bool) -> &'static str {
    match guard {
        WriteGuard::Allow => "open",
        WriteGuard::Locked => "locked",
        WriteGuard::Confirm if unattended => "unattended",
        WriteGuard::Confirm => "confirmed",
    }
}

/// 解析写入目标。
///
/// 两条顺序要求，都是踩过坑的：
/// 1. **先校验已存在的那一段，再建目录**。反过来（先 `create_dir_all` 再查根）等于让
///    越界路径在工作区外留下一堆目录，虽然写入被拒，越权副作用已经发生；
/// 2. **相对路径锂到工作区根**，不按进程 cwd。dev 下 cwd 可能正好是另一个工作区，
///    用 cwd 解析既可能写错仓库、又能通过根校验。
///
/// 目标存在时按真实路径复核：工作区里放一个指向外部的 symlink 不能把写入带出去。
async fn resolve_write_target(
    db: &DatabaseConnection,
    workspace_id: Option<&str>,
    raw: &str,
    create_parents: bool,
) -> Result<PathBuf, String> {
    let roots = find_roots(db, workspace_id).await?;
    if roots.is_empty() {
        return Err("没有可用的工作区目录（未登记或目录不存在）".to_string());
    }

    let candidate = anchor_to_root(raw, &roots)?;
    let parent = candidate
        .parent()
        .ok_or_else(|| format!("{raw} 没有父目录"))?;
    let name = candidate
        .file_name()
        .ok_or_else(|| format!("{raw} 缺少文件名"))?;

    let (parent_real, missing) = split_missing(parent)?;
    // 根校验只针对**已存在的部分**：不存在的那几段稍后才创建
    if !roots.iter().any(|root| parent_real.starts_with(root)) {
        return Err(format!(
            "{}（Agent 只能改工作区里的文件）",
            outside_roots(&parent_real, &roots)
        ));
    }

    let mut dir = parent_real;
    for segment in missing {
        dir.push(segment);
    }
    if !dir.exists() {
        if !create_parents {
            return Err(format!(
                "目录 {} 不存在；需要新建请设置 createParents=true",
                parent.display()
            ));
        }
        fs::create_dir_all(&dir)
            .map_err(|error| format!("创建目录 {} 失败：{error}", dir.display()))?;
    }

    let mut target = dir.join(name);
    if target.exists() {
        target = canonical(&target)
            .map_err(|error| format!("无法访问 {}：{error}", target.display()))?;
        if !roots.iter().any(|root| target.starts_with(root)) {
            return Err(format!(
                "{} 解析后越界（符号链接越界）",
                outside_roots(&target, &roots)
            ));
        }
    }
    if target.is_dir() {
        return Err(format!("{} 是目录，不是文件", target.display()));
    }
    Ok(target)
}

/// 相对路径锂到工作区根。
///
/// `find_roots` 已按 `workspaceID` 过滤，所以只剩一个根时直接用它；多根说明无法
/// 判定该落到哪个仓库，要求调用方传绝对路径（猜错比报错更糟）。
fn anchor_to_root(raw: &str, roots: &[PathBuf]) -> Result<PathBuf, String> {
    let path = PathBuf::from(raw);
    if path.is_absolute() {
        return Ok(path);
    }
    match roots {
        [only] => Ok(only.join(path)),
        _ => Err(format!(
            "相对路径 {raw} 匹配到多个工作区目录，无法确定落在哪一个；请改用绝对路径"
        )),
    }
}

/// 把（可能不存在的）目录拆成「已存在的真实路径 + 待创建的分量」。
///
/// 直接 `canonicalize(整条)` 在末端目录不存在时会失败，而先建目录再校验会留下
/// 越界建目录的副作用 —— 所以从最深的已存在祖先开始拆。
fn split_missing(path: &Path) -> Result<(PathBuf, Vec<OsString>), String> {
    let mut missing: Vec<OsString> = Vec::new();
    let mut cursor = path;
    loop {
        if let Ok(real) = canonical(cursor) {
            missing.reverse();
            return Ok((real, missing));
        }
        let Some(parent) = cursor.parent() else {
            return Err(format!("无法访问目录 {}：父级路径不存在", path.display()));
        };
        let Some(name) = cursor.file_name() else {
            return Err(format!("无法解析目录 {}", path.display()));
        };
        missing.push(name.to_os_string());
        cursor = parent;
    }
}

/// 写前快照：旧内容落到系统临时目录，返回路径（新文件没有快照）。
fn write_snapshot(target: &Path, previous: Option<&[u8]>) -> Result<Option<String>, String> {
    let Some(bytes) = previous else {
        return Ok(None);
    };
    let dir = std::env::temp_dir().join(SNAPSHOT_DIR);
    fs::create_dir_all(&dir).map_err(|error| format!("创建快照目录失败：{error}"))?;
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis())
        .unwrap_or(0);
    let stem = target
        .file_name()
        .and_then(|value| value.to_str())
        .unwrap_or("file")
        .replace(['/', '\\', ':'], "_");
    let path = dir.join(format!("{stem}.{stamp}.bak"));
    fs::write(&path, bytes).map_err(|error| format!("写快照失败：{error}"))?;
    Ok(Some(path.to_string_lossy().into_owned()))
}

fn preview(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes)
        .chars()
        .take(PREVIEW_CHARS)
        .collect()
}

fn arg_bool(arguments: &Value, key: &str) -> bool {
    arguments.get(key).and_then(Value::as_bool).unwrap_or(false)
}

/// 字符串数组参数：去空白、丢空串，非数组当成空。
fn string_list(arguments: &Value, key: &str) -> Vec<String> {
    arguments
        .get(key)
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default()
}

pub(crate) async fn find_roots(
    db: &DatabaseConnection,
    workspace_id: Option<&str>,
) -> Result<Vec<PathBuf>, String> {
    let params = schema::ReadP::One(schema::Read {
        id: None,
        workspaceID: workspace_id.map(str::to_string),
    });
    let rows = Service::toRead(db, params)
        .await
        .map_err(|error| error.to_string())?;
    Ok(rows
        .iter()
        .filter_map(|row| canonical(Path::new(&row.path)).ok())
        .collect())
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use sea_orm::{ConnectionTrait, Database, DatabaseBackend, Statement};

    use super::*;

    #[test]
    fn paginate_lines_returns_requested_window_and_next_offset() {
        let text = (1..=10)
            .map(|index| format!("line {index}"))
            .collect::<Vec<_>>()
            .join("\n");

        let page = paginate_lines(&text, Some(4), Some(3));
        assert_eq!(page.content, "line 4\nline 5\nline 6");
        assert_eq!(page.start_line, 4);
        assert_eq!(page.end_line, 6);
        assert_eq!(page.total_lines, 10);
        assert_eq!(page.next_offset, Some(7));

        // 默认窗口从第 1 行开始；不满一页时没有下一页
        let head = paginate_lines(&text, None, None);
        assert_eq!(head.start_line, 1);
        assert_eq!(head.end_line, 10);
        assert_eq!(head.next_offset, None);

        // 越界 offset 返回空窗口，不 panic、不出现负值
        let beyond = paginate_lines(&text, Some(99), Some(3));
        assert!(beyond.content.is_empty());
        assert_eq!(beyond.end_line, 98);
        assert_eq!(beyond.next_offset, None);
    }

    #[test]
    fn find_hits_skips_noise_dirs_and_is_case_insensitive() {
        let base = std::env::temp_dir().join(format!("cogito-search-{}", uuid::Uuid::new_v4()));
        let src = base.join("src");
        let noise = base.join("node_modules").join("pkg");
        fs::create_dir_all(&src).expect("mkdir src");
        fs::create_dir_all(&noise).expect("mkdir noise");
        fs::write(src.join("a.ts"), "const NEEDLE = 1;\nconst other = 2;\n").expect("write a");
        fs::write(src.join("b.md"), "no match here\n").expect("write b");
        fs::write(noise.join("x.ts"), "NEEDLE\n").expect("write noise");

        let (hits, stats) = find_hits(
            &base,
            &SearchPattern::build("needle", false, false).expect("pattern"),
            DEFAULT_SEARCH_HITS,
            false,
            0,
            &[],
        )
        .expect("search");
        assert_eq!(hits.len(), 1);
        assert!(hits[0].path.ends_with("a.ts"));
        assert_eq!(hits[0].line, 1);
        assert!(hits[0].text.contains("NEEDLE"));
        assert_eq!(stats.files_scanned, 2);

        // 大小写敏感时一条都不命中：证明匹配确实按开关走了
        let (strict, _) = find_hits(
            &base,
            &SearchPattern::build("needle", true, false).expect("pattern"),
            DEFAULT_SEARCH_HITS,
            false,
            0,
            &[],
        )
        .expect("search");
        assert!(strict.is_empty());

        fs::remove_dir_all(&base).ok();
    }

    #[test]
    fn find_hits_stops_at_the_hit_cap() {
        let base =
            std::env::temp_dir().join(format!("cogito-search-cap-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&base).expect("mkdir");
        fs::write(base.join("many.txt"), "hit\nhit\nhit\n").expect("write");

        let (hits, _) = find_hits(
            &base,
            &SearchPattern::build("hit", true, false).expect("pattern"),
            2,
            false,
            0,
            &[],
        )
        .expect("search");
        assert_eq!(hits.len(), 2);

        fs::remove_dir_all(&base).ok();
    }

    struct Fixture {
        db: Arc<DatabaseConnection>,
        base: PathBuf,
        root: PathBuf,
        outside: PathBuf,
    }

    /// 建库 + 一个工作区/目录行 + 白名单内外的两个文件。
    async fn fixture() -> Fixture {
        let connection = Arc::new(
            Database::connect("sqlite::memory:")
                .await
                .expect("in-memory sqlite"),
        );
        cogito_database::migration::run(&connection)
            .await
            .expect("migration");

        let base = std::env::temp_dir().join(format!("cogito-ws-{}", uuid::Uuid::new_v4()));
        let root = base.join("root");
        let outside = base.join("outside");
        fs::create_dir_all(&root).expect("root dir");
        fs::create_dir_all(&outside).expect("outside dir");
        fs::write(root.join("a.md"), "# 工作区内的文件").expect("write inside");
        fs::write(outside.join("b.md"), "白名单之外").expect("write outside");

        for statement in [
            "INSERT INTO agent_workspace (id,title,icon,color,pinned,createdAt,updatedAt) \
             VALUES ('w1','工作区','folder','#166534',0,1,1)"
                .to_string(),
            format!(
                "INSERT INTO agent_workspace_folder \
                 (id,\"workspaceID\",path,sort,\"createdAt\",\"updatedAt\") \
                 VALUES ('f1','w1','{}',0,1,1)",
                root.to_string_lossy().replace('\'', "''")
            ),
        ] {
            connection
                .execute(Statement::from_string(DatabaseBackend::Sqlite, statement))
                .await
                .expect("insert fixture");
        }

        Fixture {
            db: connection,
            base,
            root,
            outside,
        }
    }

    #[tokio::test]
    async fn reads_file_inside_workspace() {
        let fixture = fixture().await;
        let value = read(
            &fixture.db,
            &json!({ "path": fixture.root.join("a.md").to_string_lossy() }),
        )
        .await
        .expect("白名单内应可读");
        assert_eq!(value["content"], json!("# 工作区内的文件"));
        assert_eq!(value["truncated"], json!(false));

        fs::remove_dir_all(&fixture.base).ok();
    }

    #[tokio::test]
    async fn rejects_path_outside_workspace() {
        let fixture = fixture().await;
        let error = read(
            &fixture.db,
            &json!({ "path": fixture.outside.join("b.md").to_string_lossy() }),
        )
        .await
        .expect_err("白名单外必须拒绝");
        assert!(error.contains("不在已登记的工作区目录内"), "{error}");

        fs::remove_dir_all(&fixture.base).ok();
    }

    #[tokio::test]
    async fn truncates_oversized_read() {
        let fixture = fixture().await;
        let value = read(
            &fixture.db,
            &json!({ "path": fixture.root.join("a.md").to_string_lossy(), "maxBytes": 4 }),
        )
        .await
        .expect("应可读并截断");
        assert_eq!(value["truncated"], json!(true));
        assert_eq!(
            value["bytes"],
            json!(fs::metadata(fixture.root.join("a.md")).unwrap().len())
        );

        fs::remove_dir_all(&fixture.base).ok();
    }

    #[tokio::test]
    async fn writes_new_file_and_overwrites_with_snapshot() {
        let fixture = fixture().await;
        let target = fixture.root.join("nested/notes.md");
        let created = write(
            &fixture.db,
            &json!({
                "path": target.to_string_lossy(),
                "content": "第一版",
                "createParents": true
            }),
        )
        .await
        .expect("新文件应可写");
        assert_eq!(created["created"], json!(true));
        assert_eq!(created["snapshotPath"], Value::Null);
        assert_eq!(fs::read_to_string(&target).unwrap(), "第一版");

        let overwritten = write(
            &fixture.db,
            &json!({ "path": target.to_string_lossy(), "content": "第二版" }),
        )
        .await
        .expect("覆盖写应成功");
        assert_eq!(overwritten["created"], json!(false));
        assert_eq!(overwritten["previous"], json!("第一版"));
        let snapshot = overwritten["snapshotPath"]
            .as_str()
            .expect("覆盖写必须留快照");
        assert_eq!(fs::read_to_string(snapshot).unwrap(), "第一版");
        assert_eq!(fs::read_to_string(&target).unwrap(), "第二版");

        fs::remove_dir_all(&fixture.base).ok();
        fs::remove_file(snapshot).ok();
    }

    #[tokio::test]
    async fn write_outside_workspace_is_rejected() {
        let fixture = fixture().await;
        let error = write(
            &fixture.db,
            &json!({
                "path": fixture.outside.join("b.md").to_string_lossy(),
                "content": "越界"
            }),
        )
        .await
        .expect_err("白名单外必须拒绝");
        assert!(error.contains("不在已登记的工作区目录内"), "{error}");
        assert_eq!(
            fs::read_to_string(fixture.outside.join("b.md")).unwrap(),
            "白名单之外"
        );

        fs::remove_dir_all(&fixture.base).ok();
    }

    #[tokio::test]
    async fn git_metadata_is_permanently_locked() {
        let fixture = fixture().await;
        fs::create_dir_all(fixture.root.join(".git/hooks")).expect("git dir");
        let error = write(
            &fixture.db,
            &json!({
                "path": fixture.root.join(".git/hooks/pre-commit").to_string_lossy(),
                "content": "#!/bin/sh\necho pwned",
                "confirm": true
            }),
        )
        .await
        .expect_err(".git 必须永久拒绝");
        assert!(error.contains(".git"), "{error}");
        assert!(!fixture.root.join(".git/hooks/pre-commit").exists());

        fs::remove_dir_all(&fixture.base).ok();
    }

    #[tokio::test]
    async fn protected_file_needs_confirmation() {
        let fixture = fixture().await;
        let target = fixture.root.join(".env");
        let error = write(
            &fixture.db,
            &json!({ "path": target.to_string_lossy(), "content": "SECRET=1" }),
        )
        .await
        .expect_err("受保护文件必须先确认");
        assert!(error.contains("受保护文件"), "{error}");
        assert!(!target.exists());

        write(
            &fixture.db,
            &json!({
                "path": target.to_string_lossy(),
                "content": "SECRET=1",
                "confirm": true
            }),
        )
        .await
        .expect("用户确认后应可写");
        assert_eq!(fs::read_to_string(&target).unwrap(), "SECRET=1");

        fs::remove_dir_all(&fixture.base).ok();
    }

    #[tokio::test]
    async fn patch_applies_edits_and_keeps_snapshot() {
        let fixture = fixture().await;
        let target = fixture.root.join("a.md");
        let value = patch(
            &fixture.db,
            &json!({
                "path": target.to_string_lossy(),
                "edits": [{ "oldText": "工作区内的文件", "newText": "改过的文件" }]
            }),
        )
        .await
        .expect("定点替换应成功");
        assert_eq!(value["applied"], json!(1));
        assert_eq!(fs::read_to_string(&target).unwrap(), "# 改过的文件");
        let snapshot = value["snapshotPath"].as_str().expect("必须留快照");
        assert_eq!(fs::read_to_string(snapshot).unwrap(), "# 工作区内的文件");

        fs::remove_dir_all(&fixture.base).ok();
        fs::remove_file(snapshot).ok();
    }

    #[tokio::test]
    async fn patch_without_match_changes_nothing() {
        let fixture = fixture().await;
        let target = fixture.root.join("a.md");
        let error = patch(
            &fixture.db,
            &json!({
                "path": target.to_string_lossy(),
                "edits": [{ "oldText": "不存在的文本", "newText": "x" }]
            }),
        )
        .await
        .expect_err("没命中必须报错");
        assert!(error.contains("没找到 oldText"), "{error}");
        assert_eq!(fs::read_to_string(&target).unwrap(), "# 工作区内的文件");

        fs::remove_dir_all(&fixture.base).ok();
    }

    #[tokio::test]
    async fn patch_tolerates_lf_old_text_in_crlf_file() {
        let fixture = fixture().await;
        let target = fixture.root.join("crlf.md");
        fs::write(&target, "第一行\r\n第二行\r\n第三行\r\n").expect("write crlf");
        let value = patch(
            &fixture.db,
            &json!({
                "path": target.to_string_lossy(),
                "edits": [{ "oldText": "第一行\n第二行", "newText": "第一行\n改过的第二行" }]
            }),
        )
        .await
        .expect("CRLF 文件应容忍 LF 形式的 oldText");
        assert_eq!(value["matches"][0]["match"], json!("crlf"));
        assert_eq!(value["matches"][0]["line"], json!(1));
        assert_eq!(
            fs::read_to_string(&target).unwrap(),
            "第一行\r\n改过的第二行\r\n第三行\r\n"
        );

        fs::remove_dir_all(&fixture.base).ok();
    }

    #[tokio::test]
    async fn patch_tolerates_trailing_whitespace() {
        let fixture = fixture().await;
        let target = fixture.root.join("spaces.md");
        fs::write(&target, "alpha   \nbeta\n").expect("write");
        let value = patch(
            &fixture.db,
            &json!({
                "path": target.to_string_lossy(),
                "edits": [{ "oldText": "alpha\nbeta", "newText": "alpha\nbeta2" }]
            }),
        )
        .await
        .expect("行尾空白不同应按空白级匹配");
        assert_eq!(value["matches"][0]["match"], json!("whitespace"));
        assert_eq!(fs::read_to_string(&target).unwrap(), "alpha\nbeta2\n");

        fs::remove_dir_all(&fixture.base).ok();
    }

    #[tokio::test]
    async fn patch_lists_ambiguous_match_lines() {
        let fixture = fixture().await;
        let target = fixture.root.join("dup.md");
        fs::write(&target, "same\nsame\n").expect("write");
        let error = patch(
            &fixture.db,
            &json!({
                "path": target.to_string_lossy(),
                "edits": [{ "oldText": "same", "newText": "changed" }]
            }),
        )
        .await
        .expect_err("多处命中必须拒绝");
        assert!(error.contains("出现 2 次"), "{error}");
        assert!(error.contains("行 1, 2"), "{error}");
        assert_eq!(fs::read_to_string(&target).unwrap(), "same\nsame\n");

        fs::remove_dir_all(&fixture.base).ok();
    }

    #[tokio::test]
    async fn stale_expected_hash_is_rejected() {
        let fixture = fixture().await;
        let target = fixture.root.join("a.md");
        let read_value = read(&fixture.db, &json!({ "path": target.to_string_lossy() }))
            .await
            .expect("应可读");
        let hash = read_value["hash"]
            .as_str()
            .expect("read 必须返回 hash")
            .to_string();

        fs::write(&target, "# 被外部改过").expect("外部修改");
        let error = patch(
            &fixture.db,
            &json!({
                "path": target.to_string_lossy(),
                "expectedHash": hash,
                "edits": [{ "oldText": "工作区内的文件", "newText": "x" }]
            }),
        )
        .await
        .expect_err("读到之后被外部改过必须拒绝");
        assert!(error.contains("文件已被改动"), "{error}");
        assert_eq!(fs::read_to_string(&target).unwrap(), "# 被外部改过");

        fs::remove_dir_all(&fixture.base).ok();
    }

    #[tokio::test]
    async fn patch_with_current_hash_succeeds_and_returns_details() {
        let fixture = fixture().await;
        let target = fixture.root.join("a.md");
        let read_value = read(&fixture.db, &json!({ "path": target.to_string_lossy() }))
            .await
            .expect("应可读");
        let hash = read_value["hash"].as_str().unwrap().to_string();

        let value = patch(
            &fixture.db,
            &json!({
                "path": target.to_string_lossy(),
                "expectedHash": hash,
                "edits": [{ "oldText": "工作区内的文件", "newText": "改过的文件" }]
            }),
        )
        .await
        .expect("hash 未变应可改");
        assert_eq!(value["matches"][0]["match"], json!("exact"));
        assert_eq!(value["matches"][0]["removedLines"], json!(1));
        assert_eq!(value["matches"][0]["addedLines"], json!(1));
        let diff = value["diff"].as_str().expect("必须有 diff");
        assert!(diff.contains("-工作区内的文件"), "{diff}");
        assert!(diff.contains("+改过的文件"), "{diff}");
        assert_eq!(value["hash"].as_str().unwrap().len(), 16);

        fs::remove_dir_all(&fixture.base).ok();
    }

    #[tokio::test]
    async fn glob_lists_matching_files_and_skips_noise() {
        let fixture = fixture().await;
        fs::create_dir_all(fixture.root.join("src/nested")).expect("mkdir src");
        fs::create_dir_all(fixture.root.join("node_modules/pkg")).expect("mkdir noise");
        fs::write(fixture.root.join("src/a.ts"), "export const a = 1\n").expect("write a");
        fs::write(fixture.root.join("src/nested/b.ts"), "export const b = 2\n").expect("write b");
        fs::write(fixture.root.join("src/c.md"), "# c\n").expect("write c");
        fs::write(fixture.root.join("node_modules/pkg/x.ts"), "noise\n").expect("write noise");

        let value = glob(
            &fixture.db,
            &json!({ "pattern": "**/*.ts", "cwd": fixture.root.to_string_lossy() }),
        )
        .await
        .expect("glob 应成功");
        let paths: Vec<&str> = value["matches"]
            .as_array()
            .expect("matches")
            .iter()
            .filter_map(|item| item["path"].as_str())
            .collect();
        assert_eq!(value["count"], json!(2), "{paths:?}");
        assert!(paths.iter().any(|path| path.ends_with("a.ts")), "{paths:?}");
        assert!(paths.iter().any(|path| path.ends_with("b.ts")), "{paths:?}");
        assert!(
            !paths.iter().any(|path| path.contains("node_modules")),
            "{paths:?}"
        );

        let excluded = glob(
            &fixture.db,
            &json!({
                "pattern": "**/*.ts",
                "cwd": fixture.root.to_string_lossy(),
                "exclude": ["**/nested/**"]
            }),
        )
        .await
        .expect("glob 应成功");
        assert_eq!(excluded["count"], json!(1), "{excluded}");

        fs::remove_dir_all(&fixture.base).ok();
    }

    #[tokio::test]
    async fn search_supports_regex_and_files_mode() {
        let fixture = fixture().await;
        fs::write(
            fixture.root.join("code.ts"),
            "export function foo() {}\nexport function bar() {}\n",
        )
        .expect("write code");

        let content = search(
            &fixture.db,
            &json!({
                "pattern": "function \\w+\\(",
                "regex": true,
                "workspaceID": "w1"
            }),
        )
        .await
        .expect("regex 搜索应成功");
        assert_eq!(content["mode"], json!("content"));
        assert_eq!(content["count"], json!(2), "{content}");

        let files = search(
            &fixture.db,
            &json!({
                "pattern": "function \\w+\\(",
                "regex": true,
                "mode": "files",
                "workspaceID": "w1"
            }),
        )
        .await
        .expect("files 模式应成功");
        assert_eq!(files["mode"], json!("files"));
        assert_eq!(files["count"], json!(1), "{files}");
        assert!(files["files"][0]
            .as_str()
            .unwrap()
            .ends_with("code.ts"));

        fs::remove_dir_all(&fixture.base).ok();
    }

    #[tokio::test]
    async fn multi_file_patch_is_atomic() {
        let fixture = fixture().await;
        let first = fixture.root.join("first.md");
        let second = fixture.root.join("second.md");
        fs::write(&first, "alpha\n").expect("write first");
        fs::write(&second, "beta\n").expect("write second");

        let value = patch(
            &fixture.db,
            &json!({
                "files": [
                    { "path": first.to_string_lossy(), "edits": [{ "oldText": "alpha", "newText": "ALPHA" }] },
                    { "path": second.to_string_lossy(), "edits": [{ "oldText": "beta", "newText": "BETA" }] }
                ]
            }),
        )
        .await
        .expect("多文件修改应成功");
        assert_eq!(value["filesChanged"], json!(2));
        assert_eq!(fs::read_to_string(&first).unwrap(), "ALPHA\n");
        assert_eq!(fs::read_to_string(&second).unwrap(), "BETA\n");

        // 第二处没命中：预检阶段就失败，第一个文件也不能被改
        let error = patch(
            &fixture.db,
            &json!({
                "files": [
                    { "path": first.to_string_lossy(), "edits": [{ "oldText": "ALPHA", "newText": "one" }] },
                    { "path": second.to_string_lossy(), "edits": [{ "oldText": "不存在的文本", "newText": "two" }] }
                ]
            }),
        )
        .await
        .expect_err("任一处没命中必须整体失败");
        assert!(error.contains("没找到 oldText"), "{error}");
        assert_eq!(fs::read_to_string(&first).unwrap(), "ALPHA\n");
        assert_eq!(fs::read_to_string(&second).unwrap(), "BETA\n");

        fs::remove_dir_all(&fixture.base).ok();
    }

    #[tokio::test]
    async fn patch_supports_line_range_anchor() {
        let fixture = fixture().await;
        let target = fixture.root.join("lines.md");
        fs::write(&target, "one\ntwo\nthree\n").expect("write");
        let value = patch(
            &fixture.db,
            &json!({
                "path": target.to_string_lossy(),
                "edits": [{ "startLine": 2, "endLine": 2, "newText": "TWO" }]
            }),
        )
        .await
        .expect("行号锚点应可改");
        assert_eq!(value["matches"][0]["match"], json!("line"));
        assert_eq!(value["matches"][0]["line"], json!(2));
        assert_eq!(fs::read_to_string(&target).unwrap(), "one\nTWO\nthree\n");

        fs::remove_dir_all(&fixture.base).ok();
    }

    #[tokio::test]
    async fn patch_line_range_out_of_bounds_is_rejected() {
        let fixture = fixture().await;
        let target = fixture.root.join("lines.md");
        fs::write(&target, "one\ntwo\n").expect("write");
        let error = patch(
            &fixture.db,
            &json!({
                "path": target.to_string_lossy(),
                "edits": [{ "startLine": 9, "newText": "x" }]
            }),
        )
        .await
        .expect_err("越界行号必须拒绝");
        assert!(error.contains("超出文件"), "{error}");
        assert_eq!(fs::read_to_string(&target).unwrap(), "one\ntwo\n");

        fs::remove_dir_all(&fixture.base).ok();
    }

    #[tokio::test]
    async fn patch_line_range_checks_old_text_when_given() {
        let fixture = fixture().await;
        let target = fixture.root.join("lines.md");
        fs::write(&target, "one\ntwo\n").expect("write");
        let error = patch(
            &fixture.db,
            &json!({
                "path": target.to_string_lossy(),
                "edits": [{ "startLine": 1, "oldText": "stale", "newText": "x" }]
            }),
        )
        .await
        .expect_err("行范围与 oldText 不一致必须拒绝");
        assert!(error.contains("不一致"), "{error}");
        assert_eq!(fs::read_to_string(&target).unwrap(), "one\ntwo\n");

        fs::remove_dir_all(&fixture.base).ok();
    }

    #[tokio::test]
    async fn patch_preview_reports_diff_without_writing() {
        let fixture = fixture().await;
        let target = fixture.root.join("preview.md");
        fs::write(&target, "before\n").expect("write");
        let value = patch(
            &fixture.db,
            &json!({
                "path": target.to_string_lossy(),
                "preview": true,
                "edits": [{ "oldText": "before", "newText": "after" }]
            }),
        )
        .await
        .expect("preview 应成功");
        assert_eq!(value["preview"], json!(true));
        assert_eq!(value["applied"], json!(1));
        assert!(value["diff"].as_str().unwrap().contains("+after"));
        assert_eq!(fs::read_to_string(&target).unwrap(), "before\n");

        fs::remove_dir_all(&fixture.base).ok();
    }

    #[tokio::test]
    async fn search_context_adds_surrounding_lines() {
        let fixture = fixture().await;
        fs::write(
            fixture.root.join("ctx.txt"),
            "alpha\nbeta\nneedle\ngamma\ndelta\n",
        )
        .expect("write");
        let value = search(
            &fixture.db,
            &json!({ "pattern": "needle", "context": 1, "workspaceID": "w1" }),
        )
        .await
        .expect("搜索应成功");
        assert_eq!(value["hits"][0]["before"], json!(["beta"]));
        assert_eq!(value["hits"][0]["after"], json!(["gamma"]));

        fs::remove_dir_all(&fixture.base).ok();
    }

    #[test]
    fn guard_classifies_paths() {
        assert_eq!(
            guard_for(Path::new("C:/repo/.git/config")),
            WriteGuard::Locked
        );
        assert_eq!(guard_for(Path::new("C:/repo/.env")), WriteGuard::Confirm);
        assert_eq!(
            guard_for(Path::new("C:/repo/.env.local")),
            WriteGuard::Confirm
        );
        assert_eq!(
            guard_for(Path::new("C:/repo/cert.pem")),
            WriteGuard::Confirm
        );
        assert_eq!(guard_for(Path::new("C:/repo/id_rsa")), WriteGuard::Confirm);
        assert_eq!(
            guard_for(Path::new("C:/repo/src/main.rs")),
            WriteGuard::Allow
        );
        assert_eq!(
            guard_for(Path::new("C:/repo/.github/workflow.yml")),
            WriteGuard::Allow
        );
    }

    /// 能容忍的差异（换行）直接应用；真没命中时才说清「差在哪」
    #[test]
    fn edit_miss_explains_the_reason() {
        let edit = |old: &str| Edit {
            old_text: old.to_string(),
            new_text: "x".to_string(),
            replace_all: false,
            start_line: None,
            end_line: None,
        };
        let crlf = "第一行\r\n第二行\r\n".to_string();

        let applied = apply_edits(crlf.clone(), &[edit("第一行\n第二行")])
            .expect("LF 形式的 oldText 应容忍 CRLF 文件");
        assert_eq!(applied.matches[0].kind, MatchKind::Crlf);
        assert_eq!(applied.text, "x\r\n");

        let error = apply_edits(crlf.clone(), &[edit("第一行    第二行")]).unwrap_err();
        assert!(error.contains("空白"), "{error}");

        let error = apply_edits(crlf, &[edit("第一行\n第三行")]).unwrap_err();
        assert!(error.contains("第 1 行"), "{error}");
    }

    /// 越界写入**不得**先建目录：目录是副作用，写失败也得当没发生
    #[tokio::test]
    async fn write_outside_workspace_creates_no_directories() {
        let fixture = fixture().await;
        let nested = fixture.outside.join("nested/deep");
        let error = write(
            &fixture.db,
            &json!({
                "path": nested.join("x.md").to_string_lossy(),
                "content": "越界",
                "createParents": true
            }),
        )
        .await
        .expect_err("白名单外必须拒绝");
        assert!(error.contains("不在已登记的工作区目录内"), "{error}");
        assert!(
            !fixture.outside.join("nested").exists(),
            "越界路径不得被创建"
        );

        fs::remove_dir_all(&fixture.base).ok();
    }

    /// 相对路径按工作区根解析，不跟着进程 cwd 跑
    #[tokio::test]
    async fn relative_write_lands_in_workspace_root() {
        let fixture = fixture().await;
        let value = write(
            &fixture.db,
            &json!({ "path": "relative.md", "content": "相对路径" }),
        )
        .await
        .expect("单根时相对路径应锂到工作区根");
        assert_eq!(value["created"], json!(true));
        assert_eq!(
            fs::read_to_string(fixture.root.join("relative.md")).unwrap(),
            "相对路径"
        );

        fs::remove_dir_all(&fixture.base).ok();
    }

    #[test]
    fn anchors_relative_path_to_the_only_root() {
        let root = std::env::temp_dir();
        assert_eq!(
            anchor_to_root("src/a.ts", std::slice::from_ref(&root)).unwrap(),
            root.join("src/a.ts")
        );
        // 绝对路径原样返回
        let absolute = std::env::temp_dir().join("a.ts");
        assert_eq!(
            anchor_to_root(&absolute.to_string_lossy(), std::slice::from_ref(&root)).unwrap(),
            absolute
        );
        // 多根时不猜
        let error = anchor_to_root("a.ts", &[root.clone(), root]).expect_err("多根必须报错");
        assert!(error.contains("多个工作区目录"), "{error}");
    }

    #[test]
    fn split_missing_keeps_created_suffix_in_order() {
        let base = std::env::temp_dir().join(format!("cogito-split-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&base).expect("base dir");
        let (real, missing) = split_missing(&base.join("a/b/c")).expect("split");
        assert_eq!(real, plain(fs::canonicalize(&base).expect("canonical")));
        assert_eq!(
            missing,
            vec![
                OsString::from("a"),
                OsString::from("b"),
                OsString::from("c")
            ]
        );
        fs::remove_dir_all(&base).ok();
    }

    /// 回执 / 报错里出现的路径不能带 Windows verbatim 前缀：模型看到 `\\?\C:\x`
    /// 会以为工具跑到了它没指定的目录（子任务实测就栽在这上面）。
    #[test]
    fn canonical_paths_lose_the_verbatim_prefix() {
        let base = std::env::temp_dir().join(format!("cogito-plain-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&base).expect("base dir");
        let shown = canonical(&base).expect("canonical").display().to_string();
        assert!(!shown.starts_with(r"\\?\"), "仍然是 verbatim 形式：{shown}");
        fs::remove_dir_all(&base).ok();
        // UNC 形式要还原成 `\\server\share`
        assert_eq!(
            plain(PathBuf::from(r"\\?\UNC\server\share\x"))
                .display()
                .to_string(),
            r"\\server\share\x"
        );
    }

    /// `cwd` 不在白名单：报错必须把可用的根列出来，否则模型只能反复猜路径
    #[tokio::test]
    async fn outside_cwd_lists_available_roots() {
        let fixture = fixture().await;
        let err = glob(
            &fixture.db,
            &json!({
                "pattern": "*.md",
                "cwd": fixture.outside.to_string_lossy(),
            }),
        )
        .await
        .expect_err("越界 cwd 必须报错");
        assert!(err.contains("不在已登记的工作区目录内"), "{err}");
        assert!(err.contains("可用的根"), "必须列出可用的根：{err}");
        assert!(!err.contains(r"\\?\"), "报错里不该出现 verbatim 前缀：{err}");
    }

    /// 目标模式（无人值守）：受保护文件放行，且回执里写明这次是豁免
    #[tokio::test]
    async fn unattended_may_write_protected_file_and_reports_guard() {
        let fixture = fixture().await;
        let target = fixture.root.join(".env");
        let value = write(
            &fixture.db,
            &json!({
                "path": target.to_string_lossy(),
                "content": "SECRET=1",
                "__unattended": true
            }),
        )
        .await
        .expect("无人值守应放行受保护文件");
        assert_eq!(value["guard"], json!("unattended"));
        assert_eq!(fs::read_to_string(&target).unwrap(), "SECRET=1");

        fs::remove_dir_all(&fixture.base).ok();
    }

    /// `.git` 不享受无人值守豁免：永久拒绝
    #[tokio::test]
    async fn unattended_does_not_unlock_git_metadata() {
        let fixture = fixture().await;
        fs::create_dir_all(fixture.root.join(".git/hooks")).expect("git dir");
        let error = write(
            &fixture.db,
            &json!({
                "path": fixture.root.join(".git/hooks/pre-commit").to_string_lossy(),
                "content": "x",
                "__unattended": true
            }),
        )
        .await
        .expect_err(".git 必须永远拒绝");
        assert!(error.contains(".git"), "{error}");

        fs::remove_dir_all(&fixture.base).ok();
    }
}
