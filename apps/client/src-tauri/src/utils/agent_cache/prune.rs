//! Agent 缓存清理策略：旧目录迁移、保留期、容量上限与节流。

use std::sync::Mutex;
use std::time::Instant;

use super::{
    AGENT_CACHE_MAX_BYTES, AGENT_CACHE_RETENTION_DAYS, PRUNE_THROTTLE, PruneReport,
    agent_cache_root, legacy_roots, migrate_legacy_in, prune_by_size_in, prune_stale_in,
};

/// 清理状态：节流窗口 + 最近一次结果。
#[derive(Debug, Clone, Copy, Default)]
struct PruneState {
    last_at: Option<Instant>,
    report: Option<PruneReport>,
}

static PRUNE_STATE: Mutex<Option<PruneState>> = Mutex::new(None);

pub(super) fn prune_state_snapshot() -> PruneReport {
    let guard = match PRUNE_STATE.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    };
    guard.and_then(|state| state.report).unwrap_or_default()
}

pub(super) fn take_prune_slot(force: bool) -> Option<Instant> {
    let mut guard = match PRUNE_STATE.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    };
    let now = Instant::now();
    if !force {
        if let Some(state) = guard.as_ref() {
            if let Some(last) = state.last_at {
                if now.duration_since(last) < PRUNE_THROTTLE {
                    return None;
                }
            }
        }
    }
    let mut state = guard.unwrap_or_default();
    state.last_at = Some(now);
    *guard = Some(state);
    Some(now)
}

pub(super) fn record_prune(report: PruneReport) {
    let mut guard = match PRUNE_STATE.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    };
    let mut state = guard.unwrap_or_default();
    state.report = Some(report);
    *guard = Some(state);
}

/// 保留期可由 `COGITO_AGENT_CACHE_RETENTION_DAYS` 覆盖（`0` = 下一次清理清空所有会话，验证/救急用）；
/// 非法值静默回落默认 —— 一个拼错的变量不该把清理关掉。
pub(super) fn retention_days_from(raw: Option<&str>) -> u64 {
    match raw.map(str::trim).filter(|text| !text.is_empty()) {
        Some(text) => text.parse::<u64>().unwrap_or(AGENT_CACHE_RETENTION_DAYS),
        None => AGENT_CACHE_RETENTION_DAYS,
    }
}

/// 容量上限可由 `COGITO_AGENT_CACHE_MAX_BYTES` 覆盖；`0` / 非法值回落默认
/// （0 会被读成「全删」，不能让它成为一次误配的结果）。
pub(super) fn max_bytes_from(raw: Option<&str>) -> u64 {
    match raw.map(str::trim).filter(|text| !text.is_empty()) {
        Some(text) => text
            .parse::<u64>()
            .ok()
            .filter(|value| *value > 0)
            .unwrap_or(AGENT_CACHE_MAX_BYTES),
        None => AGENT_CACHE_MAX_BYTES,
    }
}

/// 当前生效的保留期（环境变量优先）。
#[must_use]
pub fn retention_days() -> u64 {
    retention_days_from(
        std::env::var("COGITO_AGENT_CACHE_RETENTION_DAYS")
            .ok()
            .as_deref(),
    )
}

/// 当前生效的容量上限（环境变量优先）。
pub(super) fn max_bytes_limit() -> u64 {
    max_bytes_from(
        std::env::var("COGITO_AGENT_CACHE_MAX_BYTES")
            .ok()
            .as_deref(),
    )
}

/// 完整清理：旧目录迁移 + 保留期 + 容量上限。带 30 秒节流（`force` 可绕过）。
///
/// 三个触发点共用它：启动（force）、诊断面板打开、终端面板首次挂载。
pub fn prune_all(force: bool) -> PruneReport {
    prune_all_with(retention_days(), max_bytes_limit(), force)
}

/// 同 [`prune_all`]，但显式给保留期与容量上限（测试、以及「按环境变量清一次」用）。
pub fn prune_all_with(days: u64, max_bytes: u64, force: bool) -> PruneReport {
    if take_prune_slot(force).is_none() {
        return prune_state_snapshot();
    }
    run_prune(days, max_bytes)
}

/// 真正干活的那一段（调用方负责先取节流槽）。
pub(super) fn run_prune(days: u64, max_bytes: u64) -> PruneReport {
    let mut report = PruneReport {
        at_ms: PruneReport::now(),
        ..PruneReport::default()
    };
    let (legacy_dirs, legacy_bytes) = migrate_legacy_in(&legacy_roots());
    let root = agent_cache_root();
    let stale = prune_stale_in(&root, days);
    let (sized_dirs, sized_bytes) = prune_by_size_in(&root, max_bytes);
    report.removed_dirs = (legacy_dirs + stale) as u64 + sized_dirs as u64;
    report.freed_bytes = legacy_bytes.saturating_add(sized_bytes);
    if report.removed_dirs > 0 {
        log::info!(
            "agent-cache: 清理 {} 个目录，释放 {} 字节（迁移 {} / 超期 {} / 超限 {}）",
            report.removed_dirs,
            report.freed_bytes,
            legacy_dirs,
            stale,
            sized_dirs
        );
    }
    record_prune(report);
    report
}

/// 启动时清理超期缓存；返回删除的目录数（只打一行日志，失败不吵）。
///
/// 启动这一轮**强制**跑：不强制会被上一轮遗留的节流窗口吞掉，用户重启后仍看到旧缓存。
pub fn prune_stale_caches(days: u64) -> usize {
    // 用调用方给的保留期，不能 `let _ = days` 忽略掉 —— 那样环境变量覆盖永远不生效。
    prune_all_with(days, max_bytes_limit(), true).removed_dirs as usize
}

/// 后台跑一次节流清理（`force` 忽略 30 秒窗口）。
///
/// 终端面板挂载这类高频入口只该「喊一嗓子」：清理要 stat 遍历会话目录，
/// 不该压在 IPC 线程上，更不能因为目录多而拖慢 attach。
pub fn prune_in_background(force: bool) {
    std::thread::spawn(move || {
        let _ = prune_all(force);
    });
}

