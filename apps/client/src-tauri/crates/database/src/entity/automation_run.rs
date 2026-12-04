//! 定时任务的执行记录。一次触发行 = 一条记录，`(automationID, scheduledFor)`
//! 上有唯一索引：重复 tick、补跑、多副本都只会落一条。
use sea_orm::prelude::*;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, DeriveEntityModel)]
#[sea_orm(table_name = "automation_run")]
#[serde(rename_all = "camelCase")]
pub struct Model {
    #[sea_orm(primary_key)]
    pub id: String,
    #[sea_orm(column_name = "automationID")]
    pub automation_id: String,
    /// 本次对应的计划时间（epoch ms）；手动执行取触发那一刻
    #[sea_orm(column_name = "scheduledFor")]
    pub scheduled_for: i64,
    /// schedule | manual | catchup
    #[sea_orm(column_name = "triggerKind")]
    pub trigger_kind: String,
    /// 本次实际以谁的身份执行（任务定义可能中途改过）
    #[sea_orm(column_name = "runAsKind")]
    pub run_as_kind: String,
    #[sea_orm(column_name = "runAsUserID")]
    pub run_as_user_id: Option<String>,
    #[sea_orm(column_name = "startedAt")]
    pub started_at: Option<i64>,
    #[sea_orm(column_name = "finishedAt")]
    pub finished_at: Option<i64>,
    /// 字典 automation_run_status：014 排队 / 015 执行中 / 016 成功 / 017 失败 / 031 已取消 / 032 已超时 / 033 已跳过
    pub status: String,
    /// 失败 / 非成功终态的细分原因：aborted / cancelled / deadline / provider / workspace /
    /// tool_denied / lost / retry_exhausted。不进字典 —— 纯诊断细分，UI 不提供选择。
    #[sea_orm(column_name = "errorKind")]
    pub error_kind: Option<String>,
    /// 第几次尝试（首次 = 1）：瞬时错误重试时递增，记录页据此显示「第 2 次尝试」
    pub attempt: i32,
    /// 墙钟截止时间（epoch ms）：claim 时按任务的 `maxWallClockMs` 算出，前端据此起超时
    #[sea_orm(column_name = "deadlineAt")]
    pub deadline_at: Option<i64>,
    /// 用户要求停止的时间（epoch ms）：落库后即便 WebView 重载也不会被重投拉起来
    #[sea_orm(column_name = "cancelRequestedAt")]
    pub cancel_requested_at: Option<i64>,
    /// 本次改动涉及的文件（JSON 数组，相对任务目录）：auto 档跑完用 git 状态生成
    #[sea_orm(column_name = "changedFiles")]
    pub changed_files: Option<String>,
    /// 对应落库会话 id（`automation-<run id>`）；空 = 尚未建会话
    #[sea_orm(column_name = "sessionID")]
    pub session_id: Option<String>,
    /// 当前阶段：agent | plan | goal（流水线进度）
    pub phase: Option<String>,
    /// 智能体最后一段输出（截断后存）
    pub output: Option<String>,
    pub error: Option<String>,
    #[sea_orm(column_name = "createdAt")]
    pub created_at: i64,
}

impl ActiveModelBehavior for ActiveModel {}

#[derive(Copy, Clone, Debug, EnumIter, DeriveRelation)]
pub enum Relation {
    #[sea_orm(
        belongs_to = "super::automation::Entity",
        from = "Column::AutomationId",
        to = "super::automation::Column::Id",
        on_delete = "Cascade",
        on_update = "Cascade"
    )]
    Automation,
}

impl Related<super::automation::Entity> for Entity {
    fn to() -> RelationDef {
        Relation::Automation.def()
    }
}
