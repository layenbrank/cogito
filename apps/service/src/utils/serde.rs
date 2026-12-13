//! serde 辅助：补标准库表达不了的那点语义。

use serde::{Deserialize, Deserializer};

/// `Option<Option<T>>` 的「缺省 / `null` / 有值」三态反序列化。
///
/// serde 的 `Option` 实现会把 JSON `null` 折成外层 `None`，与「字段没传」完全一样，
/// 于是 `Option<Option<T>>` 写出来看着能区分，实际拿到手永远只有 `None` 和 `Some(Some(_))`：
/// 「清空这个字段」的请求全部退化成「不改」。`deserialize_with` 只在字段**出现**时被调用，
/// 这里把「出现」这一事实显式包进 `Some`，三态才真正可区分。
///
/// 用法：`#[serde(default, deserialize_with = "double_option")]`。
///
/// # Errors
/// 内部值类型解析失败时按 serde 约定返回反序列化错误。
pub fn double_option<'de, T, D>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    T: Deserialize<'de>,
    D: Deserializer<'de>,
{
    Option::<T>::deserialize(deserializer).map(Some)
}

#[cfg(test)]
mod tests {
    use serde::Deserialize;

    #[derive(Debug, Deserialize)]
    struct Patch {
        #[serde(default, deserialize_with = "super::double_option")]
        name: Option<Option<String>>,
    }

    #[test]
    fn absent_null_and_value_are_distinguishable() {
        let absent: Patch = serde_json::from_value(serde_json::json!({})).expect("缺省");
        assert_eq!(absent.name, None);

        let cleared: Patch =
            serde_json::from_value(serde_json::json!({ "name": null })).expect("清空");
        assert_eq!(cleared.name, Some(None));

        let set: Patch = serde_json::from_value(serde_json::json!({ "name": "x" })).expect("赋值");
        assert_eq!(set.name, Some(Some("x".to_string())));
    }
}
