//! 档位的**可售性规则**：能不能买、能不能自助开通。
//!
//! 两条硬条件决定了「档位不可售」：没定价（`amount <= 0`）与缺日配额配置。
//! 目录（置灰理由）与下单（拒绝理由）必须用同一处判断，否则会出现「界面能点、后端拒绝」，
//! 或者更糟的「界面说能买、后端开通了一个无法计费的档位」。
//!
//! 「已定价的档位不能自助开通」是一条**收银台完整性**规则：否则任何租户管理员都能绕过
//! 支付白拿付费配额。平台管理员保留代开通道（客服补单 / 本地联调）。

/// 档位不可售的原因。文案由调用方渲染（契约层的事），这里只给原因。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NotSellable {
    /// `amount <= 0`：没有价格
    Unpriced,
    /// 档位没有日配额配置：开通后无法计费
    MissingQuota,
}

/// 可售性判定：`None` = 可售。
///
/// `plan_quota` 是 `gateway.plan_daily_token_quota` 里该档位的日配额（缺配置为 `None`）。
#[must_use]
pub fn sellability(amount: i64, plan_quota: Option<i64>) -> Option<NotSellable> {
    if amount <= 0 {
        return Some(NotSellable::Unpriced);
    }
    if plan_quota.is_none() {
        return Some(NotSellable::MissingQuota);
    }
    None
}

/// 能不能不经支付直接开通：未定价档位可以，已定价档位只有平台管理员可以。
#[must_use]
pub fn self_service_allowed(amount: i64, platform_admin: bool) -> bool {
    platform_admin || amount <= 0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_plan_needs_a_price_and_a_quota_to_be_sellable() {
        assert_eq!(sellability(0, Some(1_000_000)), Some(NotSellable::Unpriced));
        assert_eq!(
            sellability(-1, Some(1_000_000)),
            Some(NotSellable::Unpriced)
        );
        // 未定价先报：定价是更根本的缺失
        assert_eq!(sellability(0, None), Some(NotSellable::Unpriced));
        assert_eq!(sellability(3_900, None), Some(NotSellable::MissingQuota));
        assert_eq!(sellability(3_900, Some(1_000_000)), None);
    }

    #[test]
    fn only_unpriced_plans_are_self_service() {
        assert!(self_service_allowed(0, false));
        assert!(
            !self_service_allowed(3_900, false),
            "已定价档位必须走收银台"
        );
        assert!(self_service_allowed(3_900, true), "平台管理员保留代开通道");
    }
}
