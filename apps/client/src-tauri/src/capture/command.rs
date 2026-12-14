use std::collections::HashSet;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant, SystemTime};

use cogito_core::asset::Service as AssetService;
use cogito_database::Storage;
use cogito_database::entity::asset::{Read, ReadP, Remove, RemoveP};
use image::ImageReader;
use serde::{Deserialize, Serialize};
use serde_json::json;
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::sync::oneshot;

use crate::capture::region::{OverlayFrame, find_overlay_regions, find_overlay_work_area};
use crate::capture::schema::{CaptureRect, CaptureRegion, ScreenshotResult};
use crate::capture::state::{CaptureHandshake, CapturePending};
use crate::overlay::command::{OVERLAY_LABEL, overlay_ensure, overlay_update_mode};
use crate::through::ThroughState;
use crate::utils::capture_retention::{
    ORPHAN_PROTECT_MS, PruneResult, RetentionPolicy, find_captures_dir, find_prune_ids,
    find_screenshots_dir, parse_candidate, prune_orphans, remove_managed_files,
};
use crate::utils::clock::now_ms;
use crate::utils::ipc;

/// 等前端把 DOM 藏好的上限；超时继续（低配机上 2×rAF + IPC 可能更慢）
const CONCEAL_TIMEOUT_MS: u64 = 120;
/// 等前端把冻结帧画上屏的上限；超时也 reveal（不能因为一次握手失败卡死截屏）。
/// 800ms 而不是 400ms：加载期已经用冻结帧铺底（`CaptureLoadingMask`），超时不会露出实时桌面，
/// 放宽只是让低配机上的真首帧有机会被等到。
const READY_TIMEOUT_MS: u64 = 800;

/// 抓屏文件名序号：同一毫秒内的两次抓屏不会互相覆盖
static SCREENSHOT_SEQ: AtomicU64 = AtomicU64::new(0);

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PruneParams {
    pub policies: Vec<RetentionPolicy>,
}

/// 只读图片头获取宽高，避免整图 decode
fn build_screenshot_result(path: &str, scale_factor: f32) -> Result<ScreenshotResult, String> {
    let reader = ImageReader::open(Path::new(path))
        .map_err(|e| format!("[capture:screenshot] 打开截图失败 ({path}): {e}"))?
        .with_guessed_format()
        .map_err(|e| format!("[capture:screenshot] 识别截图格式失败 ({path}): {e}"))?;
    let (width, height) = reader
        .into_dimensions()
        .map_err(|e| format!("[capture:screenshot] 读取截图尺寸失败 ({path}): {e}"))?;
    Ok(ScreenshotResult {
        path: path.to_string(),
        width,
        height,
        scale_factor,
        regions: Vec::new(),
    })
}

fn screenshot_from_ipc_data(path: String, data: &serde_json::Value) -> Option<ScreenshotResult> {
    let width = data
        .get("width")
        .and_then(|v| v.as_u64())
        .map(|v| v as u32)?;
    let height = data
        .get("height")
        .and_then(|v| v.as_u64())
        .map(|v| v as u32)?;
    Some(ScreenshotResult {
        path,
        width,
        height,
        scale_factor: 1.0,
        regions: Vec::new(),
    })
}

/// 截图目标文件。
///
/// corex 的 `capture.screenshot.to` 必须是**文件路径**（靠扩展名推断图片格式）：
/// 传目录会直接执行失败（`保存截图失败: The image format could not be determined`）。
fn build_screenshot_target(data_dir: &Path, now: i64) -> std::path::PathBuf {
    let seq = SCREENSHOT_SEQ.fetch_add(1, Ordering::Relaxed);
    data_dir.join(format!("screenshot-{now}-{seq}.png"))
}

/// 经 corex IPC 截主屏并落盘 PNG（单路径；尺寸优先用 IPC data）
async fn grab_screenshot(app: &AppHandle) -> Result<ScreenshotResult, String> {
    let data_dir = app
        .path()
        .app_local_data_dir()
        .map_err(|e| format!("[capture:screenshot] 获取数据目录失败: {e}"))?
        .join("screenshots");
    std::fs::create_dir_all(&data_dir).map_err(|e| {
        format!(
            "[capture:screenshot] 创建截图目录失败 ({}): {e}",
            data_dir.display()
        )
    })?;

    let target = build_screenshot_target(&data_dir, now_ms());
    let target_str = target.to_string_lossy().into_owned();
    let target_for_err = target_str.clone();

    let resp = tokio::task::spawn_blocking(move || {
        ipc::invoke_with(
            "capture",
            Some("screenshot"),
            json!({ "to": target_str, "format": "png" }),
        )
    })
    .await
    .map_err(|e| format!("[capture:screenshot] IPC 线程异常: {e}"))??;

    if !resp.ok {
        return Err(resp
            .error
            .unwrap_or_else(|| "[capture:screenshot] 截图失败".to_string()));
    }
    let path = match resp.path {
        Some(path) => path,
        // 目标路径是本端给定的，不回传时直接沿用，避免「写成功却报没路径」
        None => target_for_err,
    };

    if let Some(data) = resp.data.as_ref() {
        if let Some(result) = screenshot_from_ipc_data(path.clone(), data) {
            return Ok(result);
        }
    }

    tokio::task::spawn_blocking(move || build_screenshot_result(&path, 1.0))
        .await
        .map_err(|e| format!("[capture:screenshot] 截图处理线程异常: {e}"))?
}

/// 不 hide 窗口：壳保持**真**透明显示，仅把内容 visibility:hidden，避免磁贴/截图 UI 进位图。
/// 前提：overlay 不得套 mica/acrylic（见前端 `appearance.syncNativeWindow`）；否则毛玻璃仍会进位图。
///
/// 有可见内容、或已经处于截屏态时都需要 conceal（后者是为了不把上一次的截屏 UI 拍进新图），
/// 并用「前端 DOM 隐藏确认」握手替代固定 sleep。
async fn conceal_overlay_visuals(app: &AppHandle) -> bool {
    let Some(window) = app.get_webview_window(OVERLAY_LABEL) else {
        return false;
    };
    if !window.is_visible().unwrap_or(false) {
        return false;
    }
    let has_content = app
        .try_state::<CaptureHandshake>()
        .map(|state| state.has_content())
        .unwrap_or(false);
    let in_screenshot = app
        .try_state::<ThroughState>()
        .map(|state| state.is_screenshot_mode())
        .unwrap_or(false);
    if !has_content && !in_screenshot {
        return false;
    }
    let Some(handshake) = app.try_state::<CaptureHandshake>() else {
        return false;
    };

    let (tx, rx) = oneshot::channel();
    handshake.arm_concealed(tx).await;
    let _ = app.emit("overlay://conceal", ());
    // 等待前端 DOM 隐藏确认；超时兜底（渲染进程异常时不至于卡死）
    let _ = tokio::time::timeout(Duration::from_millis(CONCEAL_TIMEOUT_MS), rx).await;
    true
}

fn reveal_overlay_visuals(app: &AppHandle) {
    let _ = app.emit("overlay://reveal", ());
}

/// 长截屏单帧抓取前：无条件藏 overlay DOM（冻结帧 / 底部控制条），等前端 ack 后返回。
///
/// 与 `conceal_overlay_visuals` 的区别：采集态下 `ThroughState.screenshot_mode` 已是 false、
/// 也没有磁贴内容，普通 conceal 会因「无内容且非截屏态」直接跳过 —— 但采集态的控制条
/// 仍会进位图。这里不做内容判断，直接走握手。
async fn conceal_overlay_for_long_frame(app: &AppHandle) {
    let Some(handshake) = app.try_state::<CaptureHandshake>() else {
        return;
    };
    let (tx, rx) = oneshot::channel();
    handshake.arm_concealed(tx).await;
    let _ = app.emit("overlay://conceal", ());
    let _ = tokio::time::timeout(Duration::from_millis(CONCEAL_TIMEOUT_MS), rx).await;
}

/// 挂上「冻结帧已上屏」的握手；返回 None 表示状态不可用（直接跳过等待）。
async fn arm_ready(app: &AppHandle) -> Option<oneshot::Receiver<()>> {
    let handshake = app.try_state::<CaptureHandshake>()?;
    let (tx, rx) = oneshot::channel();
    handshake.arm_ready(tx).await;
    Some(rx)
}

/// 等前端首帧；超时也继续，绝不能因为握手失败把截屏卡死。
///
/// 两种结果都留痕：握手成功说明「reveal 晚于冻结帧」，超时说明这条慢机上
/// 靠的是加载期冻结帧兜底 —— 排查「截屏瞬间闪桌面」时先看这一行。
///
/// 返回值就是这个「首帧上来了没有」：`false` 时调用方再抢一次前台做自愈
/// （首帧是靠 rAF 发的，页面停在 hidden 就永远等不到）。
async fn wait_ready(ready: Option<oneshot::Receiver<()>>) -> bool {
    let Some(rx) = ready else {
        // 重新截图路径不挂握手：没有可等的，按「已就绪」处理
        return true;
    };
    let started = Instant::now();
    match tokio::time::timeout(Duration::from_millis(READY_TIMEOUT_MS), rx).await {
        Ok(Ok(())) => {
            tracing::info!(
                target: "capture",
                "首帧 ack {}ms（reveal 在首帧之后）",
                started.elapsed().as_millis()
            );
            true
        }
        _ => {
            tracing::warn!(
                target: "capture",
                "首帧 ack 超时（上限 {READY_TIMEOUT_MS}ms），按加载期冻结帧 reveal"
            );
            false
        }
    }
}

/// 一次完整抓屏：
/// 摆好浮层 → conceal（藏旧 UI）→ 枚举选区窗口 → 抓帧 → **发布 pending** → 切截屏态 → 等首帧 → reveal。
///
/// 顺序是硬约束：`find_overlay_regions` 需要浮层自己的 hwnd 与 scale factor；
/// conceal 必须在浮层**可见之后**（隐藏态页面不跑 rAF，确认不了）；
/// reveal 必须晚于前端把冻结帧画上屏，否则会露出实时桌面。
///
/// `publish`：能拿到 `CapturePending` 时，帧必须在**切模式之前**写进去 ——
/// 前端一收到 `overlay://mode: screenshot` 就会挂载截屏 UI 并立刻 `capture:take-pending`，
/// 晚一步就取到空值，表现为「未找到预截图」，且这次 ready 握手必然超时。
///
/// `await_first_frame`：重新截图时前端仍挂载着（loading 蒙版已不透明），
/// 不能等它回报 ready —— 那要等本次调用返回之后才会发生，会白等一个超时。
async fn capture_once(
    app: &AppHandle,
    await_first_frame: bool,
    publish: Option<&CapturePending>,
) -> Result<ScreenshotResult, String> {
    // 先摆好浮层再 conceal：窗口若被 `overlay:park` 真隐藏过，隐藏态下 conceal 根本
    // 确认不了（页面 rAF 不跑），先 conceal 再 show 会把上一次的磁贴拍进新图。
    overlay_ensure(app.clone()).await?;
    let concealed = conceal_overlay_visuals(app).await;

    let regions = find_overlay_regions(app);
    let mut shot = match grab_screenshot(app).await {
        Ok(shot) => shot,
        Err(error) => {
            if concealed {
                reveal_overlay_visuals(app);
            }
            return Err(error);
        }
    };
    shot.regions = regions;

    if let Some(pending) = publish {
        *pending.screenshot.lock().await = Some(shot.clone());
    }

    // 先挂 ready 再切模式：前端可能在 emit 返回前就回报
    let ready = if await_first_frame {
        arm_ready(app).await
    } else {
        None
    };
    let mode = overlay_update_mode(app.clone(), "screenshot".into()).await;
    let acked = wait_ready(ready).await;
    if !acked {
        // 首帧迟迟不上来 = 页面没在画，最可能是浮层没拿到前台（合成停着）。
        // 再抢一次前台：拿到激活后 rAF 恢复，遮罩与窗口吸附才会出来。
        if crate::overlay::command::activate_overlay(app).await {
            tracing::info!(target: "capture", "首帧自愈：第二次前台化成功");
        } else {
            tracing::warn!(
                target: "capture",
                "首帧自愈失败：浮层仍未取得前台，需要用户点一下窗口"
            );
        }
    }
    // 无论切模式是否成功都要撤掉 conceal，否则浮层会一直是隐藏态
    reveal_overlay_visuals(app);

    if let Err(error) = mode {
        // 切态失败：把刚发布的帧收回去，避免下一次打开拿到一张过期的截图
        if let Some(pending) = publish {
            *pending.screenshot.lock().await = None;
        }
        return Err(error);
    }
    Ok(shot)
}

/// 截取主显示器（corex PNG），返回路径与尺寸
#[tauri::command(rename = "capture:screenshot")]
pub async fn capture_screenshot(app: AppHandle) -> Result<ScreenshotResult, String> {
    overlay_ensure(app.clone()).await?;
    let concealed = conceal_overlay_visuals(&app).await;
    let regions = find_overlay_regions(&app);
    let result = grab_screenshot(&app).await;
    if concealed {
        reveal_overlay_visuals(&app);
    }
    result.map(|mut shot| {
        shot.regions = regions;
        shot
    })
}

/// `capture:open` 的实体：Tauri 命令与全局热键（`capture::hotkey`）共用。
///
/// 热键路径不经过任何 webview，所以这里必须自己从 `AppHandle` 取 state。
pub(crate) async fn open_capture(app: &AppHandle) -> Result<(), String> {
    let pending = app.state::<CapturePending>();
    // 截屏态里再按热键：已挂载的截屏 UI 不会重新取 pending（否则会丢掉正在做的标注），
    // 直接短路 —— 不重抓、不 conceal/reveal、不空等首帧握手（旧实现会白等 400ms 并闪一下）。
    let already_in_capture = app
        .try_state::<ThroughState>()
        .map(|through| through.is_screenshot_mode())
        .unwrap_or(false);
    if already_in_capture {
        tracing::debug!(target: "capture", "capture:open 命中截屏态，忽略本次触发");
        return Ok(());
    }
    // 单飞：连按快捷键只抓一次（否则 pending 被覆盖、还可能把遮罩自己拍进去）。
    // guard 在函数退出（含 future 被丢弃）时复位闸门，不会再出现「按一次再也起不来」。
    let Some(_guard) = pending.begin() else {
        return Ok(());
    };
    // 帧在 capture_once 内、切模式之前就写进 pending：前端拿到模式事件立刻能取到
    capture_once(app, true, Some(&pending)).await.map(|_| ())
}

/// 先截图再进入 screenshot 模式，避免空层等待。overlay 窗口保持显示。
#[tauri::command(rename = "capture:open")]
pub async fn capture_open(app: AppHandle) -> Result<(), String> {
    open_capture(&app).await
}

/// 演练：等价于「按一次截屏热键」—— 走 `open_capture` 全链路（单飞闸门 / conceal /
/// 抓帧 / 枚举候选 / 等首帧 / reveal）。只在 debug 构建里存在。
///
/// - `COGITO_DEV_CAPTURE_MS=<毫秒>`：到点触发；
/// - `COGITO_DEV_CAPTURE_REPEAT=<n>`：同时再并发 n 次（模拟连按，验证闸门只出一张图），
///   并在 400ms 后再按一次（模拟「截屏态里再按」的短路）。
#[cfg(debug_assertions)]
pub fn spawn_dev_capture(app: AppHandle) {
    let Some(ms) = std::env::var("COGITO_DEV_CAPTURE_MS")
        .ok()
        .and_then(|raw| raw.trim().parse::<u64>().ok())
    else {
        return;
    };
    let repeat = std::env::var("COGITO_DEV_CAPTURE_REPEAT")
        .ok()
        .and_then(|raw| raw.trim().parse::<usize>().ok())
        .unwrap_or(0);

    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_millis(ms)).await;
        tracing::warn!(target: "capture", "演练：开始截屏（等价于按一次热键）");
        let started = Instant::now();

        let mut handles = Vec::with_capacity(repeat + 1);
        for index in 0..=repeat {
            let handle = app.clone();
            handles.push(tauri::async_runtime::spawn(async move {
                (index, open_capture(&handle).await)
            }));
        }
        for handle in handles {
            match handle.await {
                Ok((index, Ok(()))) => {
                    tracing::info!(target: "capture", "演练：第 {index} 次 open_capture 返回 Ok")
                }
                Ok((index, Err(error))) => {
                    tracing::error!(target: "capture", "演练：第 {index} 次 open_capture 失败: {error}")
                }
                Err(error) => tracing::error!(target: "capture", "演练：触发任务异常: {error}"),
            }
        }
        tracing::info!(
            target: "capture",
            "演练：{} 次触发合计耗时 {}ms",
            repeat + 1,
            started.elapsed().as_millis()
        );

        // 截屏态里再按一次：应当短路（不重抓帧、不闪桌面、不白等首帧）
        tokio::time::sleep(Duration::from_millis(400)).await;
        match open_capture(&app).await {
            Ok(()) => tracing::info!(target: "capture", "演练：截屏态内再按一次，已短路"),
            Err(error) => tracing::error!(target: "capture", "演练：截屏态内再按失败: {error}"),
        }
    });
}

/// 重新截图：整体重来一遍，新帧直接返回（前端重置标注后重新载入）。
#[tauri::command(rename = "capture:refresh")]
pub async fn capture_refresh(
    app: AppHandle,
    pending: State<'_, CapturePending>,
) -> Result<ScreenshotResult, String> {
    // guard 在函数退出（含 future 被丢弃）时复位闸门
    let Some(_guard) = pending.begin() else {
        return Err("[capture:refresh] 上一次截屏还没结束".to_string());
    };
    // 重拍由调用方直接拿返回值，不再经过 pending
    capture_once(&app, false, None).await
}

/// 消费 capture:open 预截结果（一次性 take）
#[tauri::command(rename = "capture:take-pending")]
pub async fn capture_take_pending(
    pending: State<'_, CapturePending>,
) -> Result<Option<ScreenshotResult>, String> {
    let mut guard = pending.screenshot.lock().await;
    Ok(guard.take())
}

/// 退出 screenshot：清空 pending 并回 idle
#[tauri::command(rename = "capture:close")]
pub async fn capture_close(
    app: AppHandle,
    pending: State<'_, CapturePending>,
) -> Result<(), String> {
    {
        let mut guard = pending.screenshot.lock().await;
        *guard = None;
    }
    overlay_update_mode(app, "idle".into()).await
}

/// overlay 前端在内容（磁贴/贴图）变化时上报，供截屏前判断是否要 conceal。
#[tauri::command(rename = "overlay:report-content")]
pub async fn overlay_report_content(app: AppHandle, has_content: bool) -> Result<(), String> {
    if let Some(state) = app.try_state::<CaptureHandshake>() {
        state.set_has_content(has_content);
    }
    Ok(())
}

/// overlay 前端 conceal DOM 隐藏完成后的确认；宿主据此继续截屏（替代固定 sleep）。
#[tauri::command(rename = "overlay:concealed")]
pub async fn overlay_concealed(app: AppHandle) -> Result<(), String> {
    if let Some(state) = app.try_state::<CaptureHandshake>() {
        if let Some(tx) = state.take_concealed().await {
            let _ = tx.send(());
        }
    }
    Ok(())
}

/// 截屏浮层的冻结帧已画上屏；宿主收到后才 reveal（撤掉 conceal），避免露出实时桌面。
#[tauri::command(rename = "capture:ready")]
pub async fn capture_ready(app: AppHandle) -> Result<(), String> {
    if let Some(state) = app.try_state::<CaptureHandshake>() {
        if let Some(tx) = state.take_ready().await {
            let _ = tx.send(());
        }
    }
    Ok(())
}

/// 光标在 overlay 局部逻辑像素里的位置
#[derive(Debug, Serialize)]
pub struct CursorPoint {
    pub x: f64,
    pub y: f64,
}

/// 读光标位置（overlay 局部逻辑像素）。
///
/// 用途：进入截屏态后前端按这个点种一次悬停 —— 选区吸附框只由 mousemove 驱动，
/// 用户按完热键不动鼠标就一直是空遮罩，看起来像「点一下才出来」。
#[tauri::command(rename = "capture:cursor")]
pub async fn capture_cursor(app: AppHandle) -> Result<Option<CursorPoint>, String> {
    let Some(frame) = OverlayFrame::find(&app) else {
        return Ok(None);
    };
    let Some((px, py)) = crate::through::cursor::get_cursor_position() else {
        return Ok(None);
    };
    let (x, y) = frame.to_logical(px, py);
    Ok(Some(CursorPoint { x, y }))
}

/// 读可用矩形（overlay 局部逻辑像素，扣掉任务栏）。
///
/// 用途：工具栏避让任务栏。浮层铺满**整屏**（含任务栏那条），所以整屏选区时
/// 工具栏贴底就会被任务栏压住 —— 前端不能拿 `innerHeight` 当边界。
/// 读不到（多屏切换瞬间 / 窗口还没建）返回 None，前端退回整屏。
#[tauri::command(rename = "capture:viewport")]
pub async fn capture_viewport(app: AppHandle) -> Result<Option<CaptureRect>, String> {
    Ok(find_overlay_work_area(&app))
}

/// 选择器元素级探测的入参（overlay 局部逻辑像素）
#[derive(Debug, Deserialize)]
pub struct ElementParams {
    pub x: f64,
    pub y: f64,
}

/// 取字入参：原图路径 + 可选裁剪（物理像素）
#[derive(Debug, Deserialize)]
pub struct OcrParams {
    pub path: String,
    #[serde(default)]
    pub crop: Option<OcrCrop>,
    /// 识别语言；corex 侧可选参数，不传用默认
    #[serde(default)]
    pub language: Option<String>,
}

#[derive(Debug, Deserialize, Clone, Copy)]
pub struct OcrCrop {
    pub x: i64,
    pub y: i64,
    pub width: i64,
    pub height: i64,
}

#[derive(Debug, Serialize, Clone)]
pub struct OcrBlock {
    pub text: String,
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Debug, Serialize)]
pub struct OcrResult {
    pub text: String,
    pub blocks: Vec<OcrBlock>,
}

/// 把物理像素裁剪区域另存为 PNG；坐标先夹到图像范围内（crop_imm 越界会 panic）。
/// 落盘到 `<appLocalData>/captures/<prefix>-<毫秒>-<序号>.png`，OCR 与长截屏共用。
fn crop_to_file(
    app: &AppHandle,
    source: &str,
    crop: &OcrCrop,
    prefix: &str,
) -> Result<String, String> {
    let image = ImageReader::open(Path::new(source))
        .map_err(|e| format!("[{prefix}] 打开原图失败 ({source}): {e}"))?
        .with_guessed_format()
        .map_err(|e| format!("[{prefix}] 识别原图格式失败 ({source}): {e}"))?
        .decode()
        .map_err(|e| format!("[{prefix}] 解码原图失败 ({source}): {e}"))?;

    let full_w = i64::from(image.width());
    let full_h = i64::from(image.height());
    let x = crop.x.clamp(0, full_w);
    let y = crop.y.clamp(0, full_h);
    let width = crop.width.clamp(0, full_w - x);
    let height = crop.height.clamp(0, full_h - y);
    if width < 1 || height < 1 {
        return Err(format!("[{prefix}] 选区为空"));
    }

    let dir = app
        .path()
        .app_local_data_dir()
        .map_err(|e| format!("[{prefix}] 获取数据目录失败: {e}"))?
        .join("captures");
    std::fs::create_dir_all(&dir)
        .map_err(|e| format!("[{prefix}] 创建目录失败 ({}): {e}", dir.display()))?;
    let seq = SCREENSHOT_SEQ.fetch_add(1, Ordering::Relaxed);
    let target = dir.join(format!("{prefix}-{}-{seq}.png", now_ms()));

    image
        .crop_imm(x as u32, y as u32, width as u32, height as u32)
        .save(&target)
        .map_err(|e| format!("[{prefix}] 保存裁剪图失败 ({}): {e}", target.display()))?;
    Ok(target.to_string_lossy().into_owned())
}

fn crop_to_temp(app: &AppHandle, source: &str, crop: &OcrCrop) -> Result<String, String> {
    crop_to_file(app, source, crop, "ocr")
}

/// 尽力从一行 OCR 结果里取出坐标框：兼容 `bbox`/`box` 数组（[x,y,w,h]）、
/// `position`/`rect` 对象（x/y/width/height 或 left/top/w/h）、以及平铺的 x/y/w/h 字段。
fn find_block_coords(row: &serde_json::Value) -> Option<(f64, f64, f64, f64)> {
    for key in ["bbox", "box", "position", "rect"] {
        let Some(value) = row.get(key) else {
            continue;
        };
        if let Some(arr) = value.as_array() {
            if arr.len() == 4 {
                let nums: Vec<f64> = arr.iter().filter_map(|item| item.as_f64()).collect();
                if nums.len() == 4 {
                    return Some((nums[0], nums[1], nums[2], nums[3]));
                }
            }
        }
        if let Some(obj) = value.as_object() {
            let x = obj
                .get("x")
                .or_else(|| obj.get("left"))
                .and_then(|v| v.as_f64())
                .unwrap_or(0.0);
            let y = obj
                .get("y")
                .or_else(|| obj.get("top"))
                .and_then(|v| v.as_f64())
                .unwrap_or(0.0);
            let w = obj
                .get("width")
                .or_else(|| obj.get("w"))
                .and_then(|v| v.as_f64())
                .unwrap_or(0.0);
            let h = obj
                .get("height")
                .or_else(|| obj.get("h"))
                .and_then(|v| v.as_f64())
                .unwrap_or(0.0);
            if w > 0.0 || h > 0.0 {
                return Some((x, y, w, h));
            }
        }
    }
    let x = row.get("x").and_then(|v| v.as_f64()).unwrap_or(0.0);
    let y = row.get("y").and_then(|v| v.as_f64()).unwrap_or(0.0);
    let w = row
        .get("width")
        .or_else(|| row.get("w"))
        .and_then(|v| v.as_f64())
        .unwrap_or(0.0);
    let h = row
        .get("height")
        .or_else(|| row.get("h"))
        .and_then(|v| v.as_f64())
        .unwrap_or(0.0);
    if w > 0.0 || h > 0.0 {
        Some((x, y, w, h))
    } else {
        None
    }
}

fn extract_block(row: &serde_json::Value, offset_x: f64, offset_y: f64) -> Option<OcrBlock> {
    let text = row
        .get("text")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let coords = find_block_coords(row);
    if text.trim().is_empty() && coords.is_none() {
        return None;
    }
    let (x, y, width, height) = coords.unwrap_or((0.0, 0.0, 0.0, 0.0));
    Some(OcrBlock {
        text,
        x: x + offset_x,
        y: y + offset_y,
        width,
        height,
    })
}

/// 从 daemon 返回里尽力取出文本与带坐标的块；坐标统一换算到**整张原图**的物理像素。
fn parse_ocr_result(data: &serde_json::Value, offset_x: f64, offset_y: f64) -> OcrResult {
    let mut text = String::new();
    if let Some(raw) = data.as_str() {
        text = raw.to_string();
    } else {
        for key in ["text", "content", "result"] {
            if let Some(raw) = data.get(key).and_then(|v| v.as_str()) {
                text = raw.to_string();
                break;
            }
        }
    }

    let mut blocks: Vec<OcrBlock> = Vec::new();
    for key in ["lines", "blocks", "items"] {
        if let Some(rows) = data.get(key).and_then(|v| v.as_array()) {
            for row in rows {
                if let Some(block) = extract_block(row, offset_x, offset_y) {
                    blocks.push(block);
                }
            }
        }
    }

    if text.trim().is_empty() && !blocks.is_empty() {
        text = blocks
            .iter()
            .map(|block| block.text.as_str())
            .collect::<Vec<_>>()
            .join("\n");
    }
    OcrResult { text, blocks }
}

/// 取字：选区裁剪 → corex `capture.ocr` → 文本
#[tauri::command(rename = "capture:ocr")]
pub async fn capture_ocr(app: AppHandle, params: OcrParams) -> Result<OcrResult, String> {
    // 裁剪后识别，daemon 返回的坐标是相对裁剪图的，这里记下偏移，解析时加回整图坐标
    let offset = params
        .crop
        .map(|crop| (crop.x as f64, crop.y as f64))
        .unwrap_or((0.0, 0.0));

    let file = match params.crop.clone() {
        // 解码/裁剪整张 4K PNG 是重活，别占着 async 线程
        Some(crop) => {
            let app = app.clone();
            let source = params.path.clone();
            tokio::task::spawn_blocking(move || crop_to_temp(&app, &source, &crop))
                .await
                .map_err(|e| format!("[capture:ocr] 裁剪线程异常: {e}"))??
        }
        None => params.path.clone(),
    };

    let mut payload = json!({ "file": file });
    if let Some(language) = params.language.as_ref().filter(|text| !text.is_empty()) {
        payload["language"] = json!(language);
    }

    let resp =
        tokio::task::spawn_blocking(move || ipc::invoke_with("capture", Some("ocr"), payload))
            .await
            .map_err(|e| format!("[capture:ocr] IPC 线程异常: {e}"))??;

    if !resp.ok {
        return Err(resp
            .error
            .unwrap_or_else(|| "[capture:ocr] 识别失败".to_string()));
    }
    let data = resp.data.unwrap_or(serde_json::Value::Null);
    if let Ok(raw) = serde_json::to_string(&data) {
        tracing::debug!(target: "capture", "corex OCR 原始返回: {raw}");
    }
    Ok(parse_ocr_result(&data, offset.0, offset.1))
}

/// 长截屏单帧入参：物理像素裁剪矩形（相对整屏截图）
#[derive(Debug, Deserialize)]
pub struct LongFrameParams {
    pub rect: OcrCrop,
}

/// 长截屏：抓当前主屏并裁出指定区域，返回该帧路径。
#[tauri::command(rename = "capture:longFrame")]
pub async fn capture_long_frame(
    app: AppHandle,
    params: LongFrameParams,
) -> Result<ScreenshotResult, String> {
    // 先把 overlay DOM（含底部控制条）藏起来再抓，避免把浮层本身拍进帧里；
    // 抓完（无论成败）立即 reveal，否则采集态的控制条会一直消失。
    conceal_overlay_for_long_frame(&app).await;
    let shot = grab_screenshot(&app).await;
    reveal_overlay_visuals(&app);
    let shot = shot?;

    let app_for_crop = app.clone();
    let target = tokio::task::spawn_blocking(move || {
        crop_to_file(&app_for_crop, &shot.path, &params.rect, "long-frame")
    })
    .await
    .map_err(|e| format!("[capture:longFrame] 裁剪线程异常: {e}"))??;
    tokio::task::spawn_blocking(move || build_screenshot_result(&target, shot.scale_factor))
        .await
        .map_err(|e| format!("[capture:longFrame] 读取尺寸异常: {e}"))?
}

/// 长截屏拼接入参
#[derive(Debug, Deserialize)]
pub struct StitchParams {
    pub frames: Vec<String>,
    /// 手动指定相邻帧重叠像素；None 自动检测
    #[serde(default)]
    pub overlap: Option<u32>,
    /// 自动检测时允许的最大重叠（像素）
    #[serde(default)]
    pub max_overlap: Option<u32>,
}

/// 长截屏：多帧纵向拼接，结果写入 `<appLocalData>/screenshots/long-*.png`。
#[tauri::command(rename = "capture:stitch")]
pub async fn capture_stitch(
    app: AppHandle,
    params: StitchParams,
) -> Result<ScreenshotResult, String> {
    let max_overlap = params.max_overlap.unwrap_or(600);
    let overlap_override = params.overlap;
    let frames = params.frames;

    let data_dir = app
        .path()
        .app_local_data_dir()
        .map_err(|e| format!("[capture:stitch] 获取数据目录失败: {e}"))?
        .join("screenshots");
    std::fs::create_dir_all(&data_dir).map_err(|e| {
        format!(
            "[capture:stitch] 创建目录失败 ({}): {e}",
            data_dir.display()
        )
    })?;
    let seq = SCREENSHOT_SEQ.fetch_add(1, Ordering::Relaxed);
    let target = data_dir.join(format!("long-{}-{seq}.png", now_ms()));
    let target_str = target.to_string_lossy().into_owned();
    let target_for_spawn = target.clone();

    let (width, height) = tokio::task::spawn_blocking(move || {
        let mut images: Vec<image::RgbaImage> = Vec::with_capacity(frames.len());
        for frame in &frames {
            let img = image::open(frame)
                .map_err(|e| format!("打开帧失败 ({}): {e}", frame))?
                .to_rgba8();
            images.push(img);
        }
        let stitched =
            crate::capture::stitch::stitch_paths(&images, overlap_override, max_overlap)?;
        let (w, h) = (stitched.width(), stitched.height());
        stitched
            .save(&target_for_spawn)
            .map_err(|e| format!("保存长截图失败 ({}): {e}", target_for_spawn.display()))?;
        Ok::<(u32, u32), String>((w, h))
    })
    .await
    .map_err(|e| format!("[capture:stitch] 拼接线程异常: {e}"))??;

    Ok(ScreenshotResult {
        path: target_str,
        width,
        height,
        scale_factor: 1.0,
        regions: Vec::new(),
    })
}

/// 进入长截屏采集态：overlay 切回点击穿透（不改变前端模式、不卸载截屏 UI），
/// 用户滚动的其实是底层应用；控制条由前端 `useThrough` 注册命中矩形保持可点。
#[tauri::command(rename = "capture:longCollect")]
pub async fn capture_long_collect(app: AppHandle) -> Result<(), String> {
    if let Some(through) = app.try_state::<ThroughState>() {
        through.set_screenshot_mode(false);
    }
    if let Some(window) = app.get_webview_window(OVERLAY_LABEL) {
        let _ = window.set_ignore_cursor_events(true);
    }
    crate::overlay::command::release_foreground(&app);
    Ok(())
}

/// 退出长截屏采集态：恢复截图态交互并把浮层带回前台。
#[tauri::command(rename = "capture:longFinish")]
pub async fn capture_long_finish(app: AppHandle) -> Result<(), String> {
    if let Some(through) = app.try_state::<ThroughState>() {
        through.set_screenshot_mode(true);
    }
    if let Some(window) = app.get_webview_window(OVERLAY_LABEL) {
        let _ = window.set_ignore_cursor_events(false);
    }
    let _ = crate::overlay::command::activate_overlay(&app).await;
    Ok(())
}

/// 光标下的元素链（由细到粗）。查询失败返回空数组，前端自动退化为窗口级。
#[tauri::command(rename = "capture:elements")]
pub async fn capture_elements(
    app: AppHandle,
    params: ElementParams,
) -> Result<Vec<CaptureRegion>, String> {
    #[cfg(not(windows))]
    {
        let _ = (app, params);
        return Ok(Vec::new());
    }

    #[cfg(windows)]
    {
        use crate::capture::region::{OverlayFrame, RegionMeta, ScreenBox};
        use crate::capture::schema::RegionKind;

        let Some(frame) = OverlayFrame::find(&app) else {
            return Ok(Vec::new());
        };
        let own_hwnd = frame.hwnd_text();

        let elements =
            crate::capture::uia::find_chain_through_overlay(&app, params.x, params.y).await;
        Ok(elements
            .into_iter()
            .filter_map(|element| {
                let hwnd = if element.hwnd > 0 {
                    format!("{:x}", element.hwnd as usize)
                } else {
                    String::new()
                };
                // 穿透失败时会把我们自己的 webview 返回回来，这种候选要丢掉
                if own_hwnd.as_ref().is_some_and(|own| own == &hwnd) {
                    return None;
                }
                let meta = RegionMeta {
                    kind: RegionKind::Element,
                    hwnd,
                    title: element.name,
                    z: 0,
                    control_type: element.control_type,
                };
                frame.to_region(
                    ScreenBox {
                        left: element.rect.left,
                        top: element.rect.top,
                        right: element.rect.right,
                        bottom: element.rect.bottom,
                    },
                    &meta,
                )
            })
            .collect())
    }
}

/// 按保留策略清理捕获历史，并回收 captures/screenshots 孤儿文件。
#[tauri::command(rename = "capture:prune")]
pub async fn capture_prune(
    app: AppHandle,
    storage: State<'_, Storage>,
    params: PruneParams,
) -> Result<PruneResult, String> {
    let assets = AssetService::toRead(storage.connection(), ReadP::One(Read::default()))
        .await
        .map_err(|e| e.to_string())?;

    let mut candidates = Vec::new();
    let mut referenced = HashSet::new();
    for asset in &assets {
        referenced.insert(asset.file_path.replace('\\', "/").to_lowercase());
        if let Some(candidate) = parse_candidate(
            &asset.id,
            &asset.file_path,
            asset.size,
            asset.created_at,
            asset.metadata.as_deref(),
        ) {
            candidates.push(candidate);
        }
    }

    let doomed = find_prune_ids(&candidates, &params.policies, now_ms());
    let app_local = app
        .path()
        .app_local_data_dir()
        .map_err(|e| format!("[capture:prune] 数据目录失败: {e}"))?;
    let captures_dir = find_captures_dir(&app_local);
    let screenshots_dir = find_screenshots_dir(&app_local);

    let mut freed = remove_managed_files(&candidates, &doomed, &captures_dir);

    if !doomed.is_empty() {
        let removes: Vec<Remove> = doomed
            .iter()
            .map(|id| Remove {
                id: Some(id.clone()),
                tenant_id: None,
                kind: None,
                hash: None,
                mime: None,
                extension: None,
                file_name: None,
                status: None,
                device_id: None,
                archived_at: None,
            })
            .collect();
        let _ = AssetService::toRemove(storage.connection(), RemoveP::Many(removes))
            .await
            .map_err(|e| e.to_string())?;
    }

    let protect = Duration::from_millis(ORPHAN_PROTECT_MS);
    let clock = SystemTime::now();
    freed = freed.saturating_add(prune_orphans(&captures_dir, &referenced, clock, protect));
    freed = freed.saturating_add(prune_orphans(&screenshots_dir, &referenced, clock, protect));

    Ok(PruneResult {
        ids: doomed.into_iter().collect(),
        freed_bytes: freed,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn screenshot_target_is_a_png_file() {
        let target = build_screenshot_target(Path::new("C:/data/screenshots"), 1_700_000_000_000);
        let name = target
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or_default();
        // 名字里带进程内自增序号（同一毫秒多次截图不能撞名），故只断言前缀
        assert!(
            name.starts_with("screenshot-1700000000000-"),
            "实际文件名: {name}"
        );
        assert_eq!(target.extension().and_then(|ext| ext.to_str()), Some("png"));
    }
}
