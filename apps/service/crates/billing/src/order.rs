//! 支付订单的**词汇与状态机**：状态字面量、订单号形状、超时判定、收款核对。
//!
//! 这些规则此前散在 `services/payment`：状态常量在 `service.rs`，但对账 SQL 里又硬编码
//! `'PAID'`；「已支付不能关单」「哪些状态允许被核销翻转」「金额 + 币种才算对上」分别写在
//! 三处 if 里。任何一处改动漏了另一处，就会出现「界面能关单、数据库不让」这类不一致。
//!
//! 这里只做判定与格式，不查库、不拼消息：状态码与文案属于契约层。

use chrono::{DateTime, Duration, FixedOffset, Utc};

/// 订单状态。库里的字面量就是 [`as_str`](Self::as_str) 的返回值。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OrderStatus {
    /// 待支付
    Pending,
    /// 已支付（并已开通订阅）
    Paid,
    /// 已关闭（超时 / 主动关单 / 上游关单）
    Closed,
}

impl OrderStatus {
    #[must_use]
    pub const fn as_str(&self) -> &'static str {
        match self {
            Self::Pending => "PENDING",
            Self::Paid => "PAID",
            Self::Closed => "CLOSED",
        }
    }

    /// 已支付：退款不在本系统内，因此这是**终态**。
    #[must_use]
    pub const fn is_paid(&self) -> bool {
        matches!(self, Self::Paid)
    }

    /// 待支付：还能继续付、也能被关单。
    #[must_use]
    pub const fn is_open(&self) -> bool {
        matches!(self, Self::Pending)
    }

    /// 允许被核销翻转成 `PAID` 的状态：待支付，以及「已关单后收到成功回调」的迟到支付。
    ///
    /// 已支付不在其中 —— 核销走的是条件更新（`WHERE status IN (...)`），
    /// 并发回调只有一次能翻转，重复回调靠这一点天然幂等。
    pub const SETTLEABLE: [Self; 2] = [Self::Pending, Self::Closed];

    /// 能不能关单：只有已支付不允许（钱已经收了，退款走原渠道，不在本系统里）。
    #[must_use]
    pub const fn can_close(&self) -> bool {
        !self.is_paid()
    }
}

/// 订单号随机段长度（配合秒级时间戳，冲突概率可忽略且订单号仍在 32 字符内）。
pub const ORDER_NO_RANDOM_LEN: usize = 8;

/// 订单号：`P` + 秒级 UTC 时间戳 + 随机段，**只含字母数字**。
///
/// 字母数字是上游的硬约束（微信 `out_trade_no` 不接受连字符 / 下划线），
/// 而支付宝 `out_trade_no` 最长 64 —— 两边取交集即可。
///
/// `now` 由调用方给：订单号里的时间戳要能被断言，不能是 `Utc::now()` 的影子。
#[must_use]
pub fn order_no(now: DateTime<Utc>) -> String {
    const ALPHABET: &[u8] = b"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";
    let mut random = String::with_capacity(ORDER_NO_RANDOM_LEN);
    for byte in uuid::Uuid::new_v4()
        .as_bytes()
        .iter()
        .take(ORDER_NO_RANDOM_LEN)
    {
        random.push(ALPHABET[(*byte as usize) % ALPHABET.len()] as char);
    }
    format!("P{}{}", now.format("%Y%m%d%H%M%S"), random)
}

/// 订单超时时刻（惰性关单的界线）。
#[must_use]
pub fn expiry(now: DateTime<FixedOffset>, ttl_secs: i64) -> DateTime<FixedOffset> {
    now + Duration::seconds(ttl_secs)
}

/// 订单是否已过支付时限。到点即算过期（`>=`），与 `close_stale` 的 SQL（`expiresAt <= now`）一致。
#[must_use]
pub fn is_expired(expires_at: DateTime<FixedOffset>, now: DateTime<FixedOffset>) -> bool {
    expires_at <= now
}

/// 一方收款信息：金额（最小货币单位）+ 币种。
#[derive(Debug, Clone, Copy)]
pub struct Charge<'a> {
    pub amount: i64,
    pub currency: &'a str,
}

/// 实收与应付是否一致：金额相等 **且** 币种相同（大小写不敏感，渠道回传风格不一）。
///
/// 不一致绝不开通订阅 —— 少收一分钱和少收一块钱在业务上是同一件事：金额核对失败。
#[must_use]
pub fn charge_matches(ordered: Charge<'_>, paid: Charge<'_>) -> bool {
    ordered.amount == paid.amount && ordered.currency.eq_ignore_ascii_case(paid.currency)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn instant(millis: i64) -> DateTime<Utc> {
        DateTime::<Utc>::from_timestamp_millis(millis).expect("合法时间戳")
    }

    fn at(millis: i64) -> DateTime<FixedOffset> {
        instant(millis).fixed_offset()
    }

    #[test]
    fn status_literals_are_the_stored_ones() {
        assert_eq!(OrderStatus::Pending.as_str(), "PENDING");
        assert_eq!(OrderStatus::Paid.as_str(), "PAID");
        assert_eq!(OrderStatus::Closed.as_str(), "CLOSED");
    }

    #[test]
    fn only_pending_is_open_and_nothing_paid_can_be_closed() {
        assert!(OrderStatus::Pending.is_open());
        assert!(!OrderStatus::Paid.is_open());
        assert!(!OrderStatus::Closed.is_open());
        assert!(OrderStatus::Paid.is_paid());
        // 待支付（用户取消 / 超时）与已关闭（重复关单幂等）都可以关，只有已支付不行
        assert!(OrderStatus::Pending.can_close());
        assert!(!OrderStatus::Paid.can_close());
        assert!(OrderStatus::Closed.can_close());
    }

    #[test]
    fn settleable_covers_pending_and_late_payment() {
        let settleable = OrderStatus::SETTLEABLE;
        assert!(settleable.contains(&OrderStatus::Pending));
        assert!(
            settleable.contains(&OrderStatus::Closed),
            "迟到支付也要能核销"
        );
        assert!(
            !settleable.contains(&OrderStatus::Paid),
            "已支付不能再次翻转（并发回调的幂等靠这一点）"
        );
    }

    #[test]
    fn order_no_is_alphanumeric_and_within_upstream_limit() {
        let first = order_no(instant(1_700_000_000_000));
        assert!(first.starts_with('P'));
        assert!(
            (6..=32).contains(&first.len()),
            "订单号长度必须在上游限制内：len={}",
            first.len()
        );
        assert!(
            first.chars().all(|c| c.is_ascii_alphanumeric()),
            "只允许字母数字：{first}"
        );
        assert!(first.starts_with("P202311142213"), "时间戳在前：{first}");
        // 随机段让同一秒下的两次下单不撞号
        assert_ne!(first, order_no(instant(1_700_000_000_000)));
    }

    #[test]
    fn expiry_and_staleness_share_one_boundary() {
        let now = at(1_000);
        let limit = expiry(now, 60);
        assert_eq!(limit, at(61_000), "ttl 的单位是秒");
        assert!(!is_expired(limit, at(60_999)));
        assert!(is_expired(limit, limit), "到点即过期（与 SQL 的 <= 一致）");
        assert!(is_expired(limit, at(61_001)));
    }

    #[test]
    fn charge_matching_requires_amount_and_currency() {
        let ordered = Charge {
            amount: 3_900,
            currency: "CNY",
        };
        assert!(charge_matches(
            ordered,
            Charge {
                amount: 3_900,
                currency: "cny"
            }
        ));
        assert!(!charge_matches(
            ordered,
            Charge {
                amount: 3_899,
                currency: "CNY"
            }
        ));
        assert!(!charge_matches(
            ordered,
            Charge {
                amount: 3_900,
                currency: "USD"
            }
        ));
    }
}
