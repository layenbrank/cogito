//! 浏览器标签的落盘：让 `browser-<uuid>` 这批 tab 能跨应用重启活下来。
//!
//! ## 为什么放在 Rust 而不是前端 persist / SQLite
//!
//! - **Rust 是 tab 的真相源**（`BrowserState`），启动时 `setup` 阶段就能读盘，
//!   不依赖前端 `ensurePersist()` 的 IPC 往返；agent 在面板没打开时也能寻址。
//! - 这份数据是**可重建的缓存**（丢了只是少几个标签），按 `AGENTS.md` 的口径不进
//!   业务库、不写迁移；SQLite 只放领域实体。
//! - 落点照抄 `security/grants.rs`：`appLocalData/<dir>/<file>.json`。
//!
//! ## 恢复语义（与 VS Code 对齐）
//!
//! 恢复出来的 tab **只有元数据，没有 webview**（`BrowserTab::loaded == false`）。
//! 真正建 WebView2 由 `lifecycle::materialize` 按需触发：面板第一次拿到 rect 时的
//! 活动 tab、用户点开的 tab、agent 寻址的 tab。这样「上次留了 20 个标签」不会在
//! 启动时开出 20 个浏览器进程。
//!
//! ## 写盘策略
//!
//! 500ms 合并写：任意变更调 `schedule_save`，窗口期内的连续变更合并成一次落盘。
//! 写 `.tmp` 再 rename，避免半截 JSON 把下次启动的恢复搞砸。

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

use super::emulate::DeviceProfile;
use super::state::{BrowserState, BrowserTab, LayoutSnapshot};

/// 落盘格式版本：不匹配就当作空（宁可丢标签，也不要把旧字段误读成新语义）
const VERSION: u32 = 1;
const DIR: &str = "browser";
const FILE: &str = "tabs.json";
/// 最多恢复多少个标签：再多也没人看，还会让「打开面板」变慢
pub const MAX_TABS: usize = 20;
/// 合并写的窗口
const SAVE_DELAY: Duration = Duration::from_millis(500);
/// 空标签（新开但没去过任何地方）不持久化，对齐 VS Code 的 preview tab 规则
const BLANK_URL: &str = "about:blank";

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TabRecord {
    pub label: String,
    pub url: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub device: Option<DeviceProfile>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TabsFile {
    #[serde(default)]
    pub version: u32,
    #[serde(default)]
    pub active: Option<String>,
    #[serde(default)]
    pub tabs: Vec<TabRecord>,
}

fn is_persistable(url: &str) -> bool {
    let trimmed = url.trim();
    !trimmed.is_empty() && trimmed != BLANK_URL
}

fn to_record(tab: &BrowserTab) -> TabRecord {
    TabRecord {
        label: tab.label.clone(),
        url: tab.url.clone(),
        title: tab.title.clone(),
        device: tab.device.clone(),
    }
}

/// 内存状态 → 落盘格式（纯函数，单测覆盖）。
///
/// - 跳过空标签；
/// - 超出 [`MAX_TABS`] 时保留**尾部**（最近的在后，删最老的）；
/// - `active` 指向被裁掉的 tab 时退到最后一个。
#[must_use]
pub fn to_file(tabs: &[BrowserTab], active: Option<&str>) -> TabsFile {
    let mut records: Vec<TabRecord> = tabs
        .iter()
        .filter(|tab| is_persistable(&tab.url))
        .map(to_record)
        .collect();
    if records.len() > MAX_TABS {
        records.drain(0..records.len() - MAX_TABS);
    }
    let active = match active {
        Some(label) if records.iter().any(|record| record.label == label) => {
            Some(label.to_string())
        }
        _ => records.last().map(|record| record.label.clone()),
    };
    TabsFile {
        version: VERSION,
        active,
        tabs: records,
    }
}

/// 落盘格式 → 内存记录（纯函数，单测覆盖）。
///
/// 盘上的东西一律当成不可信输入：版本不符、空 label、空 url、坏字段都丢掉，
/// 一条都不剩就返回空（调用方据此跳过恢复）。
#[must_use]
pub fn parse_file(raw: &str) -> TabsFile {
    let parsed: TabsFile = match serde_json::from_str(raw) {
        Ok(value) => value,
        Err(_) => return TabsFile::default(),
    };
    if parsed.version != VERSION {
        return TabsFile::default();
    }
    let mut tabs: Vec<TabRecord> = parsed
        .tabs
        .into_iter()
        .filter(|record| !record.label.trim().is_empty() && is_persistable(&record.url))
        .collect();
    if tabs.len() > MAX_TABS {
        tabs.drain(0..tabs.len() - MAX_TABS);
    }
    let active = match parsed.active {
        Some(label) if tabs.iter().any(|record| record.label == label) => Some(label),
        _ => tabs.last().map(|record| record.label.clone()),
    };
    TabsFile {
        version: VERSION,
        active,
        tabs,
    }
}

/// `appLocalData/browser/tabs.json`
fn path_of(app: &AppHandle) -> Option<PathBuf> {
    app.path()
        .app_local_data_dir()
        .ok()
        .map(|dir| dir.join(DIR).join(FILE))
}

fn write_at(path: &Path, file: &TabsFile) {
    let Some(parent) = path.parent() else {
        return;
    };
    if let Err(error) = std::fs::create_dir_all(parent) {
        log::warn!(
            "browser: 创建标签持久化目录失败（{}）: {error}",
            parent.display()
        );
        return;
    }
    let bytes = match serde_json::to_vec_pretty(file) {
        Ok(bytes) => bytes,
        Err(error) => {
            log::warn!("browser: 序列化标签失败: {error}");
            return;
        }
    };
    let tmp = path.with_extension("json.tmp");
    if let Err(error) = std::fs::write(&tmp, &bytes) {
        log::warn!("browser: 写标签临时文件失败（{}）: {error}", tmp.display());
        return;
    }
    // Windows 上 rename 会替换目标（MoveFileEx REPLACE_EXISTING）
    if let Err(error) = std::fs::rename(&tmp, path) {
        log::warn!("browser: 提交标签文件失败（{}）: {error}", path.display());
        let _ = std::fs::remove_file(&tmp);
    }
}

fn save(app: &AppHandle, snapshot: &LayoutSnapshot) {
    let Some(path) = path_of(app) else {
        return;
    };
    let file = to_file(&snapshot.tabs, snapshot.active.as_deref());
    write_at(&path, &file);
}

/// 合并写：窗口期内的连续变更只落一次盘
static SAVE_PENDING: AtomicBool = AtomicBool::new(false);

/// 任何会改变「标签集合 / 地址 / 标题 / 设备 / 活动项」的操作之后调它。
///
/// 写盘读的是**写的那一刻**的状态，所以窗口期内发生的变更不会丢；
/// 只有在「置位 → sleep 结束」之间没有新变更时才会结束这一轮。
pub fn schedule_save(app: &AppHandle) {
    if SAVE_PENDING.swap(true, Ordering::Relaxed) {
        return;
    }
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(SAVE_DELAY).await;
        SAVE_PENDING.store(false, Ordering::Relaxed);
        if let Some(state) = handle.try_state::<BrowserState>() {
            save(&handle, &state.snapshot());
        }
    });
}

/// 进程退出前同步落盘：防抖窗口（500ms）里的最后一次变更不会丢。
///
/// 与 `schedule_save` 可能同时发生，但两边写的都是「当前状态的快照」，
/// 后写覆盖先写不会产生不一致（文件级 rename 是原子的）。
pub fn save_now(app: &AppHandle) {
    if let Some(state) = app.try_state::<BrowserState>() {
        save(app, &state.snapshot());
    }
}

/// 启动时把上次的标签读回状态（**不建 webview**）。
///
/// 失败一律静默降级：标签恢复不了不该影响应用启动。
pub fn restore(app: &AppHandle, state: &BrowserState) {
    let Some(path) = path_of(app) else {
        return;
    };
    let raw = match std::fs::read_to_string(&path) {
        Ok(raw) => raw,
        Err(error) => {
            if error.kind() != std::io::ErrorKind::NotFound {
                log::warn!("browser: 读取标签文件失败（{}）: {error}", path.display());
            }
            return;
        }
    };
    let file = parse_file(&raw);
    if file.tabs.is_empty() {
        return;
    }
    let tabs: Vec<BrowserTab> = file
        .tabs
        .into_iter()
        .map(|record| BrowserTab {
            label: record.label,
            url: record.url,
            title: record.title,
            device: record.device,
            // 关键：恢复出来的都是「未加载」，等下面三条路径之一把它物化
            loaded: false,
        })
        .collect();
    log::info!("browser: 恢复 {} 个未加载标签页", tabs.len());
    state.insert_restored(tabs, file.active);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tab(label: &str, url: &str) -> BrowserTab {
        BrowserTab {
            label: label.to_string(),
            url: url.to_string(),
            title: String::new(),
            device: None,
            loaded: true,
        }
    }

    #[test]
    fn to_file_skips_blank_tabs() {
        let file = to_file(
            &[
                tab("a", "https://a.test/"),
                tab("b", BLANK_URL),
                tab("c", "  "),
            ],
            Some("c"),
        );
        assert_eq!(file.tabs.len(), 1);
        assert_eq!(file.tabs[0].label, "a");
        // active 指向被丢掉的 c → 退到最后一个保留项
        assert_eq!(file.active.as_deref(), Some("a"));
    }

    #[test]
    fn to_file_keeps_the_newest_when_over_cap() {
        let tabs: Vec<BrowserTab> = (0..(MAX_TABS + 3))
            .map(|index| tab(&format!("t{index}"), &format!("https://{index}.test/")))
            .collect();
        let file = to_file(&tabs, Some("t0"));
        assert_eq!(file.tabs.len(), MAX_TABS);
        // 保留尾部
        assert_eq!(file.tabs.first().map(|r| r.label.as_str()), Some("t3"));
        assert_eq!(file.tabs.last().map(|r| r.label.as_str()), Some("t22"));
        assert_eq!(file.active.as_deref(), Some("t22"));
    }

    #[test]
    fn to_file_keeps_active_when_it_survives() {
        let tabs = vec![tab("a", "https://a.test/"), tab("b", "https://b.test/")];
        assert_eq!(to_file(&tabs, Some("a")).active.as_deref(), Some("a"));
        assert_eq!(to_file(&tabs, None).active.as_deref(), Some("b"));
    }

    #[test]
    fn parse_file_round_trips() {
        let tabs = vec![tab("a", "https://a.test/"), tab("b", "https://b.test/")];
        let file = to_file(&tabs, Some("a"));
        let raw = serde_json::to_string(&file).expect("serialize");
        let parsed = parse_file(&raw);
        assert_eq!(parsed, file);
    }

    #[test]
    fn parse_file_rejects_other_versions_and_garbage() {
        assert!(parse_file("not json").tabs.is_empty());
        assert!(
            parse_file(&format!("{{\"version\":{},\"tabs\":[]}}", VERSION + 1))
                .tabs
                .is_empty()
        );
        assert!(parse_file("{}").tabs.is_empty());
    }

    #[test]
    fn parse_file_drops_bad_records_and_fixes_active() {
        let raw = format!(
            r#"{{"version":{VERSION},"active":"missing","tabs":[
                {{"label":"","url":"https://x/"}},
                {{"label":"ok","url":"https://ok/"}},
                {{"label":"blank","url":"about:blank"}}
            ]}}"#
        );
        let parsed = parse_file(&raw);
        assert_eq!(parsed.tabs.len(), 1);
        assert_eq!(parsed.tabs[0].label, "ok");
        assert_eq!(parsed.active.as_deref(), Some("ok"));
    }

    #[test]
    fn parse_file_keeps_device_profile() {
        let raw = format!(
            r#"{{"version":{VERSION},"tabs":[{{"label":"a","url":"https://a/","device":{{"width":390,"height":844,"dpr":3}}}}]}}"#
        );
        let parsed = parse_file(&raw);
        let device = parsed.tabs[0].device.clone().expect("device");
        assert_eq!(device.width, 390);
        assert_eq!(device.dpr, Some(3.0));
    }
}
