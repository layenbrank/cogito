//! 目标状态工具：让模型显式标记目标 `complete / blocked / paused`。
//!
//! 为什么要有工具而不是继续解析正文里的 `GOAL_DONE`：
//! - 模型漏写一行标记就会提前停或空转；工具调用是结构化、可校验的；
//! - `blocked` 需要“同一阻塞连续 3 轮”的语义，正文标记无法可靠表达；
//! - 真实状态在 agentd，工具调用是唯一能让 agentd 在轮内更新状态的入口。
//!
//! 实现不在 core：要调 agentd 的 `/threads/:id/goal`，只能在 app 侧（`bridge::service::tools`）。
//! 这里只放描述，和浏览器/终端工具同款。
use serde_json::json;

use super::{Effect, Risk, ToolSpec, describe_with_risk};

/// 读当前目标（objective / 预算 / 已用轮次与 token / 状态 / 任务）
pub const GET: &str = "cogito_goal_get";
/// 标记目标终态 / 暂停
pub const UPDATE: &str = "cogito_goal_update";

#[must_use]
pub fn owns(name: &str) -> bool {
    name == GET || name == UPDATE
}

#[must_use]
pub fn specs() -> Vec<ToolSpec> {
    vec![get_spec(), update_spec()]
}

fn get_spec() -> ToolSpec {
    describe_with_risk(
        GET,
        "读取当前会话的目标状态：objective、轮次/token 预算与已用量、状态、任务 DAG。\
         判断“是否已经完成/是否被预算卡住”时先读一次，不要凭记忆猜。",
        Effect::Read,
        Risk::Read,
        json!({ "type": "object", "properties": {}, "additionalProperties": false }),
    )
}

fn update_spec() -> ToolSpec {
    describe_with_risk(
        UPDATE,
        "更新当前目标的状态。只允许三种：\
         complete = objective 已被证据证明达成且没有剩余必需工作；\
         blocked = 同一个阻塞条件连续至少 3 个目标轮都无法推进，且需要用户/外部状态变化；\
         paused = 仅当用户明确要求暂停。\
         不要因为预算快用完、任务很难/很慢/不确定、或想停下来提问就标 complete 或 blocked。\
         标记完成后，在正文里汇报剩余工作与 token 用量。",
        Effect::Write,
        Risk::Write,
        json!({
            "type": "object",
            "properties": {
                "status": {
                    "type": "string",
                    "enum": ["complete", "blocked", "paused"],
                    "description": "目标状态；resume / 预算限制由用户或系统控制，模型不能设置"
                },
                "summary": {
                    "type": "string",
                    "description": "一句话说明为什么是这个状态（会进决策审计）"
                }
            },
            "required": ["status"],
            "additionalProperties": false
        }),
    )
}
