//! 上游用量字段的解析：把 OpenAI 兼容响应里的 `usage` 摊成一行可落库的数字。
//!
//! 只做「读 JSON、推出能确定的数」：不查库、不记账、不做计量策略。
//! 落库在 [`crate::persistence`]；计量与该记多少由 api 侧决定。

use serde_json::Value;

/// 一次调用上报的 token 用量。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct TokenUsage {
    pub prompt: i64,
    pub completion: i64,
    pub total: i64,
    /// 缓存命中/未命中的输入 token；`None` = 上游未上报
    pub cache_hit: Option<i64>,
    pub cache_miss: Option<i64>,
    /// 思考 token；`None` = 上游未上报
    pub reasoning: Option<i64>,
}

/// 解析 `usage` 对象。
///
/// 上游的字段缺失按 0 处理（计量不该因为少一个字段就整条失败），但**缓存与思考 token
/// 区分「未上报」与「确实是 0」**：前者写 `NULL`（不计入成本），后者写 `0`。
#[must_use]
pub fn parse(usage: &Value) -> TokenUsage {
    let prompt = to_i64(usage.get("prompt_tokens"));
    let cache_hit = usage.get("prompt_cache_hit_tokens").and_then(Value::as_i64);
    // 上游只给 hit 时，未命中部分可以确定地推出来；两者都没给就留 null（未上报）
    let cache_miss = usage
        .get("prompt_cache_miss_tokens")
        .and_then(Value::as_i64)
        .or_else(|| cache_hit.map(|hit| (prompt - hit).max(0)));
    TokenUsage {
        prompt,
        completion: to_i64(usage.get("completion_tokens")),
        total: to_i64(usage.get("total_tokens")),
        cache_hit,
        cache_miss,
        reasoning: usage
            .get("completion_tokens_details")
            .and_then(|details| details.get("reasoning_tokens"))
            .and_then(Value::as_i64),
    }
}

fn to_i64(value: Option<&Value>) -> i64 {
    value.and_then(Value::as_i64).unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn usage_reports_cache_and_reasoning_tokens_when_upstream_provides_them() {
        let usage = parse(&json!({
            "prompt_tokens": 100,
            "completion_tokens": 20,
            "total_tokens": 120,
            "prompt_cache_hit_tokens": 60,
            "prompt_cache_miss_tokens": 40,
            "completion_tokens_details": { "reasoning_tokens": 7 }
        }));
        assert_eq!(
            usage,
            TokenUsage {
                prompt: 100,
                completion: 20,
                total: 120,
                cache_hit: Some(60),
                cache_miss: Some(40),
                reasoning: Some(7),
            }
        );
    }

    #[test]
    fn usage_derives_cache_miss_only_when_hit_is_reported() {
        let usage = parse(&json!({ "prompt_tokens": 100, "prompt_cache_hit_tokens": 30 }));
        assert_eq!(usage.cache_hit, Some(30));
        assert_eq!(usage.cache_miss, Some(70), "只给 hit 时未命中可确定推出");

        let none = parse(&json!({ "prompt_tokens": 100 }));
        assert_eq!(none.cache_hit, None);
        assert_eq!(none.cache_miss, None, "都没给就是未上报，不能算成 0");
    }

    #[test]
    fn usage_tolerates_cache_hit_greater_than_prompt() {
        // 上游口径不一致时不要算出负数：计量宁可少算，不要写出负成本
        let usage = parse(&json!({ "prompt_tokens": 10, "prompt_cache_hit_tokens": 30 }));
        assert_eq!(usage.cache_miss, Some(0));
    }

    #[test]
    fn missing_fields_default_to_zero() {
        let usage = parse(&json!({}));
        assert_eq!(usage, TokenUsage::default());
    }
}
