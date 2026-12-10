//! 浏览器面板：原生子 webview + 多 tab + 供 agent 读写。
//!
//! 为什么不用 iframe：目标站点大量拒绝被嵌入（`X-Frame-Options: DENY` /
//! CSP `frame-ancestors`），VS Code 的 Simple Browser 正是因此打不开 bing。
//! 原生子 webview 是完整浏览器，代价是**层级** —— 它永远盖在 HTML 之上，
//! 浮层出现时只能把页面挪开（默认 `hide()`；Playwright 模式改 `park_offscreen`，
//! 因为 hidden 页面 rAF 停摆，外部客户端的可交互性检查会一直等到超时）。
//!
//! 安全边界（改代码时不要破坏）：
//! 1. 浏览器 webview 加载远程 origin，且**不配** capability 的 `remote.urls`，
//!    于是它天然没有任何 IPC 权限 —— 只有主 webview 能调本模块的命令；
//! 2. 拦截规则只能由 agent 会话内下发，不接受页面侧自身发起的请求；
//! 3. 所有 tab 共用同一个 WebView2 profile（= 浏览器行为：cookie / localStorage
//!    按 origin 共享，sessionStorage 每个 tab 独立）。
//!
//! 第 3 条靠「所有 tab 传同一组 environment 参数」保证：默认什么都不传，全部复用
//! Tauri 的默认 environment。启用 Playwright 时（见 [`endpoint`]，env
//! `COGITO_BROWSE_CDP_PORT`）改传**完全相同**的 `data_directory` +
//! `additional_browser_args`，tab 之间依旧共享 profile，只是不再与主窗口 webview
//! 同 profile。
//!
//! 反例：给不同 tab 传不同参数 —— WebView2 对同一个 user data folder 只允许一套
//! environment 选项，第二个会创建失败。

pub mod capture;
pub mod cdp;
pub mod cdp_events;
pub mod command;
pub mod console;
pub mod emulate;
pub mod endpoint;
pub mod history_sync;
pub mod intercept;
pub mod lifecycle;
pub mod network;
pub mod persist;
pub mod picker;
pub mod probe;
pub mod state;
pub mod targets;
pub mod toolbar_sync;
