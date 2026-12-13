# billing · 订阅与计费

订阅、配额与账单：套餐状态机、额度扣减、模型价目与支付订单对账。

## 数据所有权

| 表 | 说明 |
| --- | --- |
| `subscription` | 租户订阅（套餐、周期、配额）。 |
| `payment_order` | 支付订单与账单状态。 |
| `billing_price` | 模型价目（分 / 百万 token），按 `(租户, 型号)` 与生效窗口维护。 |

`billing_price` 的 RLS 策略恒假：它是**平台面**目录表，只允许平台连接读写（同 `gateway_model`），
租户连接既读不到也写不了，因此不会出现「租户自带价目」把账单口径带偏。

订单状态（`PENDING` / `PAID` / `CLOSED`）与订阅状态（`ACTIVE` / `CANCELED` / `EXPIRED`）都是
**库里的字面量**，由本 crate 的 `OrderStatus` / `SubscriptionStatus` 定义；对账 SQL 里的状态条件
也用绑定参数传同一份字面量，不在 SQL 里硬编码。

## 对外接口

- **折算**：[`amount_cents`] —— `round_half_up((输入 token × 输入单价 + 输出 token × 输出单价) / 1_000_000)`，
  全程整数（i128 中间量），只在最后四舍五入一次。舍入点是**分组**（租户 × 型号 × 价目），
  所以任何一行账单都能用「token × 单价」独立复算。
- **价目窗口**：[`Window`] 表示 `[effectiveFrom, effectiveTo)`，右端空 = 无限期；
  [`PriceDraft`] 负责「单价非负 / 币种形状 / 同租户同型号区间不重叠」的校验。
  改价 = 先给旧窗口补结束时间，再开新窗口；中间留下的空隙会被对账报成「未定价」而不是静默沿旧价。
- **订单词汇与状态机**（[`order`] 模块）：[`OrderStatus`] 的三个字面量、哪些状态允许被核销翻转
  （[`OrderStatus::SETTLEABLE`]）、谁能关单（[`OrderStatus::can_close`]）、订单号形状
  （[`order_no`]：字母数字 + 32 字符内）、超时判定（[`is_expired`]，闭区间）与收款核对
  （[`charge_matches`]：金额 + 币种，币种大小写不敏感）。
- **订阅生命周期**（[`subscription`] 模块）：状态字面量、是否仍有效（[`in_effect`]，**开区间**）、
  续费基数与到期（[`renewal_base`] / [`renewed_expiry`]：续费不浪费剩余时长、永久档续费仍永久）、
  取消与接管的有效期（[`cancel_expiry`] / [`retirement`]）。
- **档位可售性**（[`plan`] 模块）：[`sellability`]（没定价 / 缺日配额）与
  [`self_service_allowed`]（已定价档位必须走收银台，平台管理员除外）。
- **对账**：[`reconcile`] 把「用量折算金额」与「订单实收」放到一起，输出每租户合计、每型号明细
  与异常清单（`UNPRICED_USAGE` / `CURRENCY_MISMATCH` / `USAGE_WITHOUT_ORDER` /
  `ORDER_WITHOUT_USAGE` / `PAID_NOT_ACTIVATED` / `REMARKED`）。
- **价目行操作**（`price_persistence` 模块）：`billing_price` 的列表 / 取行 / 判重窗口 / 落行 /
  收窄 / 归档。`PriceScope` 是列表条件，`NewPrice` 是「已校验过的全部列」——口径（重叠、收窄、
  金额范围）仍来自 `price`。
- **对账取数**（`reconcile_source` 模块）：把 `gateway_usage` / `billing_price` / `gateway_model` /
  `payment_order` 聚合成 `Loaded`，再交给 `report::reconcile` 算结论。
- **行操作**（`persistence` 模块）：`payment_order` / `subscription` 的读写。事务**一律由调用方提供**
  （两张表都有行级策略，作用域是请求概念）。可复用的待支付订单、惰性关单、条件翻转成 `PAID`
  （并发回调幂等的基础）、核销收尾、旧订阅让位与惰性到期清理都在这里，规则仍来自
  `order` / `subscription`。

两条边界**故意方向相反**，不要「顺手统一」：订阅到期用 `expiresAt > now` 才算有效（到点即失效），
订单超时用 `expiresAt <= now` 即算过期（到点即过期）。理由见 `subscription.rs` 模块注释。

取价（哪条价目在用量发生时刻生效）没有在本 crate 里再实现一遍：它只出现在 `reconcile_source` 那条聚合 SQL 的
JOIN 条件里（`modelID` 相等 + `createdAt` 落在窗口内 + 租户专属价优先）。理由是「时间区间取价」无法在
一次 SQL 之外用纯 Rust 等价重放，重复实现只会让两套口径漂移；本 crate 通过 [`Window::contains`] /
[`Window::overlaps`] 保证写入侧与查询侧用同一套区间语义。

## 边界约束

- 不依赖 HTTP 框架；不依赖 `cogito`（R1）。
- `money` / `price` / `report` / `order` / `subscription` / `plan` **不碰数据库**；
  行操作只在 `persistence` / `price_persistence` / `reconcile_source` 三个模块里，且从不自己开事务。
- 金额一律使用最小货币单位的整数，禁止浮点。
- 不 JOIN 其他 crate 的表：需要身份或用量信息时，通过调用方传入的参数或 `audit` 事件获得。
- 权限判断调用 `authz`（R3）。
- 对账口径的两条不变式，改动时必须仍然成立：
  `usage_amount + mismatched_amount == Σ 型号明细金额`、`全局合计 == Σ 每租户合计`。

## 迁移状态

- 已迁入（P7e）：`billing_price` 价目表、金额折算与用量/订单对账（迁移 + entity + 平台面端点）。
- 已迁入（B6a）：订单词汇与状态机（`order`）、订阅生命周期（`subscription`）、档位可售性（`plan`）。
- 已迁入（B6b）：`payment_order` / `subscription` 的行操作（`persistence`，事务由调用方提供）。
- 已迁入（B9）：`billing_price` 的行操作（`price_persistence`）与对账取数 SQL
  （`reconcile_source`）——service 层不再自己拼聚合查询。
- **已迁完**（P3b）：`src/services/{subscription,payment}` 只剩 HTTP 边界 —— 路由、契约形状、
  渠道适配（`channel`：出站 HTTP + 验签，不是账务口径）。
