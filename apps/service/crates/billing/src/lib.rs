//! 计费与订阅能力内核（数据所有权见 README.md）。
//!
//! 这里回答两件事：**这笔账怎么算**（[`Window`] / [`PriceDraft`] / [`amount_cents`] /
//! [`reconcile`]），以及**账单数据怎么落库与取数**（[`persistence`] / [`price_persistence`] /
//! [`reconcile_source`]，事务一律由调用方提供）。
//!
//! HTTP 端点、契约形状与渠道适配仍在 `service/src/services/payment/`——那些是边界，不是口径。
//!
//! 不依赖 HTTP 框架、不依赖 `cogito`（R1）；口径模块（`money` / `price` / `report` /
//! `order` / `subscription` / `plan`）不碰数据库，因此整条口径无需数据库即可验证。
//!
//! ```no_run
//! use billing::{PriceDraft, Window, amount_cents};
//!
//! let draft = PriceDraft {
//!     tenant_id: None, // 平台默认价
//!     model_id: uuid::Uuid::new_v4(),
//!     model_name: "gpt-x".to_string(),
//!     currency: "CNY".to_string(),
//!     input_per_million: 80,  // 分 / 百万 token
//!     output_per_million: 240,
//!     window: Window::open(chrono::Utc::now()),
//! };
//! draft.validate()?;
//!
//! // 100 万输入 token，按 ¥0.80 / 百万 token 计 → 80 分
//! assert_eq!(amount_cents(1_000_000, 0, 80, 240)?, 80);
//! # Ok::<(), Box<dyn std::error::Error>>(())
//! ```

mod money;
mod order;
pub mod persistence;
mod plan;
mod price;
pub mod price_persistence;
pub mod reconcile_source;
mod report;
mod subscription;

pub use money::{MoneyError, amount_cents};
pub use order::{
    Charge, ORDER_NO_RANDOM_LEN, OrderStatus, charge_matches, expiry, is_expired, order_no,
};
pub use persistence::{NewOrder, NewSubscription};
pub use plan::{NotSellable, self_service_allowed, sellability};
pub use price::{PriceDraft, PriceError, Window};
pub use report::{
    AppliedPrice, ExceptionKind, FailedGroup, ModelReconciliation, OrderGroup, OrderRef,
    ReconcileError, ReconcileException, ReconcileInput, Reconciliation, TenantReconciliation,
    Totals, UsageGroup, reconcile,
};
pub use subscription::{
    Retirement, SubscriptionStatus, cancel_expiry, in_effect, renewal_base, renewed_expiry,
    retirement,
};
