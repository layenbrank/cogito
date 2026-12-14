//! 浏览器 tab 的运行时状态：Rust 侧是真相源，前端只发起意图。
//!
//! 布局意图照搬 VS Code `BrowserView` 的两个字段（`_wantsVisibility` /
//! `_hasBeenLaidOut`）：第一次拿到真实 rect 之前不 show，否则原生视图会在
//! 左上角闪一下；`wants_visible` 则是前端"我要显示浮层了，你让一下"的开关。

use std::sync::Mutex;

use serde::Serialize;
use uuid::Uuid;

use super::emulate::DeviceProfile;

/// 一个浏览器 tab（= 一个 Tauri 子 webview）。
#[derive(Debug, Clone, Serialize)]
pub struct BrowserTab {
    /// Tauri webview label，形如 `browser-<uuid>`（全局唯一，避免 close 残留撞名）
    pub label: String,
    pub url: String,
    /// `document.title`；空串表示尚未读到（UI 回退 host）
    #[serde(default)]
    pub title: String,
    /// 这个 tab 的设备模拟档案；`None` = 桌面态（= `cogito_browser_device` 的 off）。
    ///
    /// 放在 tab 上是刻意的：`browser_snapshot` 会原样带回前端，页面刷新 / HMR 后
    /// UI 的「当前设备」不会丢，也不需要前端另开一条拉取通道。
    pub device: Option<DeviceProfile>,
    /// 对应的 webview 是否已经建出来。
    ///
    /// 启动时从 `browser/tabs.json` 恢复的 tab 是 `false`：只有元数据，没有
    /// WebView2 进程（对齐 VS Code 「恢复 EditorInput ≠ 创建 WebContents」）。
    /// 普通新建的 tab 恒为 `true`。
    pub loaded: bool,
}

/// 页面自己跳转时回传主 webview，地址栏才能跟上。
///
/// `same_document`：SPA `pushState` / hash 等同文档变更；硬导航为 false。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NavEvent {
    pub label: String,
    pub url: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub same_document: bool,
}

/// 布局意图。
#[derive(Debug, Clone, Copy, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Layout {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    /// 至少收到过一次真实 rect
    pub has_been_laid_out: bool,
    /// 前端期望可见；浮层打开时置 false 让位
    pub wants_visible: bool,
}

/// 一次同步需要的全量快照：tabs + 活动 label + 布局，一次加锁取全。
///
/// 也直接作为 `browser_snapshot` 的返回值：前端页面刷新（HMR / 重新加载）后
/// 内存态全丢，但 Rust 里的 webview 还活着，就靠它回灌。
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LayoutSnapshot {
    pub tabs: Vec<BrowserTab>,
    pub active: Option<String>,
    pub layout: Layout,
}

#[derive(Debug, Default)]
pub struct BrowserState {
    inner: Mutex<Inner>,
}

#[derive(Debug, Default)]
struct Inner {
    tabs: Vec<BrowserTab>,
    active: Option<String>,
    layout: Layout,
}

impl BrowserState {
    /// 锁被毒化也继续用里面的值：这只是渲染状态，没有"半写坏"的中间态值得放弃
    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// 新 tab 的 webview label：UUID，不复用序号，杜绝 close 失败残留导致 add_child 撞名
    pub fn next_label(&self) -> String {
        format!("browser-{}", Uuid::new_v4())
    }

    pub fn insert(&self, tab: BrowserTab) {
        self.lock().tabs.push(tab);
    }

    /// 启动时整表替换（来自 `browser/tabs.json`）。
    ///
    /// 这些 tab 都没有 webview，调用方负责把 `loaded` 置 false；`layout` 保持默认
    /// （前端还没报过 rect，第一次 `browser:layout` 才置 `has_been_laid_out`）。
    pub fn insert_restored(&self, tabs: Vec<BrowserTab>, active: Option<String>) {
        let mut inner = self.lock();
        if tabs.is_empty() {
            return;
        }
        inner.active = match active {
            Some(label) if tabs.iter().any(|tab| tab.label == label) => Some(label),
            _ => tabs.last().map(|tab| tab.label.clone()),
        };
        inner.tabs = tabs;
    }

    /// 物化完成后标记：之后 `prune_missing_webviews` 才把它当「应该有 webview」的 tab。
    pub fn mark_loaded(&self, label: &str) {
        let mut inner = self.lock();
        if let Some(tab) = inner.tabs.iter_mut().find(|tab| tab.label == label) {
            tab.loaded = true;
        }
    }

    /// 把 `moving` 挪到 `anchor` 之后（Duplicate Tab 插在源 tab 右边）。
    ///
    /// 找不到 `anchor` 时把 `moving` 放回原位并返回 false。
    pub fn move_after(&self, anchor: &str, moving: &str) -> bool {
        let mut inner = self.lock();
        let Some(from) = inner.tabs.iter().position(|tab| tab.label == moving) else {
            return false;
        };
        let tab = inner.tabs.remove(from);
        let Some(to) = inner.tabs.iter().position(|tab| tab.label == anchor) else {
            let back = from.min(inner.tabs.len());
            inner.tabs.insert(back, tab);
            return false;
        };
        inner.tabs.insert(to + 1, tab);
        true
    }

    /// 按前端给的 label 序列整表排列（标签拖拽排序）。
    ///
    /// 以 `labels` 为准，但**只对已知 label 生效**：拖拽途中并发新增的 tab
    /// （agent 开页 / 别处的 tabs-changed）不在 `labels` 里，追加到末尾而不是
    /// 被丢掉 —— 否则用户正拖着标签，一个斜杠命令就能让新页面凭空消失。
    pub fn sort_by_labels(&self, labels: &[String]) {
        let mut inner = self.lock();
        if labels.is_empty() || inner.tabs.len() <= 1 {
            return;
        }
        let mut ordered: Vec<BrowserTab> = Vec::with_capacity(inner.tabs.len());
        for label in labels {
            if let Some(index) = inner.tabs.iter().position(|tab| &tab.label == label) {
                ordered.push(inner.tabs.remove(index));
            }
        }
        // 剩下的是 labels 里没提到的：追加在末尾，顺序保持原样
        ordered.append(&mut inner.tabs);
        inner.tabs = ordered;
    }

    /// 某个 label 是否是一个「已恢复但还没建 webview」的 tab
    pub fn is_pending(&self, label: &str) -> bool {
        self.lock()
            .tabs
            .iter()
            .find(|tab| tab.label == label)
            .is_some_and(|tab| !tab.loaded)
    }

    /// 移除并返回；被移除的是活动 tab 时，活动位顺延到右邻（没有右邻则左邻）。
    ///
    /// 不能顺延到「列表最后一个」：关掉临时标签时会把活动页甩到用户早先打开、
    /// 甚至还没加载的标签上，下一句操作就落到别的页面上。
    pub fn remove(&self, label: &str) -> Option<BrowserTab> {
        let mut inner = self.lock();
        let index = inner.tabs.iter().position(|tab| tab.label == label)?;
        let removed = inner.tabs.remove(index);
        if inner.active.as_deref() == Some(label) {
            inner.active = inner
                .tabs
                .get(index)
                .or_else(|| index.checked_sub(1).and_then(|prev| inner.tabs.get(prev)))
                .map(|tab| tab.label.clone());
        }
        Some(removed)
    }

    /// 把「标着已加载、但 webview 已经不在了」的标签退回 pending，返回 label 列表。
    ///
    /// 为什么是退回而不是删掉：`get_webview` 在视图刚建好 / 正在重建时可能短暂取不到，
    /// 一旦据此删标签，前端随后所有命令都会报「没有这个 tab」，整个面板就死了。
    /// 退回 pending 之后，下一次布局 / 切过去会自动重新物化，数据零丢失。
    pub fn demote_missing(&self, exists: impl Fn(&str) -> bool) -> Vec<String> {
        let mut inner = self.lock();
        let mut demoted = Vec::new();
        for tab in inner.tabs.iter_mut() {
            if tab.loaded && !exists(&tab.label) {
                tab.loaded = false;
                demoted.push(tab.label.clone());
            }
        }
        demoted
    }

    pub fn activate(&self, label: &str) -> bool {
        let mut inner = self.lock();
        if !inner.tabs.iter().any(|tab| tab.label == label) {
            return false;
        }
        inner.active = Some(label.to_string());
        true
    }

    pub fn set_url(&self, label: &str, url: String) {
        let mut inner = self.lock();
        if let Some(tab) = inner.tabs.iter_mut().find(|tab| tab.label == label) {
            tab.url = url;
            // 硬导航会换文档，旧标题作废
            tab.title.clear();
        }
    }

    /// 同文档 URL 变更（SPA）：保留 title，避免地址栏同步时闪成 host。
    pub fn set_url_same_document(&self, label: &str, url: String) {
        let mut inner = self.lock();
        if let Some(tab) = inner.tabs.iter_mut().find(|tab| tab.label == label) {
            tab.url = url;
        }
    }

    pub fn set_title(&self, label: &str, title: String) {
        let mut inner = self.lock();
        if let Some(tab) = inner.tabs.iter_mut().find(|tab| tab.label == label) {
            tab.title = title;
        }
    }

    /// 同 host+port 的已有 tab（`cogito_browser_open` 默认复用）
    pub fn find_by_host_port(&self, host: &str, port: u16) -> Option<BrowserTab> {
        self.lock()
            .tabs
            .iter()
            .find(|tab| match host_port_of(&tab.url) {
                Some((tab_host, tab_port)) => tab_host == host && tab_port == port,
                None => false,
            })
            .cloned()
    }

    /// 单个 tab 的快照（设备模拟要读它，导航重放也靠它）
    pub fn tab(&self, label: &str) -> Option<BrowserTab> {
        self.lock()
            .tabs
            .iter()
            .find(|tab| tab.label == label)
            .cloned()
    }

    /// 记录设备档案；`None` = 退出模拟。返回 tab 是否存在。
    ///
    /// 只改状态，不下发 CDP —— 应用覆盖由 `emulate::apply` 负责，
    /// 这样「切设备」与「导航后重放」共用同一条路径。
    pub fn set_device(&self, label: &str, device: Option<DeviceProfile>) -> bool {
        let mut inner = self.lock();
        match inner.tabs.iter_mut().find(|tab| tab.label == label) {
            Some(tab) => {
                tab.device = device;
                true
            }
            None => false,
        }
    }

    /// 记录新 rect；`has_been_laid_out` 一旦为真就不再回退
    pub fn set_layout(&self, x: f64, y: f64, width: f64, height: f64) {
        let mut inner = self.lock();
        inner.layout = Layout {
            x,
            y,
            width,
            height,
            has_been_laid_out: true,
            wants_visible: inner.layout.wants_visible,
        };
    }

    pub fn set_visible(&self, visible: bool) {
        self.lock().layout.wants_visible = visible;
    }

    pub fn snapshot(&self) -> LayoutSnapshot {
        let inner = self.lock();
        LayoutSnapshot {
            tabs: inner.tabs.clone(),
            active: inner.active.clone(),
            layout: inner.layout,
        }
    }
}

/// `(host, port)`；无 host / 未知默认端口时返回 `None`（不可复用比对）
fn host_port_of(url: &str) -> Option<(String, u16)> {
    let parsed = url.parse::<url::Url>().ok()?;
    let host = parsed.host_str()?.to_string();
    let port = parsed.port_or_known_default()?;
    Some((host, port))
}

/// 解析 URL 的 host+port，供 `cogito_browser_open` 复用比对
pub fn parse_host_port(url: &str) -> Option<(String, u16)> {
    host_port_of(url)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tab(label: &str) -> BrowserTab {
        BrowserTab {
            label: label.to_string(),
            url: format!("https://example.test/{label}"),
            title: String::new(),
            device: None,
            loaded: true,
        }
    }

    fn state_with(labels: &[&str], active: &str) -> BrowserState {
        let state = BrowserState::default();
        state.insert_restored(
            labels.iter().map(|label| tab(label)).collect(),
            Some(active.to_string()),
        );
        state
    }

    fn active_of(state: &BrowserState) -> Option<String> {
        state.snapshot().active
    }

    #[test]
    fn closing_active_tab_activates_right_neighbor() {
        let state = state_with(&["a", "b", "c"], "b");
        state.remove("b").expect("b 应存在");
        assert_eq!(active_of(&state).as_deref(), Some("c"));
    }

    #[test]
    fn closing_last_tab_activates_left_neighbor() {
        let state = state_with(&["a", "b", "c"], "c");
        state.remove("c").expect("c 应存在");
        assert_eq!(active_of(&state).as_deref(), Some("b"));
    }

    #[test]
    fn closing_inactive_tab_keeps_active() {
        let state = state_with(&["a", "b", "c"], "a");
        state.remove("b").expect("b 应存在");
        assert_eq!(active_of(&state).as_deref(), Some("a"));
    }
}
