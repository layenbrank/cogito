//! 定时任务 ticker：claim → 发事件 → 前端执行 → 前端回写。
//!
//! 与 `reminder::worker` 同款节奏（12 秒一轮），差别只在产出：
//! reminder 自己弹通知，这里只发 `automation:due` —— 真正的执行需要模型会话。

// `DuePayload` 的字段名就是序列化出去的 JSON 键（`rename_all = "camelCase"` 把
// `plan_then_goal` 这类名字翻回去，看着比直接照抄 IPC 键更容易出错），故按 IPC 拼写书写。
#![allow(non_snake_case)]

use std::time::Duration;

use chrono::Utc;
use cogito_core::automation::service::{DueRun, REPUBLISH_GRACE_MS, Service};
use cogito_database::Storage;
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, Runtime};

const POLL_INTERVAL_SECS: u64 = 12;

/// 首次 tick 前先等一会儿：前端要等 React 挂载才 `listen('automation:due')`，
/// 启动即 claim 出来的记录没人执行，只能等 30 分钟被回收成失败（这一轮排期白丢）。
const STARTUP_DELAY_SECS: u64 = 5;

/// 超过这么久还没回写结果，就当那次执行丢了（应用退出/会话中断），标失败免得永远「执行中」
const STALE_RUN_MS: i64 = 30 * 60 * 1000;

/// 一次 tick 最多重投几条：重投是补救手段，不该把队列一次冲满
const REPUBLISH_LIMIT: u64 = 3;

/// 前端收到后要跑的任务内容（不带整行实体，避免把内部字段铺给 UI）
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct DuePayload {
    runId: String,
    automationId: String,
    name: String,
    prompt: String,
    knowledgeSpaceId: Option<String>,
    /// 执行工作区（`agent_workspace` id）；为空 = 家目录
    workspaceId: Option<String>,
    /// 工作区下具体目录（绝对路径）；为空 = 跟随工作区默认目录
    workspacePath: Option<String>,
    /// 会话绑定：new | fixed | ask
    sessionMode: String,
    /// 绑定到的会话 id（fixed 时有值）
    sessionId: Option<String>,
    /// 执行授权：readonly（默认）/ auto
    approval: String,
    providerId: Option<String>,
    modelId: Option<String>,
    mode: String,
    goalBudget: i32,
    planThenGoal: bool,
    planFilePath: Option<String>,
    /// 执行时的思考强度（off / low / medium / high / max）：任务级配置，执行侧按它下发
    thinking: String,
    /// 墙钟截止（epoch ms）：claim 时已算好，前端据此起超时
    deadlineAt: Option<i64>,
    /// 同一槽最多尝试几次（含首次）
    maxAttempts: i32,
    /// 是否允许 shell 工具（`auto` 档下默认 false）
    allowShell: bool,
    triggerKind: String,
}

impl DuePayload {
    fn of(due: &DueRun) -> Self {
        Self {
            runId: due.run.id.clone(),
            automationId: due.automation.id.clone(),
            name: due.automation.name.clone(),
            prompt: due.automation.prompt.clone(),
            knowledgeSpaceId: due.automation.knowledge_space_id.clone(),
            workspaceId: due.automation.workspace_id.clone(),
            workspacePath: due.automation.workspace_path.clone(),
            sessionMode: due.automation.session_mode.clone(),
            sessionId: due.automation.session_id.clone(),
            approval: due.automation.approval.clone(),
            providerId: due.automation.provider_id.clone(),
            modelId: due.automation.model_id.clone(),
            mode: due.automation.mode.clone(),
            goalBudget: due.automation.goal_budget,
            planThenGoal: due.automation.plan_then_goal,
            planFilePath: due.automation.plan_file_path.clone(),
            thinking: due.automation.thinking.clone(),
            deadlineAt: due.run.deadline_at,
            maxAttempts: due.automation.max_attempts,
            allowShell: due.automation.allow_shell,
            triggerKind: due.run.trigger_kind.clone(),
        }
    }
}

/// 启动轮询。setup 里调用一次即可。
pub fn spawn_worker<R: Runtime>(app: AppHandle<R>) {
    tauri::async_runtime::spawn(async move {
        // 等前端把监听挂上再认领：关机期间错过的任务照样在这次 tick 里按「只补一次」补上
        tokio::time::sleep(Duration::from_secs(STARTUP_DELAY_SECS)).await;
        tick_once(&app).await;
        loop {
            tokio::time::sleep(Duration::from_secs(POLL_INTERVAL_SECS)).await;
            tick_once(&app).await;
        }
    });
}

async fn tick_once<R: Runtime>(app: &AppHandle<R>) {
    let Some(storage) = app.try_state::<Storage>() else {
        tracing::warn!("automation ticker: storage 未就绪");
        return;
    };
    let now = Utc::now().timestamp_millis();
    if let Err(error) = Service::toReapStale(storage.connection(), now, STALE_RUN_MS).await {
        tracing::warn!("automation ticker: 回收陈旧执行失败: {error}");
    }

    let claimed = match Service::toClaimDue(storage.connection(), now).await {
        Ok(claimed) => claimed,
        Err(error) => {
            tracing::warn!("automation ticker: 认领到期任务失败: {error}");
            return;
        }
    };
    for due in claimed {
        emit_due(app, &due);
    }

    // 至少一次投递：已认领但超过宽限仍未开跑（事件丢在页面重载那一刻）再发一次。
    // 前端按 runId 去重；这里不改 nextRunAt，同一槽仍然只跑一次。
    match Service::toPickPendingRepublish(
        storage.connection(),
        now,
        REPUBLISH_GRACE_MS,
        REPUBLISH_LIMIT,
    )
    .await
    {
        Ok(pending) => {
            for due in pending {
                tracing::info!(
                    "automation ticker: 重投未开跑的执行 {}（任务 {}）",
                    due.run.id,
                    due.automation.id
                );
                emit_due(app, &due);
            }
        }
        Err(error) => tracing::warn!("automation ticker: 查重投记录失败: {error}"),
    }
}

fn emit_due<R: Runtime>(app: &AppHandle<R>, due: &DueRun) {
    let payload = DuePayload::of(due);
    let run_id = payload.runId.clone();
    if let Err(error) = app.emit("automation:due", payload) {
        tracing::warn!("automation ticker: 发事件失败（{run_id}）: {error}");
    }
}
