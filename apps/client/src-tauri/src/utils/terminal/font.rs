//! 终端字体解析（Windows Terminal / conhost / 系统兜底）。

use std::path::PathBuf;

use super::TerminalFont;

/// WT / conhost 占位族名（不是可安装字体），不能拿去解析文件。
fn is_placeholder_font_family(family: &str) -> bool {
    let trimmed = family.trim();
    if trimmed.is_empty() {
        return true;
    }
    matches!(
        trimmed,
        "__DefaultTTFont__" | "DefaultTTFont" | "Terminal" | "Modern"
    )
}

/// 解析系统默认终端字体：WT → conhost → 常见 Nerd Font 探测。
pub(super) fn resolve_terminal_font() -> TerminalFont {
    #[cfg(windows)]
    {
        let mut resolved = read_windows_terminal_font()
            .or_else(read_conhost_font)
            .unwrap_or(TerminalFont {
                family: None,
                size: None,
                weight: None,
                file_path: None,
            });

        if resolved
            .family
            .as_deref()
            .is_some_and(is_placeholder_font_family)
        {
            log::warn!("[terminal] 忽略占位字体族名 family={:?}", resolved.family);
            resolved.family = None;
        }

        if resolved.file_path.is_none() {
            if let Some(family) = resolved.family.clone() {
                resolved.file_path = resolve_font_file_path(&family);
            }
        }

        // 仅当「当前配置族名」也找不到文件时，才回退到系统自带等宽字体。
        // 族名与文件必须成对替换，禁止 Meslo 等用户私货硬编码优先。
        if resolved.file_path.is_none() {
            if let Some(fallback) = discover_system_terminal_font() {
                log::info!(
                    "[terminal] 配置字体不可用 family={:?}，回退 {:?}",
                    resolved.family,
                    fallback.family
                );
                resolved.family = fallback.family;
                resolved.file_path = fallback.file_path;
                if resolved.size.is_none() {
                    resolved.size = fallback.size;
                }
                if resolved.weight.is_none() {
                    resolved.weight = fallback.weight;
                }
            }
        }

        if let Some(path) = resolved.file_path.as_deref() {
            log::info!(
                "[terminal] 系统终端字体 family={:?} path={path}",
                resolved.family
            );
            return resolved;
        }

        log::warn!(
            "[terminal] 未解析到可用终端字体文件 family={:?}",
            resolved.family
        );
    }
    TerminalFont {
        family: None,
        size: None,
        weight: None,
        file_path: None,
    }
}

/// 配置字体缺失时的系统兜底（Windows 自带 / WT 默认），勿塞用户私有 Nerd Font。
#[cfg(windows)]
fn discover_system_terminal_font() -> Option<TerminalFont> {
    const FAMILIES: &[&str] = &["Cascadia Mono", "Cascadia Code", "Consolas", "Courier New"];
    for family in FAMILIES {
        if let Some(path) = resolve_font_file_path(family) {
            log::info!("[terminal] 系统兜底字体 family={family} path={path}");
            return Some(TerminalFont {
                family: Some((*family).to_string()),
                size: None,
                weight: None,
                file_path: Some(path),
            });
        }
    }
    None
}

/// 商店包族名不固定（后缀 publisher id / Preview / Canary），按目录扫描，勿写死。
#[cfg(windows)]
fn wt_package_settings_rank(path: &std::path::Path) -> u8 {
    let text = path.to_string_lossy();
    if text.contains("Canary") {
        2
    } else if text.contains("Preview") {
        1
    } else {
        0
    }
}

/// Local AppData：优先 `LOCALAPPDATA`；turbo/pnpm→cargo 链有时不继承该变量，回退 `dirs`。
#[cfg(windows)]
fn local_app_data_dir() -> Option<PathBuf> {
    if let Some(local) = std::env::var_os("LOCALAPPDATA") {
        return Some(PathBuf::from(local));
    }
    let fallback = dirs::data_local_dir()?;
    log::warn!("[terminal] LOCALAPPDATA 缺失，回退 {}", fallback.display());
    Some(fallback)
}

/// 候选 settings.json：扫描 `%LOCALAPPDATA%\Packages\Microsoft.WindowsTerminal*`，
/// 再加非商店 `%LOCALAPPDATA%\Microsoft\Windows Terminal\settings.json`。
#[cfg(windows)]
fn windows_terminal_settings_paths() -> Vec<std::path::PathBuf> {
    let mut paths = Vec::new();
    let Some(local) = local_app_data_dir() else {
        return paths;
    };
    let packages_dir = local.join("Packages");
    if let Ok(entries) = std::fs::read_dir(&packages_dir) {
        let mut package_settings: Vec<std::path::PathBuf> = entries
            .filter_map(|entry| entry.ok())
            .filter(|entry| {
                let name = entry.file_name();
                let name = name.to_string_lossy();
                // 含 Stable / Preview / Canary；排除无关包
                name.starts_with("Microsoft.WindowsTerminal")
            })
            .map(|entry| entry.path().join("LocalState").join("settings.json"))
            .filter(|path| path.is_file())
            .collect();
        // Stable → Preview → Canary；同档按修改时间新→旧（用户当前在用的优先）
        package_settings.sort_by(|left, right| {
            wt_package_settings_rank(left)
                .cmp(&wt_package_settings_rank(right))
                .then_with(|| {
                    let left_mtime = std::fs::metadata(left)
                        .and_then(|meta| meta.modified())
                        .ok();
                    let right_mtime = std::fs::metadata(right)
                        .and_then(|meta| meta.modified())
                        .ok();
                    right_mtime.cmp(&left_mtime)
                })
        });
        paths.extend(package_settings);
    }
    let unpackaged = local
        .join("Microsoft")
        .join("Windows Terminal")
        .join("settings.json");
    if unpackaged.is_file() {
        paths.push(unpackaged);
    }
    paths
}

/// 从一段 WT font 对象取出 face / size / weight。
#[cfg(windows)]
fn parse_wt_font_object(font: &serde_json::Value) -> Option<TerminalFont> {
    let family = font.get("face")?.as_str()?.trim();
    if family.is_empty() || is_placeholder_font_family(family) {
        return None;
    }
    let size = font
        .get("size")
        .and_then(|s| s.as_u64().or_else(|| s.as_f64().map(|n| n.round() as u64)))
        .map(|s| s as u16);
    let weight = font.get("weight").and_then(|w| match w {
        serde_json::Value::String(s) => {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                None
            } else {
                Some(trimmed.to_string())
            }
        }
        serde_json::Value::Number(n) => Some(n.to_string()),
        _ => None,
    });
    Some(TerminalFont {
        family: Some(family.to_string()),
        size,
        weight,
        file_path: None,
    })
}

/// 合并 defaults.font 与 defaultProfile 上的 font（后者覆盖前者）。
#[cfg(windows)]
fn parse_wt_settings_font(json: &serde_json::Value) -> Option<TerminalFont> {
    let defaults = json
        .pointer("/profiles/defaults/font")
        .and_then(parse_wt_font_object);
    let profile = json
        .get("defaultProfile")
        .and_then(|v| v.as_str())
        .and_then(|guid| {
            json.pointer("/profiles/list")?
                .as_array()?
                .iter()
                .find(|item| item.get("guid").and_then(|g| g.as_str()) == Some(guid))
        })
        .and_then(|profile| profile.get("font"))
        .and_then(parse_wt_font_object);

    match (defaults, profile) {
        (None, None) => None,
        (Some(base), None) => Some(base),
        (None, Some(over)) => Some(over),
        (Some(mut base), Some(over)) => {
            if over.family.is_some() {
                base.family = over.family;
            }
            if over.size.is_some() {
                base.size = over.size;
            }
            if over.weight.is_some() {
                base.weight = over.weight;
            }
            Some(base)
        }
    }
}

/// 读 Windows Terminal settings：defaults.font ∪ defaultProfile.font。
#[cfg(windows)]
fn read_windows_terminal_font() -> Option<TerminalFont> {
    for path in windows_terminal_settings_paths() {
        let text = match std::fs::read_to_string(&path) {
            Ok(text) => text,
            Err(_) => continue,
        };
        let json: serde_json::Value = match serde_json::from_str(&text) {
            Ok(json) => json,
            Err(_) => continue,
        };
        if let Some(font) = parse_wt_settings_font(&json) {
            return Some(font);
        }
    }
    None
}

/// 读 conhost 默认字体：注册表 `HKCU\Console\FaceName`。
#[cfg(windows)]
fn read_conhost_font() -> Option<TerminalFont> {
    use windows::Win32::System::Registry::{HKEY_CURRENT_USER, RRF_RT_REG_SZ, RegGetValueW};

    let subkey = to_wide_null("Console");
    let value = to_wide_null("FaceName");
    let mut buf = [0u16; 256];
    let mut buf_size = (buf.len() * std::mem::size_of::<u16>()) as u32;

    let result = unsafe {
        RegGetValueW(
            HKEY_CURRENT_USER,
            windows::core::PCWSTR(subkey.as_ptr()),
            windows::core::PCWSTR(value.as_ptr()),
            RRF_RT_REG_SZ,
            None,
            Some(buf.as_mut_ptr() as *mut _),
            Some(&mut buf_size as *mut _),
        )
    };

    if result.is_err() || buf_size == 0 {
        return None;
    }
    let len = (buf_size as usize / std::mem::size_of::<u16>()).saturating_sub(1);
    let family = String::from_utf16_lossy(&buf[..len]).trim().to_string();
    if family.is_empty() || is_placeholder_font_family(&family) {
        None
    } else {
        Some(TerminalFont {
            family: Some(family),
            size: None,
            weight: None,
            file_path: None,
        })
    }
}

/// 按族名解析字体文件：优先 Mono 变体（终端栅格对齐，Oh My Posh / xterm 社区惯例）。
#[cfg(windows)]
fn resolve_font_file_path(family: &str) -> Option<String> {
    let family = family.trim();
    if family.is_empty() {
        return None;
    }
    if !family.to_ascii_lowercase().contains("mono") {
        let mono = format!("{family} Mono");
        if let Some(path) = resolve_font_file_path_exact(&mono) {
            return Some(path);
        }
    }
    resolve_font_file_path_exact(family)
}

#[cfg(windows)]
fn resolve_font_file_path_exact(family: &str) -> Option<String> {
    read_font_path_from_registry(family).or_else(|| guess_user_font_file(family))
}

/// 读 `HKCU`/`HKLM\...\Fonts`，匹配「族名 … Regular」优先。
#[cfg(windows)]
fn read_font_path_from_registry(family: &str) -> Option<String> {
    use windows::Win32::System::Registry::{
        HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, KEY_READ, RegCloseKey, RegEnumValueW, RegOpenKeyExW,
        RegQueryInfoKeyW,
    };

    let family_lower = family.to_ascii_lowercase();
    let keys = [
        (
            HKEY_CURRENT_USER,
            "SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Fonts",
        ),
        (
            HKEY_LOCAL_MACHINE,
            "SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Fonts",
        ),
    ];

    let mut regular: Option<String> = None;
    let mut any: Option<String> = None;

    for (root, subkey) in keys {
        let subkey_w = to_wide_null(subkey);
        let mut hkey = Default::default();
        let open = unsafe {
            RegOpenKeyExW(
                root,
                windows::core::PCWSTR(subkey_w.as_ptr()),
                Some(0),
                KEY_READ,
                &mut hkey,
            )
        };
        if open.is_err() {
            continue;
        }

        let mut value_count = 0u32;
        let info = unsafe {
            RegQueryInfoKeyW(
                hkey,
                None,
                None,
                None,
                None,
                None,
                None,
                Some(&mut value_count),
                None,
                None,
                None,
                None,
            )
        };
        if info.is_err() {
            unsafe {
                let _ = RegCloseKey(hkey);
            }
            continue;
        }

        for index in 0..value_count {
            let mut name_buf = [0u16; 512];
            let mut name_len = name_buf.len() as u32;
            let mut data_buf = [0u16; 1024];
            let mut data_bytes = (data_buf.len() * std::mem::size_of::<u16>()) as u32;
            let enumerated = unsafe {
                RegEnumValueW(
                    hkey,
                    index,
                    Some(windows::core::PWSTR(name_buf.as_mut_ptr())),
                    &mut name_len,
                    None,
                    None,
                    Some(data_buf.as_mut_ptr() as *mut u8),
                    Some(&mut data_bytes),
                )
            };
            if enumerated.is_err() {
                continue;
            }
            let name =
                String::from_utf16_lossy(&name_buf[..name_len as usize]).to_ascii_lowercase();
            if !name.starts_with(&family_lower) {
                continue;
            }
            let data_len = (data_bytes as usize / std::mem::size_of::<u16>()).saturating_sub(1);
            let raw = String::from_utf16_lossy(&data_buf[..data_len])
                .trim()
                .to_string();
            if raw.is_empty() {
                continue;
            }
            let absolute = normalize_font_file_path(&raw);
            if !std::path::Path::new(&absolute).is_file() {
                continue;
            }
            if name.contains("regular") || (!name.contains("bold") && !name.contains("italic")) {
                regular = Some(absolute);
                break;
            }
            if any.is_none() {
                any = Some(absolute);
            }
        }

        unsafe {
            let _ = RegCloseKey(hkey);
        }
        if regular.is_some() {
            break;
        }
    }

    regular.or(any)
}

/// 注册表可能只存文件名：补成 `%WINDIR%\Fonts\…`。
#[cfg(windows)]
fn normalize_font_file_path(raw: &str) -> String {
    let path = std::path::Path::new(raw);
    if path.is_absolute() {
        return raw.to_string();
    }
    if let Some(windir) = std::env::var_os("WINDIR") {
        return std::path::Path::new(&windir)
            .join("Fonts")
            .join(raw)
            .to_string_lossy()
            .into_owned();
    }
    raw.to_string()
}

/// 用户字体目录启发式：`MesloLGM Nerd Font` → `MesloLGMNerdFont-Regular.ttf`
#[cfg(windows)]
fn guess_user_font_file(family: &str) -> Option<String> {
    let dir = local_app_data_dir()?
        .join("Microsoft")
        .join("Windows")
        .join("Fonts");
    if !dir.is_dir() {
        return None;
    }
    let compact: String = family.chars().filter(|c| !c.is_whitespace()).collect();
    let candidates = [
        format!("{compact}-Regular.ttf"),
        format!("{compact}-Regular.otf"),
        format!("{compact}.ttf"),
        format!("{compact}.otf"),
    ];
    for name in candidates {
        let path = dir.join(&name);
        if path.is_file() {
            return Some(path.to_string_lossy().into_owned());
        }
    }
    None
}

/// `&str` → 以 `\0` 结尾的 UTF-16，供 Win32 宽字符串 API 使用。
#[cfg(windows)]
fn to_wide_null(value: &str) -> Vec<u16> {
    use std::os::windows::ffi::OsStrExt;
    std::ffi::OsStr::new(value)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect()
}

