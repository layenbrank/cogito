# 设备模拟 + 浏览器自动化验收清单

手动或由 Goal 模式 agent 按 playbook 走通。

## 基础链路

1. `cogito_browser_open` 打开目标页
2. H5：`cogito_browser_device` preset=`iphone-15-pro`，核对 readback.innerWidth≈393
3. `cogito_browser_wait` condition=`selector` / `clickable`
4. `cogito_browser_read` mode=`outline` → 取 selector
5. `cogito_browser_act` click / type / select
6. `cogito_browser_read` mode=`assertText` 或 `assertVisible`
7. `cogito_browser_screenshot` 目检
8. `cogito_browser_device` off=true 复原

## iframe（本轮新增，重点）

用 `https://www.w3schools.com/html/html_iframe.asp`（同源示例）与任意 OOPIF 站点
（跨域示例；也可以用自己的后台表单）验证：

1. `read` mode=`outline` → 能看到 iframe 内部元素，条目的 `frame` 是 1（0 是主 frame）
2. 用那个 selector 直接 `act` click → 应该点到 iframe 内的元素（不传 `frame` 也能命中：
   先主 frame、再按顺序找子 frame）
3. 主 frame 与 iframe 里有**同名 selector** 时，`act` 传 `frame`=1 必须命中 iframe 那个
4. `wait` condition=`clickable` + iframe 内 selector → 能等到
5. 跨域 OOPIF 同样要能点（旧实现完全做不到的一条）

## 标签持久化与惰性恢复

1. 开 3 个标签（不同站点）→ 关掉应用 → 重开
2. 打开浏览器面板：应看到 3 个标签，**每个左边有一个小圆点**（`loaded=false`）
   - 此刻任务管理器里 `msedgewebview2` 进程数不应因为「恢复」而增加
3. 面板一显示，活动标签自动物化（圆点消失、页面出现），其余仍是圆点
4. 点第 2 个标签：圆点消失、页面加载，地址/标题正确
5. 右键标签 → 复制标签页：新标签紧挨在原标签右边，地址相同
6. 右键标签 → 关闭其他标签页：只剩它一个
7. 右键标签 → 关闭全部标签页：面板空；重启后仍为空（`tabs.json` 里 tabs 为空）
8. 对**带圆点的标签**调 `cogito_browser_read`：应自动物化并读到内容（不需要先点它）
9. `cogito_browser_tabs` 返回全部标签（label / url / title / loaded / device）与 active
10. `COGITO_BROWSE_CDP_PORT=off` 下重复 1–4，行为一致（只是页面读写不可用）

## 端点前提

- 默认端口：正式包 19999 / dev 19998；探针：
  `pnpm --filter @cogito/agentd browse:probe -- --port 19999 --stress`
- `COGITO_BROWSE_CDP_PORT=off` 启动后：面板、地址栏、设备模拟、截图、网络面板仍然正常；
  `read` / `act` / `wait` 报「端点未启用」的明确错误（不是静默失败）

## 仍不做

- 文件上传 / 下载（`setInputFiles`、`Browser.setDownloadBehavior` 未接）
- dialog 自动应答、swipe 手势
- 非 Windows 平台（CDP 端点走的是 WebView2）
