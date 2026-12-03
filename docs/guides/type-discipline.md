# 类型规范（Type Discipline）

> 适用范围：本仓库全部 TypeScript（重点 `apps/agentd`）。
> 目标：**类型是契约，不是注释**。运行时边界之外的代码不允许靠断言「说服」编译器。

## 1. 硬规则

| # | 规则 | 检查方式 |
| --- | --- | --- |
| T1 | **禁止 `any`**（含 `: any`、`<any>`、`as any`） | `grep -E ':\s*any\b\|<any>\|\bas any\b'` 必须为 0 |
| T2 | **禁止 `as never`**：它让「形状不对」在编译期消失，运行时才炸 | 同上，grep `as never` 必须为 0 |
| T3 | **禁止 `as unknown as X`**，唯一例外见 §3 的「收窄点」 | grep `as unknown as`，命中必须能对应到下文的例外清单 |
| T4 | 非空断言 `!` 只允许用在**同一函数内刚赋值**的变量上；跨调用层级一律判空 | code review |
| T5 | 公开 API（导出的函数/方法）**不得返回 `unknown`**；返回 `unknown` 等于把断言成本转嫁给每个调用方 | code review |
| T6 | 可空资源用 `T \| null`，不用 `undefined as unknown as T` 占位 | code review |

## 2. `unknown` 的正确用法

`unknown` 不是问题，**无处消费的 `unknown` 才是**。它只该出现在三个位置：

1. **运行时边界**：`JSON.parse` 结果、HTTP `req.body`、ACP 报文、`z.unknown()`。
2. **透传给下游 SDK 的字段**：如 ACP 的 `params`、LangGraph 的 `payload`——agentd 不解释它的形状。
3. **`catch (error)`**：`error` 天生是 `unknown`，用 `instanceof Error` 收窄。

边界之后，**必须在同一个模块内把它收窄成领域类型**，再向上传递：

```ts
// ✅ 边界用 unknown，收窄后再给业务
function toReadTakeover(body: unknown): boolean {
  if (!isRecord(body)) return false
  return body.takeover === true // 只认字面量 true，不 `as boolean`
}
```

```ts
// ❌ 把 unknown 交给调用方，让每个调用点各写一遍断言
function readState(): Promise<{ values: unknown }> { ... }
const values = state.values as Record<string, unknown>
```

## 3. 收窄点（narrowing point）：JSON → 协议类型只允许一处断言

`as unknown as` 在「结构未知的 JSON」→「具体协议接口」这一步是 TypeScript 无法避免的，
但**必须收敛成一个函数**，并在函数里先用运行时校验确认**判别字段**：

```ts
// apps/agentd/src/goose/protocol.ts —— 全仓唯一允许的 `as unknown as`
function toReadMessage(value: Record<string, unknown>): JsonRpcResponse | JsonRpcNotification | null {
  if (typeof value.method === 'string') return value as unknown as JsonRpcNotification
  if (isJsonRpcID(value.id)) return value as unknown as JsonRpcResponse
  return null
}
```

规则：需要新字段时，**在收窄点补校验**，不要在调用点写断言。

## 4. 内部流转用具体类型

- 事件流的 `sync` 帧、闸门票据、图状态这类**内部已解析**的数据，用领域类型
  （`ApprovalRequest[]` / `ElicitationRequest[]` / `Record<string, unknown>`），不用 `unknown[]`。
  `unknown[]` 会把「运行时可能不是票据」的成本转嫁给客户端与测试。
- 端口/依赖注入用 `Pick<Class, 'methods'>` 定义窄接口（见 `GooseSupervisorPort`、
  `EventStorePort`、`GateStorePort`）：既避开 class 的私有字段，又保证方法签名不漂移。

## 5. 测试替身规范

| 场景 | 正确写法 | 错误写法 |
| --- | --- | --- |
| 假 ACP client / 假图 | **实现全部成员** + `satisfies GooseAcpClient` / `satisfies CompiledGraphLike` | `{...} as unknown as GooseAcpClient` |
| 只关心部分行为的替身 | `Partial<T>` + 显式 `overrides` 合并，缺失成员**抛错**而不是变成 `undefined` | `as never` |
| 刻意构造非法数据（测 NOT NULL、坏行容错） | 允许一次 `as unknown as`，**紧邻一行注释说明为什么** | 静默 `as any` |

`as never` 曾经在 13 个测试文件里用来绕过「stub 图不满足 `CompiledGraphLike`」，
实际上 stub 结构本来就满足——断言只是掩盖了「没人验证过它真的满足」。
去掉后 `satisfies` 会在编译期守住这件事。

## 6. 本次审查的例外清单（全部在 agentd）

| 位置 | 内容 | 为什么保留 |
| --- | --- | --- |
| `goose/protocol.ts:104/106` | `value as unknown as JsonRpcNotification / JsonRpcResponse` | §3 的收窄点；断言前已校验 `method` / `id` |
| `goal-store.test.ts:163` | `title: null as unknown as string` | 刻意违反 NOT NULL 以测事务回滚，已有注释 |
| 注释中的字样 | `avoid 'undefined as unknown as Timeout'` 等 | 文档说明，不是代码 |

审查后 `apps/agentd` 的统计：

- `any`：**0**
- `as never`：**0**
- `as unknown as`：**2**（同一收窄点）+ 1（刻意构造非法数据的测试）

## 7. CI 建议

在 `apps/agentd` 的 lint 流程里加一条 grep 守卫（比 ESLint 规则更直白、零配置）：

```powershell
$hits = Select-String -Path src\*.ts,src\**\*.ts -Pattern 'as never|:\s*any\b|\bas any\b'
if ($hits) { $hits; throw "类型逃逸：禁止 any / as never" }
```

`as unknown as` 不做全禁（收窄点需要），改为 code review + 上面这张例外清单维护。
