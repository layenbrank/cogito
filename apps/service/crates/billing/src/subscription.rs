//! 订阅的**词汇与生命周期规则**：状态字面量、是否仍有效、续费基数、终止方式。
//!
//! 订阅是「创建即生效」的单区间，没有「未开始」状态，所以整个生命周期只有三个动作：
//! 仍有效（[`in_effect`]）、被新订阅接管（[`retirement`]）、被主动取消（[`cancel_expiry`]）。
//!
//! 边界只有一处定义很重要：`in_effect` 用的是**开区间**（`expiresAt > now`，到点即失效），
//! 而订单超时用的是闭区间（`<=` 即过期）。两者看起来对称，方向刚好相反 —— 写在两个文件里
//! 迟早会被「顺手统一」成同一个比较符。

use chrono::{DateTime, Duration, FixedOffset};

/// 订阅状态。库里的字面量就是 [`as_str`](Self::as_str) 的返回值。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SubscriptionStatus {
    /// 生效中
    Active,
    /// 被新订阅接管 / 用户主动取消（有效期已截断到取消时刻）
    Canceled,
    /// 自然到期
    Expired,
}

impl SubscriptionStatus {
    #[must_use]
    pub const fn as_str(&self) -> &'static str {
        match self {
            Self::Active => "ACTIVE",
            Self::Canceled => "CANCELED",
            Self::Expired => "EXPIRED",
        }
    }
}

/// 是否仍有效：`expiresAt` 为空表示永久有效。
///
/// 到点即失效（`expiresAt > now` 才算有效）：配额在到期那一毫秒就该回落到免费档。
#[must_use]
pub fn in_effect(expires_at: Option<DateTime<FixedOffset>>, now: DateTime<FixedOffset>) -> bool {
    match expires_at {
        Some(end) => end > now,
        None => true,
    }
}

/// 续费基数：未到期则从原到期时间起算（**续费不浪费剩余时长**），否则从现在起算。
#[must_use]
pub fn renewal_base(
    expires_at: Option<DateTime<FixedOffset>>,
    now: DateTime<FixedOffset>,
) -> DateTime<FixedOffset> {
    expires_at.filter(|end| *end > now).unwrap_or(now)
}

/// 续费后的到期时间（毫秒时间戳）；`duration_days` 为 `None` = 永久有效 → `None`。
///
/// 永久档位续费仍然是永久（不叠加天数）—— 这正是「`None` 是语义值而不是缺省值」的地方。
#[must_use]
pub fn renewed_expiry(base: DateTime<FixedOffset>, duration_days: Option<i32>) -> Option<i64> {
    duration_days.map(|days| (base + Duration::days(i64::from(days))).timestamp_millis())
}

/// 主动取消后的有效期：**不延长**——已过期的保持原值，未过期的截断到此刻。
#[must_use]
pub fn cancel_expiry(
    expires_at: Option<DateTime<FixedOffset>>,
    now: DateTime<FixedOffset>,
) -> DateTime<FixedOffset> {
    match expires_at {
        Some(end) if end < now => end,
        _ => now,
    }
}

/// 旧订阅被新订阅接管时该怎么收尾。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Retirement {
    /// 已经过期：按 `EXPIRED` 归档，有效期不动
    Expired,
    /// 仍在有效期内：按 `CANCELED` 归档，有效期截断到此刻（新订阅即刻接管）
    Truncated,
}

/// 判定旧订阅的收尾方式。
///
/// 到点即算过期，与 [`in_effect`] 的边界一致 —— 两者结论必须互斥，
/// 否则会出现「标记成 CANCELED 但 `in_effect` 说它已失效」的行。
#[must_use]
pub fn retirement(
    expires_at: Option<DateTime<FixedOffset>>,
    now: DateTime<FixedOffset>,
) -> Retirement {
    if in_effect(expires_at, now) {
        Retirement::Truncated
    } else {
        Retirement::Expired
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::Utc;

    fn at(millis: i64) -> DateTime<FixedOffset> {
        DateTime::<Utc>::from_timestamp_millis(millis)
            .expect("合法时间戳")
            .fixed_offset()
    }

    #[test]
    fn status_literals_are_the_stored_ones() {
        assert_eq!(SubscriptionStatus::Active.as_str(), "ACTIVE");
        assert_eq!(SubscriptionStatus::Canceled.as_str(), "CANCELED");
        assert_eq!(SubscriptionStatus::Expired.as_str(), "EXPIRED");
    }

    #[test]
    fn permanent_subscription_stays_in_effect() {
        assert!(in_effect(None, at(1_000)));
    }

    #[test]
    fn expiry_is_exclusive_but_order_staleness_is_inclusive() {
        let now = at(1_000);
        assert!(!in_effect(Some(at(1_000)), now), "到点即失效");
        assert!(in_effect(Some(at(1_001)), now));
        // 与 biling::order::is_expired 的方向对照：那边是 expiresAt <= now 即过期
        assert!(super::super::order::is_expired(at(1_000), now));
    }

    #[test]
    fn renewal_extends_from_the_later_of_expiry_and_now() {
        let now = at(10_000);
        // 未到期：从原到期时间续，剩余时长不浪费
        assert_eq!(renewal_base(Some(at(20_000)), now), at(20_000));
        // 已到期 / 从未有过：从现在续
        assert_eq!(renewal_base(Some(at(5_000)), now), now);
        assert_eq!(renewal_base(None, now), now);
    }

    #[test]
    fn renewed_expiry_keeps_permanent_permanent() {
        let base = at(10_000);
        assert_eq!(renewed_expiry(base, None), None, "永久档位续费仍是永久");
        assert_eq!(
            renewed_expiry(base, Some(30)),
            Some((base + Duration::days(30)).timestamp_millis())
        );
    }

    #[test]
    fn cancel_never_extends_an_expiry() {
        let now = at(10_000);
        assert_eq!(
            cancel_expiry(Some(at(5_000)), now),
            at(5_000),
            "已过期不往后拉"
        );
        assert_eq!(
            cancel_expiry(Some(at(20_000)), now),
            now,
            "未过期截断到此刻"
        );
        assert_eq!(cancel_expiry(None, now), now, "永久订阅取消后立刻失效");
    }

    #[test]
    fn retirement_agrees_with_in_effect() {
        let now = at(10_000);
        assert_eq!(retirement(Some(at(20_000)), now), Retirement::Truncated);
        assert_eq!(retirement(Some(at(10_000)), now), Retirement::Expired);
        assert_eq!(
            retirement(None, now),
            Retirement::Truncated,
            "永久订阅被接管要截断"
        );
        for end in [Some(at(9_999)), Some(at(10_000)), Some(at(10_001)), None] {
            let effective = in_effect(end, now);
            assert_eq!(
                effective,
                retirement(end, now) == Retirement::Truncated,
                "两者的边界必须互斥且互补：end={end:?}"
            );
        }
    }
}
