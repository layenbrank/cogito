use serde::Serialize;
use tauri::{
    AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, State, WebviewUrl,
    WebviewWindowBuilder,
};

use tauri_plugin_global_shortcut::GlobalShortcutExt;

use crate::overlay::state::{
    OverlayHealth, OverlayMountPayload, OverlayPending, OverlayUnmountPayload, is_stale,
};
use crate::through::ThroughState;
use crate::utils::clock::now_ms;

/// 前台化重试间隔：窗口刚 show 出来、Shell 正在切前台时 `SetForegroundWindow` 会偶发失败
const ACTIVATE_RETRY_DELAYS_MS: [u64; 3] = [0, 24, 64];

pub const OVERLAY_LABEL: &str = "overlay";
pub const OVERLAY_URL: &str = "/overlay";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum OverlayMode {
    Idle,
    Screenshot,
}

/// 把浮层铺满主显示器（**含**任务栏区域）。
///
/// 为什么不用 `maximized`：最大化只覆盖「工作区」，任务栏那条会漏出来，
/// 截屏遮罩必须盖住整屏。所以一律按监视器的物理矩形精确摆放，
/// 并先退出最大化，避免系统把尺寸重算回工作区。
pub(crate) fn apply_bounds(app: &AppHandle) -> Result<(), String> {
    let window = app
        .get_webview_window(OVERLAY_LABEL)
        .ok_or_else(|| "overlay window missing".to_string())?;
    let monitor = app
        .primary_monitor()
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "no primary monitor".to_string())?;
    let pos = monitor.position();
    let size = monitor.size();

    // 尺寸已对就不重设：常驻窗口每次截屏都重放 bounds 会闪
    let is_sized = window
        .inner_size()
        .map(|current| current.width == size.width && current.height == size.height)
        .unwrap_or(false);
    if !is_sized {
        let _ = window.unmaximize();
        let _ = window.set_position(PhysicalPosition::new(pos.x, pos.y));
        let _ = window.set_size(PhysicalSize::new(size.width, size.height));
    }
    let _ = window.set_always_on_top(true);
    Ok(())
}

/// 截屏态的兜底 Esc：渲染进程挂了也要能退出浮层。
///
/// 只在「进入截图态」时注册、离开就注销 —— 常驻注册会把其它应用的 Esc 抢走。
/// 这里不判按下/抬起：`overlay_park` 本身幂等，重复触发无副作用。
const ESC_SHORTCUT: &str = "Escape";

/// 全局 Esc 的绑定策略：**只有**截屏态占用系统 Esc。
///
/// 抽成纯函数是为了让「非截屏态绝不注册 Esc」这条不变式有单测锁住 ——
/// 常驻注册会把其它应用的 Esc 抢走，比卡死更隐蔽。
pub(crate) fn escape_should_bind(mode: OverlayMode) -> bool {
    matches!(mode, OverlayMode::Screenshot)
}

fn bind_escape(app: &AppHandle) {
    let handle = app.clone();
    let result = app
        .global_shortcut()
        .on_shortcut(ESC_SHORTCUT, move |_app, _shortcut, _event| {
            tracing::info!("overlay: 全局 Esc 触发，收起浮层");
            let handle = handle.clone();
            tauri::async_runtime::spawn(async move {
                if let Err(error) = overlay_park(handle).await {
                    tracing::warn!("overlay: 全局 Esc 收起失败: {error}");
                }
            });
        });
    if let Err(error) = result {
        tracing::warn!("overlay: 注册全局 Esc 失败（{error}）");
    }
}

fn unbind_escape(app: &AppHandle) {
    if let Err(error) = app.global_shortcut().unregister(ESC_SHORTCUT) {
        // 没注册过也算正常路径（idle 重复调用）
        tracing::debug!("overlay: 注销全局 Esc 跳过: {error}");
    }
}

/// 演练：进截屏态（等价于用户触发截屏），用于真机验证「全局 Esc 收起浮层」。
///
/// 只在 debug 构建里存在；`COGITO_DEV_SCREENSHOT_MS=<毫秒>` 到点执行。
#[cfg(debug_assertions)]
pub fn spawn_dev_screenshot(app: AppHandle) {
    let Some(raw) = std::env::var_os("COGITO_DEV_SCREENSHOT_MS") else {
        return;
    };
    let Ok(ms) = raw.to_string_lossy().trim().parse::<u64>() else {
        return;
    };
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(ms)).await;
        match overlay_update_mode(app.clone(), "screenshot".to_string()).await {
            Ok(()) => tracing::warn!(
                target: "overlay",
                "演练：已进入截屏态（全局 Esc 已注册），等待 Esc 或看门狗"
            ),
            Err(error) => tracing::error!(target: "overlay", "演练：进入截屏态失败: {error}"),
        }
    });
}

fn emit_mode(app: &AppHandle, mode: OverlayMode) {
    let _ = app.emit("overlay://mode", mode);
}

fn emit_mount(app: &AppHandle, payload: &OverlayMountPayload) {
    let _ = app.emit("overlay://mount", payload);
}

fn emit_unmount(app: &AppHandle, payload: &OverlayUnmountPayload) {
    let _ = app.emit("overlay://unmount", payload);
}

/// 重载宽限期：要求重载后超过这段时间仍没有心跳，就认为渲染进程真起不来。
const RELOAD_GRACE_MS: i64 = 6_000;
/// 重建尝试次数：`destroy()` 只是往主线程排一条消息，label 不会立刻释放，
/// 直接 `build` 必然撞上「a webview with label `overlay` already exists」。
const REBUILD_ATTEMPTS: u32 = 8;
/// 窗口从隐藏变为可见后的恢复期：等渲染进程醒来打第一拍心跳，再判它死没死。
const RESUME_GRACE_MS: u64 = 600;

/// 页面已挂（心跳过期）→ 宿主侧重载；宽限期内仍无心跳则重建窗口。
///
/// 恢复后的事件不会自动回来，所以有两道兜底：① 页面挂载后自己 `overlay:read-mode` 同步；
/// ② 这里延迟补发一次模式广播，盖住重载窗口期。挂载事件另有 take-pending 机制保障。
fn reload_stale_overlay(app: &AppHandle, reason: &str) {
    tracing::warn!("overlay 心跳过期（{reason}），重载页面");
    if let Some(health) = app.try_state::<OverlayHealth>() {
        // 从「要求重载」这一刻重新计时，下面据此判断页面是否真的活了
        health.mark_ping(now_ms());
    }

    let Some(window) = app.get_webview_window(OVERLAY_LABEL) else {
        return;
    };
    if window.reload().is_err() {
        let _ = window.eval("window.location.reload()");
    }
    // 重载后把窗口重新前台化：WebView2 只在窗口激活后才恢复合成，
    // 不推它一把，页面重载完也可能一直不出首帧（然后被当成「仍无心跳」）。
    let _ = ensure_overlay_visible(app);
    let _ = window.set_focus();

    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        // 宽限期 > 心跳间隔的余量：页面挂载时会立刻打一次心跳
        tokio::time::sleep(std::time::Duration::from_millis(8_000)).await;

        let is_dead = app
            .try_state::<OverlayHealth>()
            .map(|health| is_stale(now_ms(), health.last_ping(), RELOAD_GRACE_MS))
            .unwrap_or(false);
        if is_dead {
            tracing::warn!("overlay 重载后仍无心跳，重建窗口");
            if let Err(error) = rebuild_overlay_window(&app).await {
                // 注意：这里失败不能把状态搞死 —— 下一次 `overlay:ensure` 会再试
                tracing::error!("overlay 重建失败: {error}");
                // 窗口已经没了：必须退回 idle，否则 UI / through 仍以为在截屏态
                if let Err(reset) = overlay_hide(app.clone()).await {
                    tracing::warn!("overlay 重建失败后复位 idle 也失败: {reset}");
                }
            }
        }

        let mode = match app.try_state::<ThroughState>() {
            Some(through) if through.is_screenshot_mode() => OverlayMode::Screenshot,
            _ => OverlayMode::Idle,
        };
        emit_mode(&app, mode);
    });
}

/// 销毁旧窗口并把新的建起来，**等 label 真正释放**再建。
///
/// 以前是 `destroy()` 紧接 `build()`：Tauri 的销毁是排队到主线程的，
/// 这一步几乎必然报 `a webview with label `overlay` already exists`，
/// 而一旦重建失败，应用就再也没有浮层窗口了（截屏、标注全挂），
/// 且之后每次 ensure 都撞同一个错。
async fn rebuild_overlay_window(app: &AppHandle) -> Result<(), String> {
    if let Some(window) = app.get_webview_window(OVERLAY_LABEL) {
        let _ = window.destroy();
    }
    let mut last = String::from("旧 overlay 窗口未释放");
    for attempt in 0..REBUILD_ATTEMPTS {
        // 退避：第 n 次等 60ms * (n+1)，共约 2s 窗口
        tokio::time::sleep(std::time::Duration::from_millis(
            60 * u64::from(attempt) + 60,
        ))
        .await;
        if app.get_webview_window(OVERLAY_LABEL).is_some() {
            continue;
        }
        match build_overlay_window(app) {
            Ok(()) => {
                tracing::info!("overlay 窗口重建完成（第 {} 次尝试）", attempt + 1);
                return Ok(());
            }
            Err(error) => last = error,
        }
    }
    Err(last)
}

/// 把浮层摆到主显示器上并保证处于可见状态（不销毁、不重建）。
///
/// 常驻映射：浮层窗口自应用启动起就一直 `show`，隐藏只走 DOM（`overlay://conceal`）。
/// 一旦 `hide()`，WebView2 会挂起渲染进程的合成，再次 `show()` 后必须等一次窗口激活
/// （用户点击）才恢复绘制 —— 表现为「按了快捷键没有遮罩、点一下才出来」。
pub(crate) fn ensure_overlay_visible(app: &AppHandle) -> Result<(), String> {
    let Some(window) = app.get_webview_window(OVERLAY_LABEL) else {
        return build_overlay_window(app);
    };
    // 每次都校准：分辨率/缩放/任务栏变化后仍要铺满整屏
    let _ = apply_bounds(app);
    if window.is_minimized().unwrap_or(false) {
        let _ = window.unminimize();
    }
    if !window.is_visible().unwrap_or(false) {
        let _ = window.show();
        // `skip_taskbar` 只在 build 时下发一次；走过 hide()/show() 之后任务栏按钮会回来。
        // 这里补一次，否则「卡死 → 看门狗 hide → 下次截屏 show」会留下一个任务栏图标。
        let _ = window.set_skip_taskbar(true);
        // 先按穿透显示，免得透明全屏窗在 50ms 轮询间隙里挡住桌面
        let _ = window.set_ignore_cursor_events(true);
    }
    Ok(())
}

/// 进入截屏态前的前台化：显示 → 复位置顶 → 抢前台（有界重试）。
///
/// 不抢前台会同时坏两件事：① WebView2 只在窗口被激活后才恢复合成，页面停在 hidden
/// 就没有遮罩、没有窗口吸附；② 键盘（Esc / 撤销 / 字号输入）根本到不了浮层。
/// 失败**不**把这次截屏判死（首帧超时那边还有一次自愈），只把原因写进日志。
pub(crate) async fn activate_overlay(app: &AppHandle) -> bool {
    if let Err(error) = ensure_overlay_visible(app) {
        tracing::warn!(target: "overlay", "进入截屏态：浮层显示失败: {error}");
        return false;
    }
    let Some(window) = app.get_webview_window(OVERLAY_LABEL) else {
        return false;
    };
    for delay in ACTIVATE_RETRY_DELAYS_MS {
        if delay > 0 {
            tokio::time::sleep(std::time::Duration::from_millis(delay)).await;
        }
        if crate::ui::foreground::force_foreground(&window) {
            return true;
        }
    }
    // 再兜一次 Tauri 自己的 set_focus（个别 Shell 状态下上面那条被锁挡住）
    let _ = window.set_focus();
    if window.is_focused().unwrap_or(false) {
        return true;
    }
    tracing::warn!(
        target: "overlay",
        "进截屏态：浮层未取得前台焦点，首帧可能要等一次点击才恢复绘制"
    );
    false
}

/// 退出截屏态时把前台还给用户原来的窗口。
///
/// 不还的话，截完图键盘焦点还在那个透明全屏浮层上 —— 用户「打字没反应」，得先点一下窗口。
pub(crate) fn release_foreground(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(OVERLAY_LABEL) {
        crate::ui::foreground::restore_foreground(&window);
    }
}

/// 快捷键线程上的同步前台化：趁「刚收到 OS 输入」的前台锁放行窗口把浮层顶上去。
///
/// `open_capture` 走 async，真正 `force_foreground` 已经跳到别的线程、离按键过去几十毫秒，
/// 前台锁可能重新生效 —— 「按了没有遮罩、点一下才出来」的根因之一。这里在热键回调里
/// 同步做一次「显示 + 复位置顶 + 抢前台」，失败不阻塞（异步路径还有 `activate_overlay` 兜底）。
pub(crate) fn preactivate_overlay(app: &AppHandle) {
    let Some(window) = app.get_webview_window(OVERLAY_LABEL) else {
        // 窗口还没建（冷启动首按）：留给异步路径 ensure + activate 完整建窗
        return;
    };
    if !window.is_visible().unwrap_or(false) {
        let _ = window.show();
        let _ = window.set_skip_taskbar(true);
    }
    let _ = window.set_always_on_top(true);
    crate::ui::foreground::force_foreground(&window);
}

/// Create (or show) the single always-on-top overlay window covering the primary monitor.
#[tauri::command(rename = "overlay:ensure")]
pub async fn overlay_ensure(app: AppHandle) -> Result<(), String> {
    // 渲染进程疑似已挂（白屏）→ 先把窗口放出来，再重载页面。
    // 注意不能早退 —— 早退会让这一次截屏完全没反应（用户得再按一次）。
    //
    // 但「重新露出来」这一步本身会让心跳看起来是过期的：WebView2 在窗口隐藏时会
    // 挂起渲染进程，定时器跟着停。所以先记住它原本是不是藏着，露出来之后给一段
    // 恢复期再判死 —— 否则每次「看门狗收起 → 再按快捷键」都要白重载一次，
    // 而重载期间截屏是空的。
    let was_hidden = app
        .get_webview_window(OVERLAY_LABEL)
        .map(|window| !window.is_visible().unwrap_or(false))
        .unwrap_or(true);
    ensure_overlay_visible(&app)?;
    if was_hidden {
        tokio::time::sleep(std::time::Duration::from_millis(RESUME_GRACE_MS)).await;
    }
    if is_overlay_stale(&app) {
        reload_stale_overlay(&app, "overlay:ensure");
    }
    Ok(())
}

fn is_overlay_stale(app: &AppHandle) -> bool {
    app.try_state::<OverlayHealth>()
        .map(|health| health.is_stale(now_ms()))
        .unwrap_or(false)
}

/// 创建 overlay 窗口：覆盖主显示器、透明、置顶、不进任务栏。
fn build_overlay_window(app: &AppHandle) -> Result<(), String> {
    let monitor = app
        .primary_monitor()
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "no primary monitor".to_string())?;
    let pos = monitor.position();
    let size = monitor.size();

    WebviewWindowBuilder::new(app, OVERLAY_LABEL, WebviewUrl::App(OVERLAY_URL.into()))
        .title("Overlay")
        .decorations(false)
        .transparent(true)
        .always_on_top(true)
        .skip_taskbar(true)
        .resizable(false)
        .maximizable(false)
        .maximized(false)
        .shadow(false)
        .fullscreen(false)
        .focused(false)
        .visible(true)
        .inner_size(size.width as f64, size.height as f64)
        .position(pos.x as f64, pos.y as f64)
        .build()
        .map_err(|e| format!("无法创建 overlay 窗口: {e}"))?;

    if let Some(window) = app.get_webview_window(OVERLAY_LABEL) {
        crate::ui::native_find::disable_on_window(&window);
    }

    // Re-apply physical bounds in case DPI/monitor mapping differed at build time.
    apply_bounds(app)?;
    Ok(())
}

/// 退出截屏态：**不**隐藏窗口，只把交互切回穿透并广播 idle。
///
/// 窗口常驻是本模块的硬约束：hide/show 会让 WebView2 的合成挂起，下次截屏首帧
/// 要等窗口被激活才画出来。DOM 内容由前端 `overlay://conceal` / idle 自行隐藏。
#[tauri::command(rename = "overlay:hide")]
pub async fn overlay_hide(app: AppHandle) -> Result<(), String> {
    if let Some(through) = app.try_state::<ThroughState>() {
        through.set_screenshot_mode(false);
    }
    if let Some(window) = app.get_webview_window(OVERLAY_LABEL) {
        let _ = window.set_ignore_cursor_events(true);
        let _ = window.set_always_on_top(true);
        unbind_escape(&app);
        tracing::info!(
            target: "overlay",
            "overlay: 回到 idle —— 点击穿透已恢复，窗口保留（visible={:?}）",
            window.is_visible().unwrap_or(false)
        );
    }
    release_foreground(&app);
    emit_mode(&app, OverlayMode::Idle);
    Ok(())
}

/// 真正隐藏浮层窗口（只在渲染进程异常 / 应用退出这类兜底路径使用）。
#[tauri::command(rename = "overlay:park")]
pub async fn overlay_park(app: AppHandle) -> Result<(), String> {
    if let Some(through) = app.try_state::<ThroughState>() {
        through.set_screenshot_mode(false);
    }
    if let Some(window) = app.get_webview_window(OVERLAY_LABEL) {
        let _ = window.hide();
        unbind_escape(&app);
        tracing::info!(
            target: "overlay",
            "overlay: 浮层已隐藏（visible={:?}），不再吃点击",
            window.is_visible().unwrap_or(false)
        );
    }
    release_foreground(&app);
    emit_mode(&app, OverlayMode::Idle);
    Ok(())
}

/// Switch overlay interaction mode (`idle` | `screenshot`).
#[tauri::command(rename = "overlay:update-mode")]
pub async fn overlay_update_mode(app: AppHandle, mode: String) -> Result<(), String> {
    let parsed = match mode.as_str() {
        "idle" => OverlayMode::Idle,
        "screenshot" => OverlayMode::Screenshot,
        other => return Err(format!("unknown overlay mode: {other}")),
    };

    if let Some(through) = app.try_state::<ThroughState>() {
        through.set_screenshot_mode(matches!(parsed, OverlayMode::Screenshot));
    }

    if matches!(parsed, OverlayMode::Screenshot) {
        // 先让 ensure 按旧心跳判断要不要重载：页面已经挂了就别直接摆出来
        overlay_ensure(app.clone()).await?;
        // 再写一次基线：页面还没来得及 ping 时 `last == 0`，而 `is_stale` 把
        // 「从未心跳」判为健康 —— 那样「进了态但前端根本没起来」就永远不会被
        // 点击穿透 / 看门狗兜住。基线之后 30s 没 ping 即判死。
        if let Some(health) = app.try_state::<OverlayHealth>() {
            health.mark_ping(now_ms());
        }
        // 抓帧已经结束，这里再前台化：`force_foreground` 同时会重放置顶，
        // 免得任务栏在这中间把自己又抬上来（贴底的工具栏就会跑到它后面）
        activate_overlay(&app).await;
        if let Some(window) = app.get_webview_window(OVERLAY_LABEL) {
            let _ = window.set_ignore_cursor_events(false);
        }
        // 任务栏同样是 topmost，谁最后 SetWindowPos 谁在上：延迟重抬一次，
        // 盖住任务栏在抓帧/前台化间隙把自己又抬上来的竞态。只抬 z 序、不碰前台，
        // 避免打断用户已经开始的第一下框选。
        let reassert_app = app.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(120)).await;
            if let Some(window) = reassert_app.get_webview_window(OVERLAY_LABEL) {
                crate::ui::foreground::reassert_topmost(&window);
            }
        });
    } else {
        if let Some(window) = app.get_webview_window(OVERLAY_LABEL) {
            // idle：窗口常驻但不吃指针，立刻切回穿透（不靠 50ms 的轮询窗口）
            let _ = window.set_ignore_cursor_events(true);
        }
        // 退出截屏：先把前台还给用户原来的窗口，再把焦点交出去
        release_foreground(&app);
    }

    if escape_should_bind(parsed) {
        bind_escape(&app);
    } else {
        unbind_escape(&app);
    }

    emit_mode(&app, parsed);
    Ok(())
}

/// overlay 页面心跳：宿主据此判断渲染进程是否还活着。
#[tauri::command(rename = "overlay:ping")]
pub async fn overlay_ping(health: State<'_, OverlayHealth>) -> Result<(), String> {
    health.mark_ping(now_ms());
    Ok(())
}

/// 读取当前浮层模式：页面（重新）加载后主动同步一次，不只依赖事件（事件可能落在旧页面上）。
#[tauri::command(rename = "overlay:read-mode")]
pub async fn overlay_read_mode(through: State<'_, ThroughState>) -> Result<OverlayMode, String> {
    Ok(if through.is_screenshot_mode() {
        OverlayMode::Screenshot
    } else {
        OverlayMode::Idle
    })
}

/// Ensure overlay is visible and queue a panel mount (survives cold-start race).
/// 冷启动：只写 pending（前端 take-pending）；热路径：只 emit（前端已 listen）。
#[tauri::command(rename = "overlay:mount")]
pub async fn overlay_mount(
    app: AppHandle,
    payload: OverlayMountPayload,
    pending: State<'_, OverlayPending>,
) -> Result<(), String> {
    let existed = app.get_webview_window(OVERLAY_LABEL).is_some();
    {
        let mut unmount_guard = pending.unmount.lock().await;
        if unmount_guard
            .as_ref()
            .is_some_and(|p| p.magnetic_tile_id == payload.magnetic_tile_id)
        {
            *unmount_guard = None;
        }
    }
    overlay_ensure(app.clone()).await?;
    if existed {
        emit_mount(&app, &payload);
    } else {
        let mut guard = pending.mount.lock().await;
        *guard = Some(payload);
    }
    Ok(())
}

/// Remove a tile by magneticTileID.
#[tauri::command(rename = "overlay:unmount")]
pub async fn overlay_unmount(
    app: AppHandle,
    payload: OverlayUnmountPayload,
    pending: State<'_, OverlayPending>,
) -> Result<(), String> {
    let existed = app.get_webview_window(OVERLAY_LABEL).is_some();
    {
        let mut mount_guard = pending.mount.lock().await;
        if mount_guard
            .as_ref()
            .is_some_and(|p| p.magnetic_tile_id == payload.magnetic_tile_id)
        {
            *mount_guard = None;
        }
    }
    if existed {
        emit_unmount(&app, &payload);
    } else {
        let mut unmount_guard = pending.unmount.lock().await;
        *unmount_guard = Some(payload);
    }
    Ok(())
}

/// Consume queued mount payload (called by overlay shell on boot).
#[tauri::command(rename = "overlay:take-pending")]
pub async fn overlay_take_pending(
    pending: State<'_, OverlayPending>,
) -> Result<Option<OverlayMountPayload>, String> {
    let mut guard = pending.mount.lock().await;
    Ok(guard.take())
}

/// Consume queued unmount payload (called by overlay shell on boot).
#[tauri::command(rename = "overlay:take-pending-unmount")]
pub async fn overlay_take_pending_unmount(
    pending: State<'_, OverlayPending>,
) -> Result<Option<OverlayUnmountPayload>, String> {
    let mut guard = pending.unmount.lock().await;
    Ok(guard.take())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn escape_binds_only_in_screenshot_mode() {
        assert!(escape_should_bind(OverlayMode::Screenshot));
        assert!(!escape_should_bind(OverlayMode::Idle));
    }

    /// 结构防线：每条退出截屏态的路径都必须注销 Esc。
    /// 新增退出路径却忘了 unbind，别的应用的 Esc 会被长期占着（用户点哪都没反应）。
    #[test]
    fn every_exit_path_unbinds_escape() {
        let source = include_str!("command.rs");
        // 用 concat 拼出模式串，避免把本测试自身的字面量也数进去
        let pattern = concat!("unbind_escape", "(&app);");
        let calls = source.matches(pattern).count();
        assert!(
            calls >= 3,
            "overlay_hide / overlay_park / update_mode 的非截屏分支都要注销 Esc，实际 {calls} 处"
        );
    }
}
