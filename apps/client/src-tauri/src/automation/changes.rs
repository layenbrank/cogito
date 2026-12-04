//! 收集一次任务执行实际改了哪些文件（git 工作区视角）。
//!
//! 为什么需要：记录页现在只有一个「成功」，用户看不出这次到底动了什么，
//! 而模型自述的「我改了 A、B」与真实改动经常不一致 —— 需要可复核的事实。
//!
//! 为什么失败一律返回空：不是 git 仓库、机器没装 git、目录已被删都可能发生，
//! 但**收集产物失败不该把一次成功的执行判成失败**。这是一个观测手段，不是前置条件。

use std::path::Path;
use std::process::Command;

/// 文件数上限：记录页只做概览，不替代 `git diff`
const MAX_FILES: usize = 200;

/// porcelain 一行的前两列是状态，第三列是空格，之后才是路径（重命名写 `old -> new`）
fn parse_porcelain(text: &str, out: &mut Vec<String>) {
    for line in text.lines() {
        if out.len() >= MAX_FILES {
            return;
        }
        // 按字符取第三个字符之后的偏移：中文路径下按字节切会落在 UTF-8 中间
        let Some((start, _)) = line.char_indices().nth(3) else {
            continue;
        };
        let raw = line[start..].trim();
        let name = raw.rsplit(" -> ").next().unwrap_or(raw).trim_matches('"').trim();
        if name.is_empty() {
            continue;
        }
        out.push(name.to_string());
    }
}

#[tauri::command(rename = "automation:collectChanges")]
pub async fn automation_collect_changes(root: String) -> Result<Vec<String>, String> {
    let dir = root.trim();
    if dir.is_empty() {
        return Ok(Vec::new());
    }
    if !Path::new(dir).is_dir() {
        return Ok(Vec::new());
    }
    let output = Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(["status", "--porcelain=v1", "--untracked-files=all"])
        .output();
    let output = match output {
        Ok(value) => value,
        // 没有 git 可执行文件：安静地当作「拿不到产物」
        Err(_) => return Ok(Vec::new()),
    };
    // 非零退出 = 不是仓库 / 仓库损坏：同样只是拿不到
    if !output.status.success() {
        return Ok(Vec::new());
    }
    let text = String::from_utf8_lossy(&output.stdout);
    let mut files = Vec::new();
    parse_porcelain(&text, &mut files);
    files.sort();
    files.dedup();
    Ok(files)
}

#[cfg(test)]
mod tests {
    use super::parse_porcelain;

    #[test]
    fn parses_modified_added_and_renamed_paths() {
        let text = " M src/main.ts\n?? src/new file.ts\nR  old.ts -> new.ts\n";
        let mut files = Vec::new();
        parse_porcelain(text, &mut files);
        assert_eq!(
            files,
            vec![
                "src/main.ts".to_string(),
                "src/new file.ts".to_string(),
                "new.ts".to_string()
            ]
        );
    }

    #[test]
    fn skips_short_and_blank_lines() {
        let text = "\nMM\n   \nA  a.txt\n";
        let mut files = Vec::new();
        parse_porcelain(text, &mut files);
        assert_eq!(files, vec!["a.txt".to_string()]);
    }

    #[test]
    fn keeps_non_ascii_paths_intact() {
        // 按字节切会落在 UTF-8 中间：这里必须原样取出中文路径
        let text = "M  docs/需求/自动化.md\n";
        let mut files = Vec::new();
        parse_porcelain(text, &mut files);
        assert_eq!(files, vec!["docs/需求/自动化.md".to_string()]);
    }
}
