//! `capture:savePng` / `capture:pinTexture`（计划 S1 / 1A）。
//!
//! 贴图与"另存为"原先在渲染进程里 `writeFile` —— 一个是 AppLocalData 下的 textures/，
//! 一个是用户选的任意路径。后者尤其不能留在渲染进程：收 scope 之后它会被拦，
//! 而放行整个磁盘又等于没收。改由 Rust 落盘，路径由用户在系统对话框里亲自选。
use std::path::PathBuf;

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use tauri::{AppHandle, Manager};
use tauri_plugin_dialog::DialogExt;

use crate::overlay::command::{OVERLAY_LABEL, activate_overlay, release_foreground};
use crate::through::ThroughState;

/// data URL（`data:image/png;base64,...`）或裸 base64 → 字节。
fn decode_image(payload: &str) -> Result<Vec<u8>, String> {
    let body = match payload.split_once(',') {
        Some((head, rest)) if head.starts_with("data:") => rest,
        _ => payload,
    };
    STANDARD
        .decode(body.trim())
        .map_err(|error| format!("图片 base64 解码失败：{error}"))
}

fn now_ms() -> u128 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis())
        .unwrap_or(0)
}

/// 贴图 / 截图的文件名：毫秒时间戳 + 进程内自增序号。
///
/// 只用毫秒会撞名 —— 连点两次贴图落在同一毫秒里，后者会覆盖前者（贴图链路
/// 直接丢一张图）。加个原子序号才是真的「每次唯一」，顺带让单测不必依赖时钟
/// 精度。
fn unique_png_name(prefix: &str) -> String {
    static SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let seq = SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    format!("{prefix}-{}-{seq}.png", now_ms())
}

/// 把贴图写进 `<appLocalData>/textures/<id>.png`，返回绝对路径（供 `asset:insert` 用）。
///
/// 必须显式 `rename`：不写时 Tauri 用 Rust 函数名（`capture_pin_texture`）注册，
/// 前端 `CHANNELS.CAPTURE.PIN_TEXTURE`（`capture:pinTexture`）会直接找不到命令。
#[tauri::command(rename = "capture:pinTexture")]
pub async fn capture_pin_texture(app: AppHandle, data_url: String) -> Result<String, String> {
    let bytes = decode_image(&data_url)?;
    let dir = app
        .path()
        .app_local_data_dir()
        .map_err(|error| format!("取应用数据目录失败：{error}"))?
        .join("textures");
    std::fs::create_dir_all(&dir).map_err(|error| format!("创建 textures 目录失败：{error}"))?;
    let path = dir.join(unique_png_name("texture"));
    std::fs::write(&path, bytes).map_err(|error| format!("写入贴图失败：{error}"))?;
    Ok(path.to_string_lossy().into_owned())
}

/// 系统保存对话框 + 落盘；用户取消返回 `None`。
///
/// 保存对话框是普通窗口，而 overlay 是 always_on_top 全屏置顶窗：不关联父窗口会被盖住
/// （用户只看到遮罩、以为没弹窗）。这里：① 关联 overlay 为父窗口、② 暂时退出截屏态并切
/// 点击穿透（否则 through worker 会在 50ms 内把穿透纠正回「吃点击」，遮住对话框）、
/// ③ 把前台还给原窗口，让对话框拿得到焦点；结束后按原模式恢复。
#[tauri::command(rename = "capture:savePng")]
pub async fn capture_save_png(
    app: AppHandle,
    data_url: String,
    default_name: Option<String>,
) -> Result<Option<String>, String> {
    let bytes = decode_image(&data_url)?;
    let file_name = default_name
        .filter(|name| !name.trim().is_empty())
        .unwrap_or_else(|| unique_png_name("screenshot"));

    let overlay = app.get_webview_window(OVERLAY_LABEL);
    let was_screenshot = app
        .try_state::<ThroughState>()
        .map(|state| state.is_screenshot_mode())
        .unwrap_or(false);
    if was_screenshot {
        if let Some(state) = app.try_state::<ThroughState>() {
            state.set_screenshot_mode(false);
        }
    }
    if let Some(window) = overlay.as_ref() {
        let _ = window.set_ignore_cursor_events(true);
    }
    release_foreground(&app);

    let dialog_app = app.clone();
    let dialog_parent = overlay.clone();
    let picked: Option<PathBuf> = tauri::async_runtime::spawn_blocking(move || {
        let mut builder = dialog_app
            .dialog()
            .file()
            .set_file_name(file_name)
            .add_filter("PNG 图片", &["png"]);
        if let Some(parent) = dialog_parent.as_ref() {
            builder = builder.set_parent(parent);
        }
        builder
            .blocking_save_file()
            .map(|file| PathBuf::from(file.to_string()))
    })
    .await
    .map_err(|error| format!("保存对话框失败：{error}"))?;

    // 恢复 overlay 交互：截图态 → 吃点击 + 回到前台；idle → 保持穿透
    if was_screenshot {
        if let Some(state) = app.try_state::<ThroughState>() {
            state.set_screenshot_mode(true);
        }
        if let Some(window) = overlay.as_ref() {
            let _ = window.set_ignore_cursor_events(false);
        }
        let _ = activate_overlay(&app).await;
    }

    let Some(path) = picked else {
        return Ok(None);
    };
    std::fs::write(&path, bytes)
        .map_err(|error| format!("写入 {} 失败：{error}", path.display()))?;
    Ok(Some(path.to_string_lossy().into_owned()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_data_url_and_bare_base64() {
        // "hi" = aGk=
        assert_eq!(decode_image("data:image/png;base64,aGk=").unwrap(), b"hi");
        assert_eq!(decode_image("aGk=").unwrap(), b"hi");
    }

    #[test]
    fn rejects_garbage() {
        assert!(decode_image("not-base64!!").is_err());
    }

    #[test]
    fn pin_texture_name_is_unique_per_call() {
        // 同一毫秒内连续取名字也不能撞（之前只靠 now_ms()，连点两次贴图会覆盖）
        let names: Vec<String> = (0..1_000).map(|_| unique_png_name("texture")).collect();
        let unique: std::collections::HashSet<&String> = names.iter().collect();
        assert_eq!(unique.len(), names.len(), "文件名必须每次唯一");
        assert!(names[0].starts_with("texture-"));
        assert!(names[0].ends_with(".png"));
    }
}
