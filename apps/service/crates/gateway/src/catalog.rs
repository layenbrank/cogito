//! 模型目录的**规则**：能力声明怎么解释、上下文窗口怎么归一、谁能用哪行模型。
//!
//! 只管「一行模型自己说明它自己能干什么、对谁开放」，不查库、不碰 HTTP。
//! 带作用域的读取在 [`lookup`](crate::lookup)：那边要事务，而事务是请求概念
//! （见 `apps/service/src/guards`）。

use entity::gateway_model;
use identity::{PlatformRole, TenantRole};
use serde_json::Value;

/// 目录里的「自动路由」伪模型名：由网关按可用性与能力替调用方挑一个真模型。
///
/// 它是**目录的一部分**（`/models` 会在有可用模型时把它排在首位），这样客户端不必
/// 把 `auto` 这个字符串写死在自己的代码里 —— 客户端只管发目录里读到的名字。
pub const AUTO_MODEL_NAME: &str = "auto";

/// 目录规则的失败：都是「这行模型 / 这份请求的写法不成立」，由 api 侧映射成 400。
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum CatalogError {
    /// `capabilities` 不是对象。
    #[error("capabilities 必须是对象")]
    NotAnObject,
    /// `capabilities.<键>` 不是布尔值。
    #[error("capabilities.{0} 必须是布尔值")]
    NotABool(String),
    /// 模型不具备出站所需的能力。
    #[error("模型 {model} {missing}")]
    Unsupported {
        model: String,
        missing: &'static str,
    },
}

/// 模型是否对该身份开放：`allow_roles` 未声明 / 非数组 / 空数组 = 所有人可用。
///
/// 角色由调用方从 `Principal` 取来（平台角色 + 当前租户角色），这里不查库：
/// `allow_roles` 是网关自己的列，字面量比较留在这个 crate（不是权限判定）。
pub fn role_allowed(
    model: &gateway_model::Model,
    platform: PlatformRole,
    tenant_role: Option<TenantRole>,
) -> bool {
    roles_allowed(model.allow_roles.as_ref(), platform, tenant_role)
}

/// [`role_allowed`] 的声明级判定：只关心 `allow_roles` 这份 JSON。
pub fn roles_allowed(
    allow_roles: Option<&Value>,
    platform: PlatformRole,
    tenant_role: Option<TenantRole>,
) -> bool {
    let Some(json) = allow_roles else {
        return true;
    };
    let Some(arr) = json.as_array() else {
        return true;
    };
    if arr.is_empty() {
        return true;
    }
    let roles: Vec<&str> = arr.iter().filter_map(|v| v.as_str()).collect();
    roles.contains(&platform.as_str())
        || tenant_role.is_some_and(|role| roles.contains(&role.as_str()))
}

/// 模型是否声明了工具调用能力；**未声明视为支持**（与客户端 opt-out 口径一致）。
#[must_use]
pub fn supports_tools(model: &gateway_model::Model) -> bool {
    tools_declared(model.capabilities.as_ref())
}

/// [`supports_tools`] 的声明级判定：规则只关心 `capabilities` 这份 JSON，不关心整行模型。
#[must_use]
pub fn tools_declared(capabilities: Option<&Value>) -> bool {
    capabilities
        .and_then(|c| c.get("tools"))
        .and_then(Value::as_bool)
        .unwrap_or(true)
}

/// 模型是否**显式**声明了嵌入能力。
///
/// 与 [`supports_tools`] 的默认值相反，这里未声明就是「不支持」：聊天模型全都吃
/// `tools` 字段的缺省宽松口径，而把一个纯聊天模型当成嵌入模型用只会得到上游的
/// 400/404，与其把失败推给上游，不如在目录这一层就说清楚。
#[must_use]
pub fn supports_embeddings(model: &gateway_model::Model) -> bool {
    embeddings_declared(model.capabilities.as_ref())
}

/// [`supports_embeddings`] 的声明级判定（默认值与 `tools` 相反：未声明即不支持）。
#[must_use]
pub fn embeddings_declared(capabilities: Option<&Value>) -> bool {
    capabilities
        .and_then(|c| c.get("embeddings"))
        .and_then(Value::as_bool)
        .unwrap_or(false)
}

/// 收敛能力声明：`None` / `null` / 空对象 → 未声明；只保留认识的四个键的布尔值。
///
/// # Errors
/// `capabilities` 不是对象，或某个键不是布尔值。
pub fn normalize_capabilities(raw: Option<Value>) -> Result<Option<Value>, CatalogError> {
    let Some(raw) = raw else {
        return Ok(None);
    };
    if raw.is_null() {
        return Ok(None);
    }
    let obj = raw.as_object().ok_or(CatalogError::NotAnObject)?;

    let mut out = serde_json::Map::new();
    for key in ["tools", "reasoning", "vision", "embeddings"] {
        if let Some(value) = obj.get(key) {
            let flag = value
                .as_bool()
                .ok_or_else(|| CatalogError::NotABool(key.to_string()))?;
            out.insert(key.to_string(), Value::Bool(flag));
        }
    }
    if out.is_empty() {
        return Ok(None);
    }
    Ok(Some(Value::Object(out)))
}

/// 上下文窗口：非正数视为「未知」（清空）。
#[must_use]
pub fn normalize_context_window(raw: Option<i64>) -> Option<i64> {
    raw.filter(|v| *v > 0)
}

/// 服务身份出站需要的模型能力。
///
/// 两个变体的判定口径**故意不对称**，因为 `tools` 与 `embeddings` 在这个目录里的默认值
/// 本来就相反（见 [`supports_tools`] / [`supports_embeddings`]）：
///
/// * 嵌入必须**显式声明**：把一个纯聊天模型当嵌入模型用只会拿到上游的 400/404；
/// * 聊天只有**显式关闭** `tools` 才拒绝：绝大多数模型行不写 `capabilities`，
///   若按「必须显式声明」判定，等于要求把整张模型表补一遍，而它们本来就能调工具。
///
/// 服务进程不接受「悄悄降级」：能力不足在目录这一层就说清楚，不推给上游。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ModelCapability {
    /// 嵌入出站。
    Embeddings,
    /// 聊天出站（agent 运行时用，需要工具调用）。
    Chat,
}

impl ModelCapability {
    /// 这行模型能不能用于该能力。
    ///
    /// # Errors
    /// 缺声明（嵌入）或显式关闭（聊天）时返回 [`CatalogError::Unsupported`]。
    pub fn check(self, model: &gateway_model::Model) -> Result<(), CatalogError> {
        self.check_declaration(&model.name, model.capabilities.as_ref())
    }

    /// 同一判定的声明级入口：只给模型名与 `capabilities`，不要求手上有一整行。
    ///
    /// # Errors
    /// 缺声明（嵌入）或显式关闭（聊天）时返回 [`CatalogError::Unsupported`]。
    pub fn check_declaration(
        self,
        model_name: &str,
        capabilities: Option<&Value>,
    ) -> Result<(), CatalogError> {
        let missing = match self {
            Self::Embeddings if !embeddings_declared(capabilities) => "未声明 embeddings 能力",
            Self::Chat if !tools_declared(capabilities) => "已声明不支持工具调用",
            Self::Embeddings | Self::Chat => return Ok(()),
        };
        Err(CatalogError::Unsupported {
            model: model_name.to_string(),
            missing,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn tools_default_to_supported_embeddings_do_not() {
        // 缺省口径故意相反：绝大多数模型行不写 capabilities，但它们能调工具
        assert!(tools_declared(None));
        assert!(!embeddings_declared(None));
        assert!(!tools_declared(Some(&json!({ "tools": false }))));
        assert!(embeddings_declared(Some(&json!({ "embeddings": true }))));
    }

    #[test]
    fn capability_check_reports_the_missing_declaration() {
        let embed = ModelCapability::Embeddings;
        let err = embed
            .check_declaration("test-model", None)
            .expect_err("未声明 embeddings 必须拒绝");
        assert_eq!(
            err.to_string(),
            "模型 test-model 未声明 embeddings 能力",
            "错误信息要能直接给调用方看"
        );
        assert!(
            ModelCapability::Chat
                .check_declaration("test-model", None)
                .is_ok()
        );

        let chat = ModelCapability::Chat;
        let disabled = json!({ "tools": false });
        assert!(
            chat.check_declaration("test-model", Some(&disabled))
                .is_err()
        );
    }

    #[test]
    fn normalize_keeps_only_known_boolean_keys() {
        let raw = json!({ "tools": true, "vision": false, "context_window": 8192, "x": 1 });
        let out = normalize_capabilities(Some(raw)).unwrap().unwrap();
        assert_eq!(out, json!({ "tools": true, "vision": false }));
    }

    #[test]
    fn normalize_treats_absent_null_and_empty_as_undeclared() {
        assert_eq!(normalize_capabilities(None).unwrap(), None);
        assert_eq!(normalize_capabilities(Some(Value::Null)).unwrap(), None);
        assert_eq!(normalize_capabilities(Some(json!({}))).unwrap(), None);
    }

    #[test]
    fn normalize_rejects_non_object_and_non_bool() {
        assert_eq!(
            normalize_capabilities(Some(json!([1]))).unwrap_err(),
            CatalogError::NotAnObject
        );
        assert_eq!(
            normalize_capabilities(Some(json!({ "tools": "yes" }))).unwrap_err(),
            CatalogError::NotABool("tools".to_string())
        );
    }

    #[test]
    fn context_window_drops_non_positive() {
        assert_eq!(normalize_context_window(Some(0)), None);
        assert_eq!(normalize_context_window(Some(-1)), None);
        assert_eq!(normalize_context_window(Some(8192)), Some(8192));
        assert_eq!(normalize_context_window(None), None);
    }

    #[test]
    fn absent_or_empty_allow_roles_opens_the_model_to_everyone() {
        let user = PlatformRole::User;
        assert!(roles_allowed(None, user, None));
        assert!(roles_allowed(Some(&json!([])), user, None));
        // 不是数组时按「没声明」处理：宽松口径与 `tools` 缺省一致，宁可放行不让目录整页空掉
        assert!(roles_allowed(Some(&json!("ADMIN")), user, None));
    }

    #[test]
    fn allow_roles_matches_either_the_platform_or_the_tenant_role() {
        let user = PlatformRole::User;
        let admin = PlatformRole::Admin;

        // 平台角色只在它自己被列出时放行
        assert!(roles_allowed(Some(&json!(["ADMIN"])), admin, None));
        assert!(!roles_allowed(Some(&json!(["ADMIN"])), user, None));
        // 租户角色命中即放行，与平台角色无关
        assert!(roles_allowed(
            Some(&json!(["OWNER"])),
            user,
            Some(TenantRole::Owner)
        ));
        assert!(!roles_allowed(
            Some(&json!(["OWNER"])),
            user,
            Some(TenantRole::Member)
        ));
        // 没有租户角色时（账号作用域）只有平台角色能救
        assert!(!roles_allowed(Some(&json!(["MEMBER"])), user, None));
    }
}
