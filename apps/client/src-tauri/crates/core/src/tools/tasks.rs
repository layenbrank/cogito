//! 任务状态工具（todo / plan）：**一个线程一份状态**，真源在 agentd 的 `task_state`。
//!
//! 为什么要有它：
//! - 「执行 / 计划 / 目标」三种模式以前各有一份状态，模型每轮只看得到其中一份；
//! - 清单写在正文里（Markdown）既不可校验也不可勾选，长任务中途就丢了；
//! - 工具调用是唯一能让 agentd 在轮内更新状态、并在下一轮注入系统提示的入口。
//!
//! 实现不在 core：要调 agentd 的 `/threads/:id/tasks`，只能在 app 侧（`bridge::service::tools`）。
//!
//! **effect 刻意标成 `Read`**：它只改 agentd 的任务状态，不触碰用户文件；
//! 标成 Write 会让「勾一个待办」也弹审批，且计划模式（只读工具面）就没法写计划了。
use serde_json::json;

use super::{Effect, Risk, ToolSpec, describe_with_risk};

/// 提交整份待办清单
pub const TODO_WRITE: &str = "cogito_todo_write";
/// 提交计划步骤
pub const PLAN_WRITE: &str = "cogito_plan_write";

#[must_use]
pub fn owns(name: &str) -> bool {
    name == TODO_WRITE || name == PLAN_WRITE
}

#[must_use]
pub fn specs() -> Vec<ToolSpec> {
    vec![todo_spec(), plan_spec()]
}

fn todo_spec() -> ToolSpec {
    describe_with_risk(
        TODO_WRITE,
        "提交本会话的待办清单（整份覆盖，不是增量）。任务 >= 3 步时先写一份，完成一项就立刻更新。\
         同一时间最多一个 in_progress；id 省略时按顺序生成。状态会随系统提示注入，模型下一轮能看到。",
        Effect::Read,
        Risk::Read,
        json!({
            "type": "object",
            "properties": {
                "objective": { "type": "string", "description": "本会话目标（可选，给出即覆盖）" },
                "status": {
                    "type": "string",
                    "enum": ["idle", "running", "done", "blocked"],
                    "description": "任务状态（可选，给出即覆盖）"
                },
                "todos": {
                    "type": "array",
                    "items": {
                        "type": "object",
                        "properties": {
                            "id": { "type": "string", "description": "可选；省略时生成 t1..tn" },
                            "content": { "type": "string", "description": "一项可执行的待办" },
                            "status": {
                                "type": "string",
                                "enum": ["pending", "in_progress", "completed"],
                                "description": "默认 pending"
                            }
                        },
                        "required": ["content"],
                        "additionalProperties": false
                    }
                }
            },
            "required": ["todos"],
            "additionalProperties": false
        }),
    )
}

fn plan_spec() -> ToolSpec {
    describe_with_risk(
        PLAN_WRITE,
        "提交本会话的执行计划（整份覆盖）。计划模式先研究再把步骤写进来，用户确认后按步骤执行；\
         执行中完成/跳过某步要回来更新，别让清单停在最初的样子。",
        Effect::Read,
        Risk::Read,
        json!({
            "type": "object",
            "properties": {
                "title": { "type": "string", "description": "计划标题（可选）" },
                "steps": {
                    "type": "array",
                    "items": {
                        "type": "object",
                        "properties": {
                            "id": { "type": "string", "description": "可选；省略时生成 s1..sn" },
                            "title": { "type": "string", "description": "一步可执行的动作" },
                            "status": {
                                "type": "string",
                                "enum": ["pending", "in_progress", "completed", "skipped"],
                                "description": "默认 pending"
                            }
                        },
                        "required": ["title"],
                        "additionalProperties": false
                    }
                }
            },
            "required": ["steps"],
            "additionalProperties": false
        }),
    )
}
