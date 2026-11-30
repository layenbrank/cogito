# 崩溃现场：`0xc0000374 STATUS_HEAP_CORRUPTION`

> 2026-11 排查记录。**结论先行**：聊天 + 刷新这条路径上 Rust 侧没有任何 `unsafe`，
> 也没有裸内存构造；堆破坏来自**原生依赖或宿主 COM**，刷新只是让进程走到了堆校验的检测点。

## 为什么不是 Rust 代码写坏了堆

按路径逐项核对过：

| 环节 | 事实 |
| --- | --- |
| 聊天 SSE | 走 WebView 原生 `fetch`（`packages/agent-runtime/src/agentd/transport.ts`），Rust 不持有句柄 |
| 事件持久化 | `crates/command/src/agentTurn.rs` 全是安全代码，`Mutex<Hub>` + `VecDeque` |
| `src-tauri/crates/**` | `grep unsafe` 为 0 |
| `src-tauri/src/**` | 无 `Vec::from_raw_parts` / `transmute` / `static mut` / 自定义 allocator |

现存 `unsafe` 全部是 Win32 / COM FFI（截图、UIAutomation、内置浏览器截图、Job Object、
corex 管道、ConPTY、`std::env::set_var`），都不在聊天刷新路径上。

## 头号嫌疑：LanceDB / Arrow

`src/knowledge/vectorstore.rs` 已经在做防护：连接单例、写串行（`WRITE_LOCK`）、
维度校验先于 arrow、每个 await 带超时、`catch_unwind` 隔离 panic。

但 `catch_unwind` **兜不住堆破坏** —— 那是原生库越界写，堆管理器在下一次分配/释放时才发现。
若崩溃前一轮在跑知识库写入/检索，这是首选怀疑对象。

其次：WebView2 / wry 宿主 COM（刷新正是「大量分配/释放 + IPC 重建」的时刻，属于**检测点**
而不是第一案发现场）；再次是运行期 `std::env::set_var`（`system/proxy.rs`、`utils/sidecar.rs`）——
Windows CRT 的 env block 非线程安全，与并发 `getenv` 可能破坏堆。

## 怎么抓现场

1. 打开本地转储（不需要管理员）：
   ```powershell
   pwsh apps/client/scripts/enable-crash-dumps.ps1
   ```
   崩溃后 dump 落在 `%LOCALAPPDATA%\cogito-dumps`。
2. dev 构建默认 `debug = 0`（见 `Cargo.toml`），符号很差。需要可读栈时用：
   ```powershell
   $env:CARGO_PROFILE_DEV_DEBUG = '1'
   pnpm dev:client
   ```
   或直接用 `[profile.dev-debug]`（`cargo build --profile dev-debug`）。
3. 先看「是谁报的」——一条命令就能把范围缩到几个模块：
   ```powershell
   Get-WinEvent -FilterHashtable @{LogName='Application'; Id=1000} -MaxEvents 10 |
     Where-Object { $_.Message -match 'cogito' } | Format-List TimeCreated, Message
   ```
4. 分析 dump：
   ```
   windbg -z <file>.dmp
   !analyze -v
   ~*kb
   !heap -p -a <address>
   ```

## 分离变量

- 只跑长回合、**不**触发知识库索引 → 不再崩，指向 LanceDB；
- 只用主窗口、**不**开内置浏览器 tab → 不再崩，指向 WebView2 / CDP 那组 COM；
- 关掉「设置 → 代理」里的开关（不触发运行期 `set_var`）→ 不再崩，指向 env 竞争。

## 已知但仍未处理

- 运行期 `std::env::set_var`（`system/proxy.rs:99`、`utils/sidecar.rs:127`）应在启动期一次写好；
  短期至少串行化所有写侧调用（读侧仍可能并发，属于真实隐患）。
- 内置浏览器 CDP 事件回调里 `PWSTR` 未 `CoTaskMemFree`（`browser/cdp_events.rs`）——泄漏，不是破坏堆。
