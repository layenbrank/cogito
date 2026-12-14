#![allow(non_snake_case)]

//! 定时任务的读写与排期。
//!
//! 三条不变量：
//! 1. **保存即校验**：cron / 时区写错在保存时就报 `Validation`，不等 worker tick 才发现；
//! 2. **只补一次**：`next_run_at` 推进到「下一个未来的时间点」，错过多轮也只执行一次；
//! 3. **一次触发一条记录**：`(automation_id, scheduled_for)` 唯一，重复 tick / 动手执行都不会重跑。

use chrono::{DateTime, Datelike, Duration, LocalResult, NaiveDate, NaiveDateTime, TimeZone, Utc};
use chrono_tz::Tz;
use cogito_database::entity::{automation as schema, automation_run as run_schema};
use cron::Schedule;
use sea_orm::{
    ActiveModelTrait, ColumnTrait, ConnectionTrait, EntityTrait, QueryFilter, QueryOrder,
    QuerySelect, Set, TransactionTrait,
};
use serde::{Deserialize, Serialize};
use std::str::FromStr;
use uuid::Uuid;

use crate::dict::{
    automation_owner, automation_run_as, automation_run_status, automation_trigger_kind,
};
use crate::exception::Exception;

/// 默认时区。落库跟随任务而不是跟随系统：用户改系统时区不该让别人的班表漂移。
pub const DEFAULT_TIMEZONE: &str = "Asia/Shanghai";

/// 迟到多少毫秒以内仍算准点（超过记为 `catchup` 补跑）
const CATCHUP_GRACE_MS: i64 = 120_000;

/// 一次 tick 最多认领多少个任务：前端是串行队列，一次领一堆只会让后来的记录在排队中变「陈旧」
const CLAIM_LIMIT: u64 = 1;

/// 执行授权档：只读（默认）/ 自动批准。
///
/// **没有 `ask`**：任务无人值守，等一个不存在的点击只会卡到票据超时。
/// 与客户端 `ApprovalMode` 的 `readonly` / `auto` 是同一套取值。
pub const APPROVAL_READONLY: &str = "readonly";
pub const APPROVAL_AUTO: &str = "auto";

/// 会话绑定档：每次新建 / 固定写进某个对话 / 执行前由用户挑
pub const SESSION_NEW: &str = "new";
pub const SESSION_FIXED: &str = "fixed";
pub const SESSION_ASK: &str = "ask";

/// 单模式：agent / plan / goal（与客户端 `AgentMode` 对齐；任务里没有 ask）
pub const MODE_AGENT: &str = "agent";
pub const MODE_PLAN: &str = "plan";
pub const MODE_GOAL: &str = "goal";

/// 思考强度五档：与 goose 全局键 `GOOSE_THINKING_EFFORT` 的枚举逐字对齐。
///
/// 缺省 `medium`（界面上的「标准」）：老任务补列后行为不变，且不默认烧到最高档。
pub const THINKING_LEVELS: [&str; 5] = ["off", "low", "medium", "high", "max"];
pub const THINKING_DEFAULT: &str = "medium";

/// 目标轮次允许档（与客户端 `GOAL_BUDGET_OPTIONS` 对齐）
const GOAL_BUDGET_OPTIONS: [i32; 3] = [3, 6, 12];
const DEFAULT_GOAL_BUDGET: i32 = 6;

/// 单次运行墙钟上限的默认值与允许区间。
///
/// 无人值守的硬边界：到点必须 abort 并落 `timeout`，否则一条 hung 的运行会一直占着
/// 全局串行队列，后面的任务全排队，而 `nextRunAt` 已推进 —— 表现成「永久跳过」。
pub const DEFAULT_MAX_WALL_CLOCK_MS: i64 = 30 * 60 * 1000;
const MIN_MAX_WALL_CLOCK_MS: i64 = 60 * 1000;
const MAX_MAX_WALL_CLOCK_MS: i64 = 6 * 60 * 60 * 1000;

/// 同一槽最多尝试几次（含首次）。只对瞬时错误重试：工具副作用不可幂等。
pub const DEFAULT_MAX_ATTEMPTS: i32 = 2;
const MAX_ATTEMPTS_LIMIT: i32 = 5;

/// 重投宽限：`queued` 记录超过这么久还没开跑，就再发一次（前端按 runId 去重）。
/// 事件丢在 WebView 重载那一瞬是现实，但不能等到 30 分钟收尸才发现。
pub const REPUBLISH_GRACE_MS: i64 = 90 * 1000;

/// 非成功终态的细分原因（写进 `automation_run.errorKind`）。
///
/// 不进字典：这是诊断细分，UI 不提供选择，也不该随文案变化。
pub mod run_error_kind {
    pub const ABORTED: &str = "aborted";
    pub const CANCELLED: &str = "cancelled";
    pub const DEADLINE: &str = "deadline";
    pub const PROVIDER: &str = "provider";
    pub const WORKSPACE: &str = "workspace";
    pub const TOOL_DENIED: &str = "tool_denied";
    pub const LOST: &str = "lost";
    pub const RETRY_EXHAUSTED: &str = "retry_exhausted";
}

/// 允许由调用方主动写入的终态（成功/失败以外的三种是「没跑完但不是故障」）
const FINAL_STATUSES: [&str; 5] = [
    automation_run_status::SUCCEEDED,
    automation_run_status::FAILED,
    automation_run_status::CANCELLED,
    automation_run_status::TIMEOUT,
    automation_run_status::SKIPPED,
];

/// 回写输出/错误的截断长度
const OUTPUT_LIMIT: usize = 4_000;
const ERROR_LIMIT: usize = 1_000;
/// 改动文件清单（JSON 数组）的截断长度：只用于展示与回查，不需要无上限
const CHANGED_FILES_LIMIT: usize = 4_000;

/// 新建或修改任务
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationInput {
    /// 有值则修改该任务，否则新建
    pub id: Option<String>,
    pub name: String,
    /// 到期时交给智能体的一句话
    pub prompt: String,
    pub knowledgeSpaceId: Option<String>,
    /// 执行时的工作目录（`agent_workspace` 的 id）；为空 = 家目录
    pub workspaceId: Option<String>,
    /// 工作区下**具体哪个目录**（文件夹绝对路径）；为空 = 跟随工作区默认（第一个可用目录）
    pub workspacePath: Option<String>,
    /// 会话绑定：new（每次新建，缺省）| fixed（固定对话）| ask（执行前选择）
    pub sessionMode: Option<String>,
    /// 绑定到的会话 id（`agent_session.id`）；fixed 时必填
    pub sessionId: Option<String>,
    /// 执行授权档：readonly | auto；缺省 readonly（无人值守没有 ask）
    pub approval: Option<String>,
    /// 固定供应商；空 = 跟随当前激活
    pub providerId: Option<String>,
    /// 固定模型；空 = 跟随当前激活
    pub modelId: Option<String>,
    /// agent | plan | goal；缺省 agent
    pub mode: Option<String>,
    /// 目标轮次；缺省 6
    pub goalBudget: Option<i32>,
    /// 先 plan 再 goal；缺省 false
    pub planThenGoal: Option<bool>,
    /// 绑定的工作区计划文件（相对路径）；空 = 不绑定
    pub planFilePath: Option<String>,
    /// 执行时的思考强度：off | low | medium（缺省）| high | max
    pub thinking: Option<String>,
    /// 单次运行墙钟上限（毫秒）；缺省 30 分钟，允许 1 分钟 ~ 6 小时
    pub maxWallClockMs: Option<i64>,
    /// 同一槽最多尝试几次（含首次）；缺省 2，上限 5
    pub maxAttempts: Option<i32>,
    /// 是否允许 shell 工具（`auto` 档下默认禁止）
    pub allowShell: Option<bool>,
    /// 5 段 crontab（分 时 日 月 周）；带秒的 6–7 段也接受
    pub schedule: String,
    pub timezone: Option<String>,
    pub enabled: Option<bool>,
    /// client | goose | cloud；缺省 client
    pub owner: Option<String>,
    /// user | tenant；缺省 user
    pub runAsKind: Option<String>,
    pub runAsUserId: Option<String>,
    pub tenantId: Option<String>,
}

/// 回写一次执行结果。
///
/// `status` 缺省时按 `error` 是否存在推断（旧调用方行为不变）；显式传 `cancelled` /
/// `timeout` / `skipped` 时不再需要塞一个假 `error` 才能表达「没跑完」。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FinishInput {
    pub runId: String,
    /// succeeded | failed | cancelled | timeout | skipped
    pub status: Option<String>,
    pub output: Option<String>,
    pub error: Option<String>,
    /// `run_error_kind` 之一
    pub errorKind: Option<String>,
    /// 第几次尝试（1 起）；缺省沿用记录里的值
    pub attempt: Option<i32>,
    /// 本次改动的文件（JSON 数组）；auto 档跑完用 git 状态生成
    pub changedFiles: Option<String>,
}

/// 执行过程中补写会话回链与阶段（前端开会话 / 切流水线阶段时调用）
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PatchRunInput {
    pub runId: String,
    pub sessionId: Option<String>,
    pub phase: Option<String>,
}

/// 到期/手动触发后交回调用方的东西：任务定义 + 本次执行记录
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DueRun {
    pub automation: schema::Model,
    pub run: run_schema::Model,
}

pub struct Service;

impl Service {
    /// 下一个触发时间（epoch ms，严格晚于 `after_ms`），按 `timezone` 解释表达式。
    pub fn toNext(schedule: &str, timezone: &str, after_ms: i64) -> Result<i64, Exception> {
        let zone: Tz = timezone
            .trim()
            .parse()
            .map_err(|_| Exception::Validation(format!("时区不合法：{timezone}")))?;
        let local = Utc
            .timestamp_millis_opt(after_ms)
            .single()
            .ok_or_else(|| Exception::Validation("时间戳不合法".to_string()))?
            .with_timezone(&zone);
        // `L`（当月最后一天）不是标准 crontab，`cron` crate 也不认：自己算；
        // 其它形状仍交给它，两套语义不会互相污染。
        if let Some(next) = next_last_day(schedule, &zone, &local)? {
            return Ok(next);
        }
        let parsed = Schedule::from_str(&expand(schedule)?)
            .map_err(|error| Exception::Validation(format!("定时表达式不合法：{error}")))?;
        let next = parsed
            .after(&local)
            .next()
            .ok_or_else(|| Exception::Validation("这个表达式不会再触发".to_string()))?;
        Ok(next.timestamp_millis())
    }

    pub async fn toSave<C: ConnectionTrait + TransactionTrait>(
        db: &C,
        input: AutomationInput,
    ) -> Result<schema::Model, Exception> {
        let name = input.name.trim().to_string();
        if name.is_empty() {
            return Err(Exception::Validation("任务名称不能为空".to_string()));
        }
        let plan_file_path = input
            .planFilePath
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty());
        let prompt = input.prompt.trim().to_string();
        // 绑定了计划文件时，执行依据是计划正文，附加说明可空
        if prompt.is_empty() && plan_file_path.is_none() {
            return Err(Exception::Validation("任务内容不能为空".to_string()));
        }
        let schedule = input.schedule.trim().to_string();
        let timezone = input
            .timezone
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty())
            .unwrap_or_else(|| DEFAULT_TIMEZONE.to_string());
        let enabled = input.enabled.unwrap_or(true);
        let workspace_id = input
            .workspaceId
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty());
        let workspace_path = input
            .workspacePath
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty());
        // 目录必须挂在某个工作区下：只写路径会让执行侧不知道该信哪个
        if workspace_path.is_some() && workspace_id.is_none() {
            return Err(Exception::Validation(
                "指定目录时必须先选工作区".to_string(),
            ));
        }
        let session_mode = input
            .sessionMode
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty())
            .unwrap_or_else(|| SESSION_NEW.to_string());
        if !matches!(
            session_mode.as_str(),
            SESSION_NEW | SESSION_FIXED | SESSION_ASK
        ) {
            return Err(Exception::Validation(format!(
                "不支持的会话绑定：{session_mode}（只有每次新建 / 固定对话 / 执行前选择）"
            )));
        }
        let bound_session = input
            .sessionId
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty());
        if session_mode == SESSION_FIXED && bound_session.is_none() {
            return Err(Exception::Validation(
                "绑定固定对话时必须选择一个会话".to_string(),
            ));
        }
        // 只有 fixed 存会话 id：切回「每次新建」后旧 id 留着，下次改了 owner 还会被误用
        let session_id = if session_mode == SESSION_FIXED {
            bound_session
        } else {
            None
        };
        let approval = input
            .approval
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty())
            .unwrap_or_else(|| APPROVAL_READONLY.to_string());
        if !matches!(approval.as_str(), APPROVAL_READONLY | APPROVAL_AUTO) {
            return Err(Exception::Validation(format!(
                "不支持的执行授权：{approval}（只有只读 / 自动批准）"
            )));
        }
        // 自动批准 = 无人值守的写权限：没有工作目录就只能锁在只读，绝不默认放开整个磁盘
        if approval == APPROVAL_AUTO && workspace_id.is_none() {
            return Err(Exception::Validation(
                "自动批准必须先指定工作目录（把写入范围限制在这个目录内）".to_string(),
            ));
        }
        let owner = input
            .owner
            .unwrap_or_else(|| automation_owner::CLIENT.to_string());
        if !matches!(
            owner.as_str(),
            automation_owner::CLIENT | automation_owner::GOOSE | automation_owner::CLOUD
        ) {
            return Err(Exception::Validation(format!("不支持的执行方：{owner}")));
        }
        // 会话绑定只对「本机执行」有意义：goose / 云端跑在客户端之外，选的会话传不过去
        if owner != automation_owner::CLIENT
            && matches!(session_mode.as_str(), SESSION_FIXED | SESSION_ASK)
        {
            return Err(Exception::Validation(
                "只有本机执行的任务可以绑定会话".to_string(),
            ));
        }
        let run_as_kind = input
            .runAsKind
            .unwrap_or_else(|| automation_run_as::USER.to_string());
        if !matches!(
            run_as_kind.as_str(),
            automation_run_as::USER | automation_run_as::TENANT
        ) {
            return Err(Exception::Validation(format!(
                "不支持的执行身份：{run_as_kind}"
            )));
        }
        let mode = input
            .mode
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty())
            .unwrap_or_else(|| MODE_AGENT.to_string());
        if !matches!(mode.as_str(), MODE_AGENT | MODE_PLAN | MODE_GOAL) {
            return Err(Exception::Validation(format!(
                "不支持的执行模式：{mode}（只有执行 / 计划 / 目标）"
            )));
        }
        let thinking = input
            .thinking
            .map(|value| value.trim().to_lowercase())
            .filter(|value| !value.is_empty())
            .unwrap_or_else(|| THINKING_DEFAULT.to_string());
        if !THINKING_LEVELS.contains(&thinking.as_str()) {
            return Err(Exception::Validation(format!(
                "不支持的思考强度：{thinking}（只有 off / low / medium / high / max）"
            )));
        }
        let goal_budget = input.goalBudget.unwrap_or(DEFAULT_GOAL_BUDGET);
        if !GOAL_BUDGET_OPTIONS.contains(&goal_budget) {
            return Err(Exception::Validation(format!(
                "不支持的目标轮次：{goal_budget}（只有 3 / 6 / 12）"
            )));
        }
        let max_wall_clock_ms = input.maxWallClockMs.unwrap_or(DEFAULT_MAX_WALL_CLOCK_MS);
        if !(MIN_MAX_WALL_CLOCK_MS..=MAX_MAX_WALL_CLOCK_MS).contains(&max_wall_clock_ms) {
            return Err(Exception::Validation(format!(
                "单次最长用时必须在 1 分钟到 6 小时之间（收到 {max_wall_clock_ms} ms）"
            )));
        }
        let max_attempts = input.maxAttempts.unwrap_or(DEFAULT_MAX_ATTEMPTS);
        if !(1..=MAX_ATTEMPTS_LIMIT).contains(&max_attempts) {
            return Err(Exception::Validation(format!(
                "重试次数必须在 1 到 {MAX_ATTEMPTS_LIMIT} 之间（收到 {max_attempts}）"
            )));
        }
        // 只读档下 shell 开关无意义：存成 true 会让「以后切到 auto」时静默获得命令执行权
        let want_shell = input.allowShell.unwrap_or(false);
        let allow_shell = want_shell && approval == APPROVAL_AUTO;
        // shell 能绕过目录守卫（命令串无法静态解析）：没有工作目录时一律不给
        if allow_shell && workspace_path.is_none() {
            return Err(Exception::Validation(
                "允许执行命令时必须指定具体目录（把 cwd 钉在一个目录里）".to_string(),
            ));
        }
        let mut plan_then_goal = input.planThenGoal.unwrap_or(false);
        let provider_id = input
            .providerId
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty());
        let model_id = input
            .modelId
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty());
        // 固定模型必须成对：只写一边会让执行侧猜另一半，不如保存时就拦住
        if provider_id.is_some() != model_id.is_some() {
            return Err(Exception::Validation(
                "固定模型需要同时指定供应商与模型，或都留空跟随当前".to_string(),
            ));
        }
        if plan_file_path.is_some() {
            if workspace_id.is_none() {
                return Err(Exception::Validation(
                    "绑定计划文件必须先指定工作目录".to_string(),
                ));
            }
            if mode == MODE_PLAN {
                return Err(Exception::Validation(
                    "已绑定计划时不能再选「计划」模式（请用执行或目标去落地）".to_string(),
                ));
            }
            // 绑定计划与「计划后执行」互斥：执行依据已是现成计划
            plan_then_goal = false;
        }

        let now = Utc::now().timestamp_millis();
        // 只有本机 worker 需要 next_run_at；其它 owner 由远端排期，这里留空
        let next_run = if enabled && owner == automation_owner::CLIENT {
            Some(Self::toNext(&schedule, &timezone, now)?)
        } else {
            None
        };

        if let Some(id) = input.id.clone() {
            let existing = schema::Entity::find_by_id(id.clone())
                .one(db)
                .await?
                .ok_or_else(|| Exception::NotFound(format!("任务不存在：{id}")))?;
            let mut active: schema::ActiveModel = existing.into();
            active.name = Set(name);
            active.prompt = Set(prompt);
            active.knowledge_space_id = Set(input.knowledgeSpaceId);
            active.workspace_id = Set(workspace_id);
            active.workspace_path = Set(workspace_path);
            active.session_mode = Set(session_mode);
            active.session_id = Set(session_id);
            active.approval = Set(approval);
            active.provider_id = Set(provider_id);
            active.model_id = Set(model_id);
            active.mode = Set(mode);
            active.goal_budget = Set(goal_budget);
            active.plan_then_goal = Set(plan_then_goal);
            active.plan_file_path = Set(plan_file_path);
            active.thinking = Set(thinking);
            active.max_wall_clock_ms = Set(max_wall_clock_ms);
            active.max_attempts = Set(max_attempts);
            active.allow_shell = Set(allow_shell);
            active.schedule = Set(schedule);
            active.timezone = Set(timezone);
            active.enabled = Set(enabled);
            active.owner = Set(owner);
            active.run_as_kind = Set(run_as_kind);
            active.run_as_user_id = Set(input.runAsUserId);
            active.tenant_id = Set(input.tenantId);
            active.next_run_at = Set(next_run);
            active.updated_at = Set(now);
            return Ok(active.update(db).await?);
        }

        let model = schema::Model {
            id: Uuid::new_v4().to_string(),
            name,
            prompt,
            knowledge_space_id: input.knowledgeSpaceId,
            workspace_id: workspace_id,
            workspace_path: workspace_path,
            session_mode: session_mode,
            session_id: session_id,
            approval,
            provider_id: provider_id,
            model_id: model_id,
            mode,
            goal_budget: goal_budget,
            plan_then_goal: plan_then_goal,
            plan_file_path: plan_file_path,
            thinking,
            max_wall_clock_ms,
            max_attempts,
            allow_shell,
            schedule,
            timezone,
            enabled,
            owner,
            run_as_kind: run_as_kind,
            run_as_user_id: input.runAsUserId,
            tenant_id: input.tenantId,
            remote_id: None,
            next_run_at: next_run,
            last_run_at: None,
            last_status: None,
            last_error: None,
            created_at: now,
            updated_at: now,
        };
        // TEXT 主键 + SQLite 下 `insert()` 会再发一次 SELECT，取不到就报错，故用 exec
        schema::Entity::insert(schema::ActiveModel::from(model.clone()))
            .exec(db)
            .await?;
        Ok(model)
    }

    pub async fn toList<C: ConnectionTrait + TransactionTrait>(
        db: &C,
    ) -> Result<Vec<schema::Model>, Exception> {
        Ok(schema::Entity::find()
            .order_by_asc(schema::Column::CreatedAt)
            .all(db)
            .await?)
    }

    /// 按 id 取单个任务：命令层别再 `toList().find` 扫全表
    pub async fn toGet<C: ConnectionTrait + TransactionTrait>(
        db: &C,
        id: String,
    ) -> Result<Option<schema::Model>, Exception> {
        Ok(schema::Entity::find_by_id(id).one(db).await?)
    }

    pub async fn toSetEnabled<C: ConnectionTrait + TransactionTrait>(
        db: &C,
        id: String,
        enabled: bool,
    ) -> Result<schema::Model, Exception> {
        let existing = schema::Entity::find_by_id(id.clone())
            .one(db)
            .await?
            .ok_or_else(|| Exception::NotFound(format!("任务不存在：{id}")))?;
        let now = Utc::now().timestamp_millis();
        // 重新启用要从「现在」重排，否则会把停用期间错过的时间点补跑一遍
        let next_run = if enabled && existing.owner == automation_owner::CLIENT {
            Some(Self::toNext(&existing.schedule, &existing.timezone, now)?)
        } else {
            None
        };
        let mut active: schema::ActiveModel = existing.into();
        active.enabled = Set(enabled);
        active.next_run_at = Set(next_run);
        active.updated_at = Set(now);
        Ok(active.update(db).await?)
    }

    pub async fn toRemove<C: ConnectionTrait + TransactionTrait>(
        db: &C,
        id: String,
    ) -> Result<u64, Exception> {
        // 执行记录靠外键 ON DELETE CASCADE 一起清掉
        let result = schema::Entity::delete_by_id(id).exec(db).await?;
        Ok(result.rows_affected)
    }

    /// 记下「远端（goose）那边同步到了哪一步」。
    ///
    /// `owner=goose` 的排期在 goose 手里，本地这份只是镜像；同步失败把原因写进
    /// `last_error`，用户能在列表里直接看到，而不是只有日志。
    pub async fn toSetRemote<C: ConnectionTrait + TransactionTrait>(
        db: &C,
        id: String,
        remote_id: Option<String>,
        last_error: Option<String>,
    ) -> Result<schema::Model, Exception> {
        let existing = schema::Entity::find_by_id(id.clone())
            .one(db)
            .await?
            .ok_or_else(|| Exception::NotFound(format!("任务不存在：{id}")))?;
        let status = if last_error.is_some() {
            automation_run_status::FAILED
        } else {
            ""
        };
        let mut active: schema::ActiveModel = existing.into();
        active.remote_id = Set(remote_id);
        active.last_error = Set(last_error);
        active.last_status = Set(Some(status.to_string()).filter(|value| !value.is_empty()));
        active.updated_at = Set(Utc::now().timestamp_millis());
        Ok(active.update(db).await?)
    }

    /// 认领到期任务（owner=client）。返回空表示这一轮没事可做。
    pub async fn toClaimDue<C: ConnectionTrait + TransactionTrait>(
        db: &C,
        now_ms: i64,
    ) -> Result<Vec<DueRun>, Exception> {
        let due = schema::Entity::find()
            .filter(schema::Column::Enabled.eq(true))
            .filter(schema::Column::Owner.eq(automation_owner::CLIENT))
            .filter(schema::Column::NextRunAt.lte(now_ms))
            .order_by_asc(schema::Column::NextRunAt)
            .limit(CLAIM_LIMIT)
            .all(db)
            .await?;
        if due.is_empty() {
            return Ok(Vec::new());
        }

        let tx = db.begin().await?;
        let mut claimed = Vec::new();
        for item in due {
            let scheduled_for = item.next_run_at.unwrap_or(now_ms);
            // 表达式在保存时校验过；仍算不出来就停用，不让它每 12 秒刷一次错
            let next = match Self::toNext(&item.schedule, &item.timezone, now_ms.max(scheduled_for))
            {
                Ok(next) => next,
                Err(error) => {
                    let mut broken: schema::ActiveModel = item.into();
                    broken.enabled = Set(false);
                    broken.next_run_at = Set(None);
                    broken.last_status = Set(Some(automation_run_status::FAILED.to_string()));
                    broken.last_error = Set(Some(error.to_string()));
                    broken.updated_at = Set(now_ms);
                    broken.update(&tx).await?;
                    continue;
                }
            };
            let mut active: schema::ActiveModel = item.clone().into();
            active.next_run_at = Set(Some(next));
            active.updated_at = Set(now_ms);
            let automation = active.update(&tx).await?;

            let trigger = if now_ms - scheduled_for > CATCHUP_GRACE_MS {
                automation_trigger_kind::CATCHUP
            } else {
                automation_trigger_kind::SCHEDULE
            };
            if let Some(run) =
                Self::insert_run(&tx, &automation, scheduled_for, trigger, now_ms).await?
            {
                claimed.push(DueRun { automation, run });
            }
        }
        tx.commit().await?;
        Ok(claimed)
    }

    /// 手动执行一次（不看 enabled，也不改 next_run_at）。
    ///
    /// 同一任务已有未结束的执行时直接拒绝：手动与定时前后脚各跑一次会把同一个目录
    /// 写两遍（唯一索引只盖 `scheduledFor`，两者天然不同槽）。
    pub async fn toRunNow<C: ConnectionTrait + TransactionTrait>(
        db: &C,
        id: String,
    ) -> Result<DueRun, Exception> {
        let automation = schema::Entity::find_by_id(id.clone())
            .one(db)
            .await?
            .ok_or_else(|| Exception::NotFound(format!("任务不存在：{id}")))?;
        let busy = run_schema::Entity::find()
            .filter(run_schema::Column::AutomationId.eq(id.clone()))
            .filter(run_schema::Column::Status.is_in([
                automation_run_status::PENDING,
                automation_run_status::RUNNING,
            ]))
            .one(db)
            .await?;
        if busy.is_some() {
            return Err(Exception::Validation(
                "这个任务还有一次执行没结束，等它跑完再手动执行".to_string(),
            ));
        }
        let now = Utc::now().timestamp_millis();
        let run = Self::insert_run(db, &automation, now, automation_trigger_kind::MANUAL, now)
            .await?
            .ok_or_else(|| {
                Exception::Validation("这一毫秒已经触发过一次，请稍后重试".to_string())
            })?;
        Ok(DueRun { automation, run })
    }

    /// 已认领但从未开跑、且超过宽限期的记录（至少一次投递的补救）。
    ///
    /// 事件丢在 WebView 重载那一瞬是现实：只靠 30 分钟收尸，用户看到的是「任务没跑，
    /// 记录还挂着」。这里把它们找回来重发，由前端按 runId 去重。
    /// **不改** `nextRunAt`（已推进过），也不改 `scheduledFor`（同一槽仍然只跑一次）。
    /// 被用户取消过的（`cancelRequestedAt` 有值）不再重投。
    pub async fn toPickPendingRepublish<C: ConnectionTrait + TransactionTrait>(
        db: &C,
        now_ms: i64,
        grace_ms: i64,
        limit: u64,
    ) -> Result<Vec<DueRun>, Exception> {
        let cutoff = now_ms - grace_ms;
        let rows = run_schema::Entity::find()
            .filter(run_schema::Column::Status.eq(automation_run_status::PENDING))
            .filter(run_schema::Column::StartedAt.is_null())
            .filter(run_schema::Column::CancelRequestedAt.is_null())
            .filter(run_schema::Column::ScheduledFor.lt(cutoff))
            .order_by_asc(run_schema::Column::ScheduledFor)
            .limit(limit)
            .all(db)
            .await?;
        let mut picked = Vec::new();
        for run in rows {
            if let Some(automation) = schema::Entity::find_by_id(run.automation_id.clone())
                .one(db)
                .await?
            {
                if automation.owner == automation_owner::CLIENT && automation.enabled {
                    picked.push(DueRun { automation, run });
                }
            }
        }
        Ok(picked)
    }

    /// 回写执行结果。`status` 缺省时按 `error` 推断（旧调用方语义不变）。
    ///
    /// 已经是终态的记录不再改写：成功与失败互相覆盖会让记录和真实结果都不可信。
    /// 取消 / 超时 / 跳过是**独立的终态**，不再用「塞一个 error 假装失败」表达 ——
    /// 否则记录页无法区分「用户停了」与「真的坏了」。
    pub async fn toFinish<C: ConnectionTrait + TransactionTrait>(
        db: &C,
        input: FinishInput,
    ) -> Result<run_schema::Model, Exception> {
        let existing = run_schema::Entity::find_by_id(input.runId.clone())
            .one(db)
            .await?
            .ok_or_else(|| Exception::NotFound(format!("执行记录不存在：{}", input.runId)))?;
        if !matches!(
            existing.status.as_str(),
            automation_run_status::PENDING | automation_run_status::RUNNING
        ) {
            return Ok(existing);
        }

        let has_error = input
            .error
            .as_deref()
            .map(|value| !value.trim().is_empty())
            .unwrap_or(false);
        let status = match input
            .status
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
        {
            Some(value) => {
                if !FINAL_STATUSES.contains(&value) {
                    return Err(Exception::Validation(format!(
                        "不支持的终态：{value}（只有成功 / 失败 / 已取消 / 已超时 / 已跳过）"
                    )));
                }
                value.to_string()
            }
            None if has_error => automation_run_status::FAILED.to_string(),
            None => automation_run_status::SUCCEEDED.to_string(),
        };
        let now = Utc::now().timestamp_millis();

        let mut active: run_schema::ActiveModel = existing.clone().into();
        active.status = Set(status.clone());
        active.output = Set(input.output.map(|value| truncate(&value, OUTPUT_LIMIT)));
        active.error = Set(input.error.map(|value| truncate(&value, ERROR_LIMIT)));
        // 成功不留 errorKind：重试过的记录若最终成功，不能还挂着上一次的 provider
        active.error_kind = Set(if status == automation_run_status::SUCCEEDED {
            None
        } else {
            input
                .errorKind
                .map(|value| truncate(value.trim(), 64))
                .filter(|value| !value.is_empty())
        });
        if let Some(attempt) = input.attempt {
            active.attempt = Set(attempt.clamp(1, MAX_ATTEMPTS_LIMIT));
        }
        if let Some(files) = input.changedFiles {
            let trimmed = files.trim().to_string();
            if !trimmed.is_empty() {
                active.changed_files = Set(Some(truncate(&trimmed, CHANGED_FILES_LIMIT)));
            }
        }
        active.finished_at = Set(Some(now));
        let run = active.update(db).await?;

        if let Some(automation) = schema::Entity::find_by_id(existing.automation_id.clone())
            .one(db)
            .await?
        {
            let mut active: schema::ActiveModel = automation.into();
            active.last_status = Set(Some(status));
            active.last_error = Set(run.error.clone());
            active.last_run_at = Set(run.started_at.or(Some(now)));
            active.updated_at = Set(now);
            active.update(db).await?;
        }
        Ok(run)
    }

    /// 用户主动停止一次执行（记录层）。
    ///
    /// 真正打断会话由前端对内存里的运行发起；落库的意义是**跟重启可见** ——
    /// WebView 重载后重投逻辑看到 `cancelRequestedAt` 就不会把这条再拉起来。
    pub async fn toCancelRun<C: ConnectionTrait + TransactionTrait>(
        db: &C,
        run_id: String,
        reason: Option<String>,
    ) -> Result<run_schema::Model, Exception> {
        let existing = run_schema::Entity::find_by_id(run_id.clone())
            .one(db)
            .await?
            .ok_or_else(|| Exception::NotFound(format!("执行记录不存在：{run_id}")))?;
        if !matches!(
            existing.status.as_str(),
            automation_run_status::PENDING | automation_run_status::RUNNING
        ) {
            return Ok(existing);
        }
        let now = Utc::now().timestamp_millis();
        let message = reason
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty())
            .unwrap_or_else(|| "已取消".to_string());

        let mut active: run_schema::ActiveModel = existing.clone().into();
        active.status = Set(automation_run_status::CANCELLED.to_string());
        active.error_kind = Set(Some(run_error_kind::CANCELLED.to_string()));
        active.error = Set(Some(truncate(&message, ERROR_LIMIT)));
        active.cancel_requested_at = Set(Some(now));
        active.finished_at = Set(Some(now));
        let run = active.update(db).await?;

        if let Some(automation) = schema::Entity::find_by_id(existing.automation_id.clone())
            .one(db)
            .await?
        {
            let mut active: schema::ActiveModel = automation.into();
            active.last_status = Set(Some(automation_run_status::CANCELLED.to_string()));
            active.last_error = Set(run.error.clone());
            active.last_run_at = Set(run.started_at.or(Some(now)));
            active.updated_at = Set(now);
            active.update(db).await?;
        }
        Ok(run)
    }

    /// 真正开跑时把 `started_at` 补成现在。
    ///
    /// claim 写的是「排队开始」的时间：串行队列里后来者会把排队时间算进耗时，
    /// 排队超过 30 分钟还会被 `toReapStale` 当成「没回写」直接判失败。前端开跑前调一次。
    pub async fn toTouchRun<C: ConnectionTrait + TransactionTrait>(
        db: &C,
        run_id: String,
    ) -> Result<run_schema::Model, Exception> {
        let existing = run_schema::Entity::find_by_id(run_id.clone())
            .one(db)
            .await?
            .ok_or_else(|| Exception::NotFound(format!("执行记录不存在：{run_id}")))?;
        if existing.status != automation_run_status::RUNNING
            && existing.status != automation_run_status::PENDING
        {
            return Err(Exception::Validation(
                "这条执行记录已经结束，不能再开跑".to_string(),
            ));
        }
        let mut active: run_schema::ActiveModel = existing.into();
        active.status = Set(automation_run_status::RUNNING.to_string());
        active.started_at = Set(Some(Utc::now().timestamp_millis()));
        Ok(active.update(db).await?)
    }

    /// 补写会话回链 / 阶段：开会话后写 `session_id`，流水线切阶段写 `phase`。
    ///
    /// 已结束的记录仍允许补 `session_id`（finish 与开会话可能并发），但 `phase` 只在仍 running 时改。
    pub async fn toPatchRun<C: ConnectionTrait + TransactionTrait>(
        db: &C,
        input: PatchRunInput,
    ) -> Result<run_schema::Model, Exception> {
        let existing = run_schema::Entity::find_by_id(input.runId.clone())
            .one(db)
            .await?
            .ok_or_else(|| Exception::NotFound(format!("执行记录不存在：{}", input.runId)))?;
        let mut active: run_schema::ActiveModel = existing.clone().into();
        if let Some(session_id) = input.sessionId {
            let trimmed = session_id.trim().to_string();
            if !trimmed.is_empty() {
                active.session_id = Set(Some(trimmed));
            }
        }
        if let Some(phase) = input.phase {
            let trimmed = phase.trim().to_string();
            if !matches!(trimmed.as_str(), MODE_AGENT | MODE_PLAN | MODE_GOAL) {
                return Err(Exception::Validation(format!(
                    "不支持的执行阶段：{trimmed}"
                )));
            }
            if existing.status != automation_run_status::RUNNING
                && existing.status != automation_run_status::PENDING
            {
                return Err(Exception::Validation(
                    "这条执行记录已经结束，不能再改阶段".to_string(),
                ));
            }
            active.phase = Set(Some(trimmed));
        }
        Ok(active.update(db).await?)
    }

    /// 收尸：running 记录超过阈值还没回写就标失败。两条分支缺一不可：
    ///
    /// 1. `started_at < 截止点` —— 开跑了但没回写（会话中断、应用被杀）；
    /// 2. `started_at IS NULL AND scheduled_for < 截止点` —— **认领了却从来没开跑**。
    ///    事件丢在 WebView 重载 / 监听未就绪的那一瞬，认领时不再写 started_at，
    ///    而 SQL 里 `NULL < 截止点` 不成立 —— 只写分支 1 的话这条记录会永远停在
    ///    「执行中」，用户看到的就是「任务没跑，记录还一直转圈」。
    pub async fn toReapStale<C: ConnectionTrait + TransactionTrait>(
        db: &C,
        now_ms: i64,
        stale_ms: i64,
    ) -> Result<u64, Exception> {
        let cutoff = now_ms - stale_ms;
        let stale = run_schema::Entity::find()
            .filter(run_schema::Column::Status.is_in([
                automation_run_status::PENDING,
                automation_run_status::RUNNING,
            ]))
            .filter(
                sea_orm::Condition::any()
                    .add(run_schema::Column::StartedAt.lt(cutoff))
                    .add(
                        sea_orm::Condition::all()
                            .add(run_schema::Column::StartedAt.is_null())
                            .add(run_schema::Column::ScheduledFor.lt(cutoff)),
                    ),
            )
            .all(db)
            .await?;
        let mut reaped = 0;
        for run in stale {
            // 有 `startedAt` = 真开跑过却没回写：绝大多数是卡在工具/模型上超时；
            // 没有 = 认领了但从没开跑：事件丢了，属于「丢失」而不是「跑超时」。
            let (status, error_kind, message) = if run.started_at.is_none() {
                (
                    automation_run_status::FAILED,
                    run_error_kind::LOST,
                    "任务没有被执行（应用没在跑或页面正在重载），已标记失败",
                )
            } else {
                (
                    automation_run_status::TIMEOUT,
                    run_error_kind::DEADLINE,
                    "执行超过最长用时仍未回写结果（应用退出或会话中断），已标记超时",
                )
            };
            let mut active: run_schema::ActiveModel = run.clone().into();
            active.status = Set(status.to_string());
            active.error_kind = Set(Some(error_kind.to_string()));
            active.error = Set(Some(message.to_string()));
            active.finished_at = Set(Some(now_ms));
            active.update(db).await?;
            if let Some(automation) = schema::Entity::find_by_id(run.automation_id.clone())
                .one(db)
                .await?
            {
                let mut active: schema::ActiveModel = automation.into();
                active.last_status = Set(Some(status.to_string()));
                active.last_error = Set(Some(message.to_string()));
                active.updated_at = Set(now_ms);
                active.update(db).await?;
            }
            reaped += 1;
        }
        Ok(reaped)
    }

    pub async fn toListRuns<C: ConnectionTrait + TransactionTrait>(
        db: &C,
        automation_id: Option<String>,
        limit: Option<u64>,
    ) -> Result<Vec<run_schema::Model>, Exception> {
        let mut query = run_schema::Entity::find();
        // 任务详情传 Some(任务 id)，页面级「全部记录」传 None 拿最近 N 条（跨任务）
        if let Some(id) = automation_id {
            query = query.filter(run_schema::Column::AutomationId.eq(id));
        }
        Ok(query
            // 按任务过滤（若指定）已在上面完成，这里只定序与限量
            .order_by_desc(run_schema::Column::ScheduledFor)
            .limit(limit.unwrap_or(20).clamp(1, 200))
            .all(db)
            .await?)
    }

    /// 落一条执行记录并把任务上的「上一次」改成 running；同一 (任务, 计划时间) 只落一条
    async fn insert_run<C: ConnectionTrait>(
        db: &C,
        automation: &schema::Model,
        scheduled_for: i64,
        trigger: &str,
        now_ms: i64,
    ) -> Result<Option<run_schema::Model>, Exception> {
        let existing = run_schema::Entity::find()
            .filter(run_schema::Column::AutomationId.eq(automation.id.clone()))
            .filter(run_schema::Column::ScheduledFor.eq(scheduled_for))
            .one(db)
            .await?;
        if existing.is_some() {
            return Ok(None);
        }

        let model = run_schema::Model {
            id: Uuid::new_v4().to_string(),
            automation_id: automation.id.clone(),
            scheduled_for: scheduled_for,
            trigger_kind: trigger.to_string(),
            run_as_kind: automation.run_as_kind.clone(),
            run_as_user_id: automation.run_as_user_id.clone(),
            // 认领 ≠ 开跑：真正的开始时间由前端就绪后调 `toTouchRun` 补写。
            // 这里留 NULL，才能把「事件丢了、从未执行」与「跑过但没回写」区分开
            // （见 `toReapStale` 的两条分支）。
            started_at: None,
            finished_at: None,
            // 认领 ≠ 开跑：先落 014 排队，前端就绪后才 `toTouchRun` 转 015 并补 `startedAt`。
            // 记录页因此不会把「排队中」显示成「执行中」，重投也有明确的目标行。
            status: automation_run_status::PENDING.to_string(),
            error_kind: None,
            attempt: 1,
            // 墙钟截止在这里就算好：前端拿到 due 事件时直接按它起超时，不用再猜
            deadline_at: Some(now_ms.saturating_add(automation.max_wall_clock_ms)),
            cancel_requested_at: None,
            changed_files: None,
            session_id: None,
            // 流水线 / 单模式的首阶段由前端开会话后写；这里先按任务定义给个起点
            phase: Some(if automation.plan_then_goal {
                MODE_PLAN.to_string()
            } else {
                automation.mode.clone()
            }),
            output: None,
            error: None,
            created_at: now_ms,
        };
        run_schema::Entity::insert(run_schema::ActiveModel::from(model.clone()))
            .exec(db)
            .await?;

        let mut active: schema::ActiveModel = automation.clone().into();
        active.last_run_at = Set(Some(now_ms));
        active.last_status = Set(Some(automation_run_status::RUNNING.to_string()));
        active.last_error = Set(None);
        active.updated_at = Set(now_ms);
        active.update(db).await?;
        Ok(Some(model))
    }
}

/// crontab 的日字段里 `L` = 当月最后一天（2 月按 28 / 29 天）。`cron` crate 不支持，
/// 这里在交给它之前自己算 —— 否则用户选「每月最后一天」只能退化成「每月 31 号」，
/// 2 / 4 / 6 / 9 / 11 月会被静默跳过，而界面上看不出任何异常。
///
/// 只认 5 段表达式（分 时 L 月 周）：带秒的写法没有可视化入口，也不属于标准 crontab。
/// 返回 `None` 表示日字段不是 `L`，调用方继续走 `cron` crate。
fn next_last_day(
    schedule: &str,
    zone: &Tz,
    after: &DateTime<Tz>,
) -> Result<Option<i64>, Exception> {
    let fields: Vec<&str> = schedule.split_whitespace().collect();
    let day_index = match fields.len() {
        5 => 2,
        6 | 7 => 3,
        _ => return Ok(None),
    };
    if !fields[day_index].eq_ignore_ascii_case("L") {
        return Ok(None);
    }
    if fields.len() != 5 {
        return Err(Exception::Validation(
            "「每月最后一天」请用 5 段表达式：分 时 L 月 周".to_string(),
        ));
    }
    let minute = last_day_ordinal(fields[0], "分钟", 59)?;
    let hour = last_day_ordinal(fields[1], "小时", 23)?;
    // 同时限定星期没有确定语义（是「最后一天且周一」还是「最后一个周一」？），直接拒绝
    if fields[4] != "*" {
        return Err(Exception::Validation(
            "「每月最后一天」不能再限定星期".to_string(),
        ));
    }
    let months = last_day_months(fields[3])?;

    // 往后找 24 个月：月份限定到某一个月时（如 `L 3`）也够找到下一个
    for step in 0..=24i32 {
        let cursor = after.year() * 12 + after.month0() as i32 + step;
        let year = cursor.div_euclid(12);
        let month = cursor.rem_euclid(12) as u32 + 1;
        if let Some(allowed) = months.as_ref() {
            if !allowed.contains(&month) {
                continue;
            }
        }
        let Some(day) = last_day_of_month(year, month) else {
            continue;
        };
        let Some(naive) = NaiveDate::from_ymd_opt(year, month, day)
            .and_then(|date| date.and_hms_opt(hour, minute, 0))
        else {
            continue;
        };
        let Some(candidate) = resolve_local(zone, naive) else {
            continue;
        };
        if candidate.timestamp_millis() > after.timestamp_millis() {
            return Ok(Some(candidate.timestamp_millis()));
        }
    }
    Err(Exception::Validation("这个表达式不会再触发".to_string()))
}

/// 「最后一天」里只接受单个数字（`*` / 步进 / 区间留给「自定义」）
fn last_day_ordinal(field: &str, name: &str, max: u32) -> Result<u32, Exception> {
    let value = field.parse::<u32>().map_err(|_| {
        Exception::Validation(format!("「每月最后一天」的{name}只支持单个数字：{field}"))
    })?;
    if value > max {
        return Err(Exception::Validation(format!(
            "「每月最后一天」的{name}超出范围：{field}"
        )));
    }
    Ok(value)
}

/// 月字段：`*` → 每个月；`3` / `3,6,9` → 限定到这些月份
fn last_day_months(field: &str) -> Result<Option<Vec<u32>>, Exception> {
    if field == "*" {
        return Ok(None);
    }
    let mut months = Vec::new();
    for part in field.split(',') {
        let month = last_day_ordinal(part, "月份", 12)?;
        if month == 0 {
            return Err(Exception::Validation(format!("月份里没有 0：{field}")));
        }
        months.push(month);
    }
    Ok(Some(months))
}

fn last_day_of_month(year: i32, month: u32) -> Option<u32> {
    let (next_year, next_month) = if month == 12 {
        (year + 1, 1)
    } else {
        (year, month + 1)
    };
    NaiveDate::from_ymd_opt(next_year, next_month, 1)
        .and_then(|first| first.pred_opt())
        .map(|last| last.day())
}

/// 本地时间 → 带时区时间。夏令时整段跳过的那个小时（`LocalResult::None`）往后挪一小时，
/// 别让这个月的任务凭空消失。
fn resolve_local(zone: &Tz, naive: NaiveDateTime) -> Option<DateTime<Tz>> {
    match zone.from_local_datetime(&naive) {
        LocalResult::Single(value) => Some(value),
        LocalResult::Ambiguous(first, _) => Some(first),
        LocalResult::None => zone
            .from_local_datetime(&(naive + Duration::hours(1)))
            .earliest(),
    }
}

/// `cron` crate 要求带秒（6–7 段），而用户习惯 5 段 crontab：补一个 `0` 秒再解析。
fn expand(schedule: &str) -> Result<String, Exception> {
    let fields: Vec<&str> = schedule.split_whitespace().collect();
    match fields.len() {
        5 => Ok(format!("0 {}", fields.join(" "))),
        6 | 7 => Ok(fields.join(" ")),
        _ => Err(Exception::Validation(
            "定时表达式需要 5 段：分 时 日 月 周".to_string(),
        )),
    }
}

fn truncate(value: &str, limit: usize) -> String {
    if value.len() <= limit {
        return value.to_string();
    }
    // 按字符切，避免把多字节汉字截断成乱码
    value.chars().take(limit).collect()
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use chrono::{Datelike, Timelike};
    use sea_orm::Database;

    use super::*;

    async fn fresh_db() -> Arc<sea_orm::DatabaseConnection> {
        let db = Database::connect("sqlite::memory:")
            .await
            .expect("in-memory sqlite");
        let connection = Arc::new(db);
        cogito_database::migration::run(&connection)
            .await
            .expect("migration should succeed");
        connection
    }

    fn at(y: i32, m: u32, d: u32, h: u32, min: u32) -> i64 {
        Utc.with_ymd_and_hms(y, m, d, h, min, 0)
            .single()
            .expect("合法时间")
            .timestamp_millis()
    }

    fn input(schedule: &str) -> AutomationInput {
        AutomationInput {
            id: None,
            name: "每日整理".to_string(),
            prompt: "整理昨天的知识库变更".to_string(),
            knowledgeSpaceId: None,
            workspaceId: None,
            workspacePath: None,
            sessionMode: None,
            sessionId: None,
            approval: None,
            providerId: None,
            modelId: None,
            mode: None,
            goalBudget: None,
            planThenGoal: None,
            planFilePath: None,
            thinking: None,
            maxWallClockMs: None,
            maxAttempts: None,
            allowShell: None,
            schedule: schedule.to_string(),
            timezone: Some("Asia/Shanghai".to_string()),
            enabled: Some(true),
            owner: None,
            runAsKind: None,
            runAsUserId: None,
            tenantId: None,
        }
    }

    #[test]
    fn five_field_cron_is_interpreted_in_task_timezone() {
        // 2026-10-27 08:00 CST 之后的下一次 09:00 = 01:00 UTC
        let after = at(2026, 10, 27, 0, 0);
        let next = Service::toNext("0 9 * * *", "Asia/Shanghai", after).expect("应能算出下一次");
        assert_eq!(next, at(2026, 10, 27, 1, 0));
        // 同一个表达式在纽约（当时 UTC-4）是 13:00 UTC
        let ny = Service::toNext("0 9 * * *", "America/New_York", after).expect("应能算出下一次");
        assert_eq!(ny, at(2026, 10, 27, 13, 0));
    }

    #[test]
    fn cron_with_seconds_is_accepted_too() {
        let after = at(2026, 10, 27, 0, 0);
        let next = Service::toNext("30 0 9 * * *", "Asia/Shanghai", after).expect("6 段也应接受");
        let local = Utc.timestamp_millis_opt(next).single().expect("合法时间");
        assert_eq!((local.hour(), local.minute(), local.second()), (1, 0, 30));
    }

    #[test]
    fn bad_schedule_and_timezone_are_rejected() {
        let after = at(2026, 10, 27, 0, 0);
        assert!(Service::toNext("每分钟", "Asia/Shanghai", after).is_err());
        assert!(Service::toNext("0 9 * *", "Asia/Shanghai", after).is_err());
        assert!(Service::toNext("0 9 * * *", "Mars/Base", after).is_err());
    }

    #[test]
    fn last_day_of_month_follows_the_calendar() {
        let zone = "Asia/Shanghai";
        // 1 / 2 / 4 月分别是 31 / 28 / 30 天：不能固化成某一个数字
        assert_eq!(
            Service::toNext("0 9 L * *", zone, at(2026, 1, 15, 0, 0)).expect("1 月最后一天"),
            at(2026, 1, 31, 1, 0)
        );
        assert_eq!(
            Service::toNext("0 9 L * *", zone, at(2026, 2, 1, 0, 0)).expect("2 月最后一天"),
            at(2026, 2, 28, 1, 0)
        );
        assert_eq!(
            Service::toNext("0 9 L * *", zone, at(2026, 4, 1, 0, 0)).expect("4 月最后一天"),
            at(2026, 4, 30, 1, 0)
        );
        // 闰年 2 月是 29 号
        assert_eq!(
            Service::toNext("0 9 L * *", zone, at(2028, 2, 1, 0, 0)).expect("闰年 2 月最后一天"),
            at(2028, 2, 29, 1, 0)
        );
        // 严格晚于 after：正好落在触发点上要跳到下个月
        assert_eq!(
            Service::toNext("0 9 L * *", zone, at(2026, 1, 31, 1, 0)).expect("跳过已发生的时刻"),
            at(2026, 2, 28, 1, 0)
        );
        // 月份限定：3 月最后一天，跨年也要找得到
        assert_eq!(
            Service::toNext("0 9 L 3 *", zone, at(2026, 4, 1, 0, 0)).expect("限定 3 月"),
            at(2027, 3, 31, 1, 0)
        );
        // 时区跟随任务：纽约 09:00 落到 UTC 13:00（2026-03 已过 DST 切换）
        assert_eq!(
            Service::toNext("0 9 L * *", "America/New_York", at(2026, 4, 1, 0, 0))
                .expect("纽约时区"),
            at(2026, 4, 30, 13, 0)
        );
    }

    #[test]
    fn last_day_rejects_shapes_it_cannot_honour() {
        let after = at(2026, 10, 27, 0, 0);
        // 同一天既最后一天又限定星期：语义不确定，宁可报错
        assert!(Service::toNext("0 9 L * 1", "Asia/Shanghai", after).is_err());
        // 带秒的写法没有可视化入口，别默默按别的意思跑
        assert!(Service::toNext("0 0 9 L * *", "Asia/Shanghai", after).is_err());
        // 范围 / 步进不在面板里，也不假装支持
        assert!(Service::toNext("0 9 L-1 * *", "Asia/Shanghai", after).is_err());
        assert!(Service::toNext("0 9 L 3-6 *", "Asia/Shanghai", after).is_err());
        assert!(Service::toNext("0 25 L * *", "Asia/Shanghai", after).is_err());
    }

    #[tokio::test]
    async fn save_validates_and_schedules() {
        let db = fresh_db().await;
        let mut bad = input("0 9 * * *");
        bad.prompt = "   ".to_string();
        assert!(Service::toSave(db.as_ref(), bad).await.is_err());

        let broken = input("不是 cron");
        assert!(Service::toSave(db.as_ref(), broken).await.is_err());

        let saved = Service::toSave(db.as_ref(), input("0 9 * * *"))
            .await
            .expect("保存成功");
        assert!(saved.next_run_at.is_some(), "启用中的 client 任务要有排期");
        assert_eq!(saved.owner, automation_owner::CLIENT);
        assert_eq!(saved.run_as_kind, automation_run_as::USER);

        // 停用后不再排期
        let off = Service::toSetEnabled(db.as_ref(), saved.id.clone(), false)
            .await
            .expect("停用成功");
        assert!(!off.enabled);
        assert!(off.next_run_at.is_none());
    }

    #[tokio::test]
    async fn claim_runs_once_and_advances_schedule() {
        let db = fresh_db().await;
        let saved = Service::toSave(db.as_ref(), input("0 9 * * *"))
            .await
            .expect("保存成功");

        // 未到期：什么都不认领
        assert!(
            Service::toClaimDue(db.as_ref(), saved.next_run_at.unwrap() - 1)
                .await
                .expect("claim 成功")
                .is_empty()
        );
        let due_at = saved.next_run_at.unwrap();
        let claimed = Service::toClaimDue(db.as_ref(), due_at)
            .await
            .expect("claim 成功");
        assert_eq!(claimed.len(), 1);
        assert_eq!(
            claimed[0].run.trigger_kind,
            automation_trigger_kind::SCHEDULE
        );
        // 认领 ≠ 开跑：先落 014 排队，等前端 `toTouchRun` 转 015
        assert_eq!(claimed[0].run.status, automation_run_status::PENDING);
        assert!(
            claimed[0].run.deadline_at.is_some(),
            "认领时就要算出墙钟截止，前端才能据此超时"
        );
        assert_eq!(claimed[0].run.scheduled_for, due_at);
        assert!(
            claimed[0].automation.next_run_at.unwrap() > due_at,
            "排期要往前推"
        );

        // 同一时刻再 tick：不得重复
        assert!(
            Service::toClaimDue(db.as_ref(), due_at)
                .await
                .expect("claim 成功")
                .is_empty()
        );
    }

    #[tokio::test]
    async fn missed_slots_only_run_once_as_catchup() {
        let db = fresh_db().await;
        let saved = Service::toSave(db.as_ref(), input("0 9 * * *"))
            .await
            .expect("保存成功");
        // 模拟应用关了三天：直接拿很晚的 now 去 claim
        let much_later = saved.next_run_at.unwrap() + 3 * 24 * 3600 * 1000;
        let claimed = Service::toClaimDue(db.as_ref(), much_later)
            .await
            .expect("claim 成功");
        assert_eq!(claimed.len(), 1, "错过多少轮都只补一次");
        assert_eq!(
            claimed[0].run.trigger_kind,
            automation_trigger_kind::CATCHUP
        );
        assert!(claimed[0].automation.next_run_at.unwrap() > much_later);
    }

    #[tokio::test]
    async fn finish_writes_back_to_run_and_automation() {
        let db = fresh_db().await;
        let saved = Service::toSave(db.as_ref(), input("0 9 * * *"))
            .await
            .expect("保存成功");
        let claimed = Service::toClaimDue(db.as_ref(), saved.next_run_at.unwrap())
            .await
            .expect("claim 成功");
        let run = claimed[0].run.clone();

        let done = Service::toFinish(
            db.as_ref(),
            FinishInput {
                runId: run.id.clone(),
                status: None,
                output: Some("整理完成".to_string()),
                error: None,
                errorKind: None,
                attempt: None,
                changedFiles: None,
            },
        )
        .await
        .expect("回写成功");
        assert_eq!(done.status, automation_run_status::SUCCEEDED);
        assert_eq!(done.output.as_deref(), Some("整理完成"));
        assert!(done.finished_at.is_some());

        let list = Service::toList(db.as_ref()).await.expect("列出任务");
        assert_eq!(
            list[0].last_status.as_deref(),
            Some(automation_run_status::SUCCEEDED)
        );
    }

    #[tokio::test]
    async fn manual_run_works_even_when_disabled() {
        let db = fresh_db().await;
        let saved = Service::toSave(db.as_ref(), input("0 9 * * *"))
            .await
            .expect("保存成功");
        let disabled = Service::toSetEnabled(db.as_ref(), saved.id.clone(), false)
            .await
            .expect("停用成功");

        let due = Service::toRunNow(db.as_ref(), disabled.id.clone())
            .await
            .expect("手动执行应可用");
        assert_eq!(due.run.trigger_kind, automation_trigger_kind::MANUAL);
        // 手动执行不改排期
        let after = Service::toList(db.as_ref()).await.expect("列出任务");
        assert!(after[0].next_run_at.is_none());
    }

    #[tokio::test]
    async fn stale_running_runs_are_reaped() {
        let db = fresh_db().await;
        let saved = Service::toSave(db.as_ref(), input("0 9 * * *"))
            .await
            .expect("保存成功");
        let claimed = Service::toClaimDue(db.as_ref(), saved.next_run_at.unwrap())
            .await
            .expect("claim 成功");
        // 认领时不再写开跑时间（认领 ≠ 开跑），这里按真实流程补写一次
        Service::toTouchRun(db.as_ref(), claimed[0].run.id.clone())
            .await
            .expect("补写开跑时间");
        let started = Service::toListRuns(db.as_ref(), Some(saved.id.clone()), None)
            .await
            .expect("读回记录")[0]
            .started_at
            .expect("开跑时间已补写");

        // 刚跑完还没回写：不算陈旧
        assert_eq!(
            Service::toReapStale(db.as_ref(), started + 1_000, 60_000)
                .await
                .expect("收尸成功"),
            0
        );
        assert_eq!(
            Service::toReapStale(db.as_ref(), started + 120_000, 60_000)
                .await
                .expect("收尸成功"),
            1
        );
        let runs = Service::toListRuns(db.as_ref(), Some(saved.id.clone()), None)
            .await
            .expect("列出记录");
        // 跑过却没回写 = 超时，不是「失败」：两者的处置完全不同
        assert_eq!(runs[0].status, automation_run_status::TIMEOUT);
        assert_eq!(
            runs[0].error_kind.as_deref(),
            Some(run_error_kind::DEADLINE)
        );
        assert!(runs[0].error.is_some());
    }

    #[tokio::test]
    async fn remove_cascades_runs() {
        let db = fresh_db().await;
        let saved = Service::toSave(db.as_ref(), input("0 9 * * *"))
            .await
            .expect("保存成功");
        Service::toRunNow(db.as_ref(), saved.id.clone())
            .await
            .expect("手动执行");

        assert_eq!(
            Service::toRemove(db.as_ref(), saved.id.clone())
                .await
                .expect("删除成功"),
            1
        );
        assert!(
            Service::toListRuns(db.as_ref(), Some(saved.id), None)
                .await
                .expect("列出记录")
                .is_empty(),
            "执行记录应随任务级联删除"
        );
    }

    #[tokio::test]
    async fn approval_and_workspace_are_persisted() {
        let db = fresh_db().await;
        let mut draft = input("0 9 * * *");
        draft.approval = Some(APPROVAL_AUTO.to_string());
        draft.workspaceId = Some("ws-1".to_string());
        let saved = Service::toSave(db.as_ref(), draft).await.expect("保存成功");
        assert_eq!(saved.approval, APPROVAL_AUTO);
        assert_eq!(saved.workspace_id.as_deref(), Some("ws-1"));

        // 缺省只读：老任务、以及没显式选过授权的任务都锁在只读
        let plain = Service::toSave(db.as_ref(), input("0 9 * * *"))
            .await
            .expect("保存成功");
        assert_eq!(plain.approval, APPROVAL_READONLY);
        assert!(plain.workspace_id.is_none());
    }

    #[tokio::test]
    async fn auto_approval_requires_workspace_and_ask_is_rejected() {
        let db = fresh_db().await;
        // 自动批准 = 无人值守的写权限：没有工作目录就不许放开
        let mut no_workspace = input("0 9 * * *");
        no_workspace.approval = Some(APPROVAL_AUTO.to_string());
        assert!(Service::toSave(db.as_ref(), no_workspace).await.is_err());

        // 任务里没有「询问审批」：没人能应答
        let mut asking = input("0 9 * * *");
        asking.approval = Some("ask".to_string());
        assert!(Service::toSave(db.as_ref(), asking).await.is_err());
    }

    #[tokio::test]
    async fn allow_shell_needs_auto_approval_and_a_concrete_directory() {
        let db = fresh_db().await;
        // 只读档下 shell 开关无意义：静默存成 false，避免「以后切 auto」时突然获得命令执行权
        let mut readonly_shell = input("0 9 * * *");
        readonly_shell.allowShell = Some(true);
        let saved = Service::toSave(db.as_ref(), readonly_shell)
            .await
            .expect("保存成功");
        assert!(!saved.allow_shell);

        // 自动批准但没指定具体目录：命令的 cwd 无从钉住，直接拒存
        let mut auto_no_dir = input("0 9 * * *");
        auto_no_dir.approval = Some(APPROVAL_AUTO.to_string());
        auto_no_dir.workspaceId = Some("ws-1".to_string());
        auto_no_dir.allowShell = Some(true);
        assert!(Service::toSave(db.as_ref(), auto_no_dir).await.is_err());

        // 自动批准 + 指定目录：允许
        let mut auto_with_dir = input("0 9 * * *");
        auto_with_dir.approval = Some(APPROVAL_AUTO.to_string());
        auto_with_dir.workspaceId = Some("ws-1".to_string());
        auto_with_dir.workspacePath = Some("D:/work/project".to_string());
        auto_with_dir.allowShell = Some(true);
        let saved = Service::toSave(db.as_ref(), auto_with_dir)
            .await
            .expect("保存成功");
        assert!(saved.allow_shell);
    }

    #[tokio::test]
    async fn wall_clock_and_attempts_are_validated() {
        let db = fresh_db().await;
        let mut too_short = input("0 9 * * *");
        too_short.maxWallClockMs = Some(1_000);
        assert!(Service::toSave(db.as_ref(), too_short).await.is_err());

        let mut too_many = input("0 9 * * *");
        too_many.maxAttempts = Some(9);
        assert!(Service::toSave(db.as_ref(), too_many).await.is_err());

        // 缺省值：30 分钟 / 2 次
        let saved = Service::toSave(db.as_ref(), input("0 9 * * *"))
            .await
            .expect("保存成功");
        assert_eq!(saved.max_wall_clock_ms, DEFAULT_MAX_WALL_CLOCK_MS);
        assert_eq!(saved.max_attempts, DEFAULT_MAX_ATTEMPTS);
        assert!(!saved.allow_shell);
    }

    #[tokio::test]
    async fn cancel_marks_run_cancelled_and_blocks_republish() {
        let db = fresh_db().await;
        let saved = Service::toSave(db.as_ref(), input("0 9 * * *"))
            .await
            .expect("保存成功");
        let claimed = Service::toClaimDue(db.as_ref(), saved.next_run_at.unwrap())
            .await
            .expect("claim 成功");
        let run = claimed[0].run.clone();

        let cancelled = Service::toCancelRun(db.as_ref(), run.id.clone(), Some("用户停了".into()))
            .await
            .expect("取消成功");
        assert_eq!(cancelled.status, automation_run_status::CANCELLED);
        assert_eq!(
            cancelled.error_kind.as_deref(),
            Some(run_error_kind::CANCELLED)
        );
        assert!(cancelled.cancel_requested_at.is_some());
        assert!(cancelled.finished_at.is_some());

        // 取消后前端才回写：终态不再改（幂等保护）
        let done = Service::toFinish(
            db.as_ref(),
            FinishInput {
                runId: run.id.clone(),
                status: Some(automation_run_status::SUCCEEDED.to_string()),
                output: Some("其实跑完了".to_string()),
                error: None,
                errorKind: None,
                attempt: None,
                changedFiles: None,
            },
        )
        .await
        .expect("回写应幂等");
        assert_eq!(done.status, automation_run_status::CANCELLED);

        // 已被取消的记录不会被重投再拉起来
        let republished = Service::toPickPendingRepublish(
            db.as_ref(),
            run.scheduled_for + 600_000,
            REPUBLISH_GRACE_MS,
            5,
        )
        .await
        .expect("查重投成功");
        assert!(republished.is_empty(), "取消过的记录不该被重投");
    }

    #[tokio::test]
    async fn pending_runs_are_republished_after_grace() {
        let db = fresh_db().await;
        let saved = Service::toSave(db.as_ref(), input("0 9 * * *"))
            .await
            .expect("保存成功");
        let claimed = Service::toClaimDue(db.as_ref(), saved.next_run_at.unwrap())
            .await
            .expect("claim 成功");
        let run = claimed[0].run.clone();
        assert_eq!(run.status, automation_run_status::PENDING);

        // 宽限期内不重投：前端可能只是刚拿到事件
        let early = Service::toPickPendingRepublish(
            db.as_ref(),
            run.scheduled_for + 1_000,
            REPUBLISH_GRACE_MS,
            5,
        )
        .await
        .expect("查重投成功");
        assert!(early.is_empty());

        let later = Service::toPickPendingRepublish(
            db.as_ref(),
            run.scheduled_for + REPUBLISH_GRACE_MS + 1_000,
            REPUBLISH_GRACE_MS,
            5,
        )
        .await
        .expect("查重投成功");
        assert_eq!(later.len(), 1);
        assert_eq!(later[0].run.id, run.id);
    }

    #[tokio::test]
    async fn run_now_is_rejected_while_a_run_is_in_flight() {
        let db = fresh_db().await;
        let saved = Service::toSave(db.as_ref(), input("0 9 * * *"))
            .await
            .expect("保存成功");
        Service::toRunNow(db.as_ref(), saved.id.clone())
            .await
            .expect("第一次手动执行");

        // 同一任务还有未结束的执行：手动再点一次会把同一目录写两遍
        assert!(
            Service::toRunNow(db.as_ref(), saved.id.clone())
                .await
                .is_err()
        );

        // 手工结束掉之后可以再跑
        let runs = Service::toListRuns(db.as_ref(), Some(saved.id.clone()), None)
            .await
            .expect("列出记录");
        Service::toCancelRun(db.as_ref(), runs[0].id.clone(), None)
            .await
            .expect("取消成功");
        Service::toRunNow(db.as_ref(), saved.id)
            .await
            .expect("结束后可以再手动执行");
    }

    #[tokio::test]
    async fn runs_can_be_listed_across_tasks() {
        let db = fresh_db().await;
        let first = Service::toSave(db.as_ref(), input("0 9 * * *"))
            .await
            .expect("保存成功");
        let second = Service::toSave(db.as_ref(), input("0 10 * * *"))
            .await
            .expect("保存成功");
        Service::toRunNow(db.as_ref(), first.id.clone())
            .await
            .expect("手动执行");
        Service::toRunNow(db.as_ref(), second.id.clone())
            .await
            .expect("手动执行");

        let mine = Service::toListRuns(db.as_ref(), Some(first.id.clone()), None)
            .await
            .expect("列出记录");
        assert_eq!(mine.len(), 1);
        assert_eq!(mine[0].automation_id, first.id);

        // 不指定任务 = 跨任务聚合（页面级「全部记录」）
        let all = Service::toListRuns(db.as_ref(), None, Some(10))
            .await
            .expect("列出记录");
        assert_eq!(all.len(), 2);
        assert!(all.iter().any(|run| run.automation_id == second.id));
    }

    #[test]
    fn cron_year_field_still_parses() {
        let after = at(2026, 10, 27, 0, 0);
        let next = Service::toNext("0 0 9 1 1 * 2027", "Asia/Shanghai", after).expect("7 段应接受");
        let local = Utc.timestamp_millis_opt(next).single().expect("合法时间");
        assert_eq!((local.year(), local.month(), local.day()), (2027, 1, 1));
    }

    #[tokio::test]
    async fn finishing_a_reaped_run_does_not_overwrite_it() {
        let db = fresh_db().await;
        let saved = Service::toSave(db.as_ref(), input("0 9 * * *"))
            .await
            .expect("保存成功");
        let claimed = Service::toClaimDue(db.as_ref(), saved.next_run_at.unwrap())
            .await
            .expect("claim 成功");
        let run = claimed[0].run.clone();
        // 认领后一直没开跑（事件丢了）：按 scheduled_for 起算回收
        Service::toReapStale(
            db.as_ref(),
            run.scheduled_for + 31 * 60 * 1000,
            30 * 60 * 1000,
        )
        .await
        .expect("收尸成功");

        // 回收之后前端才回写成功：不许把失败记录改成成功（两种来源互相覆盖就都不可信了）
        let done = Service::toFinish(
            db.as_ref(),
            FinishInput {
                runId: run.id.clone(),
                status: None,
                output: Some("其实跑完了".to_string()),
                error: None,
                errorKind: None,
                attempt: None,
                changedFiles: None,
            },
        )
        .await
        .expect("回写应幂等");
        assert_eq!(done.status, automation_run_status::FAILED);
        assert!(done.output.is_none());
    }

    #[tokio::test]
    async fn touch_run_records_real_start_and_rejects_finished() {
        let db = fresh_db().await;
        let saved = Service::toSave(db.as_ref(), input("0 9 * * *"))
            .await
            .expect("保存成功");
        let claimed = Service::toClaimDue(db.as_ref(), saved.next_run_at.unwrap())
            .await
            .expect("claim 成功");
        let run = claimed[0].run.clone();

        let touched = Service::toTouchRun(db.as_ref(), run.id.clone())
            .await
            .expect("排队结束、真正开跑");
        assert!(
            run.started_at.is_none(),
            "认领不等于开跑：认领时没有开跑时间"
        );
        assert!(touched.started_at.is_some(), "补写后才有开跑时间");

        Service::toFinish(
            db.as_ref(),
            FinishInput {
                runId: run.id.clone(),
                status: None,
                output: Some("完成".to_string()),
                error: None,
                errorKind: None,
                attempt: None,
                changedFiles: None,
            },
        )
        .await
        .expect("回写成功");
        assert!(
            Service::toTouchRun(db.as_ref(), run.id).await.is_err(),
            "已结束的记录不许再标开始"
        );
    }

    #[tokio::test]
    async fn get_returns_single_task() {
        let db = fresh_db().await;
        let saved = Service::toSave(db.as_ref(), input("0 9 * * *"))
            .await
            .expect("保存成功");
        let found = Service::toGet(db.as_ref(), saved.id.clone())
            .await
            .expect("查询成功");
        assert_eq!(found.map(|item| item.id), Some(saved.id));
        assert!(
            Service::toGet(db.as_ref(), "nope".to_string())
                .await
                .expect("查询成功")
                .is_none()
        );
    }

    /// 认领了却从来没开跑（事件丢了 / 页面正在重载）：不能永远停在「执行中」。
    #[tokio::test]
    async fn claimed_but_never_started_run_is_reaped_as_failed() {
        let db = fresh_db().await;
        let saved = Service::toSave(db.as_ref(), input("0 9 * * *"))
            .await
            .expect("保存成功");
        let claimed = Service::toClaimDue(db.as_ref(), saved.next_run_at.unwrap())
            .await
            .expect("claim 成功");
        let run = claimed[0].run.clone();
        assert!(run.started_at.is_none(), "认领时不该有开跑时间");

        // 还在宽限期内：不算陈旧
        assert_eq!(
            Service::toReapStale(db.as_ref(), run.scheduled_for + 1_000, 60_000)
                .await
                .expect("收尸成功"),
            0
        );
        // 超过阈值：标失败，且文案点明「没被执行」
        assert_eq!(
            Service::toReapStale(db.as_ref(), run.scheduled_for + 120_000, 60_000)
                .await
                .expect("收尸成功"),
            1
        );
        let runs = Service::toListRuns(db.as_ref(), Some(saved.id.clone()), None)
            .await
            .expect("列出记录");
        assert_eq!(runs[0].status, automation_run_status::FAILED);
        assert!(runs[0].started_at.is_none(), "没开跑就不该被补上开跑时间");
        assert!(
            runs[0]
                .error
                .as_deref()
                .unwrap_or_default()
                .contains("没有被执行"),
            "文案要说清是「没被执行」，而不是「跑完没回写」"
        );
    }

    #[tokio::test]
    async fn thinking_defaults_to_medium_and_rejects_unknown_levels() {
        let db = fresh_db().await;
        let saved = Service::toSave(db.as_ref(), input("0 9 * * *"))
            .await
            .expect("保存成功");
        assert_eq!(saved.thinking, THINKING_DEFAULT, "没配思考强度时按「标准」");

        // 大小写 / 空白由服务端抹平：契约里只有小写五档
        let mut loud = input("0 9 * * *");
        loud.name = "大写档位".to_string();
        loud.thinking = Some(" High ".to_string());
        let saved = Service::toSave(db.as_ref(), loud).await.expect("保存成功");
        assert_eq!(saved.thinking, "high");

        // 认不出的档位直接报错，不静默回落到某一档
        let mut unknown = input("0 9 * * *");
        unknown.name = "非法档位".to_string();
        unknown.thinking = Some("hyper".to_string());
        match Service::toSave(db.as_ref(), unknown).await {
            Err(Exception::Validation(message)) => {
                assert!(
                    message.contains("思考强度"),
                    "报错要点名是哪一项：{message}"
                )
            }
            Err(other) => panic!("应是校验错误，实际：{other:?}"),
            Ok(_) => panic!("非法思考强度不该保存成功"),
        }
    }
}
