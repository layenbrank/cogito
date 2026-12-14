//! 浏览器工具面（`cogito_browser_*`）的**目录**。
//!
//! 目录与实现分开是刻意的：`cogito-core` 不能依赖 tauri，也就拿不到 `AppHandle`，
//! 但工具目录必须单点定义（否则 MCP `tools/list` 和前端审批看不到这些工具）。
//! 所以这里只给 `specs()` / `owns()`。
//!
//! 执行分两处（按能力分，不是历史遗留）：
//! - **宿主侧**（`src/bridge/app_tools.rs`）：建/关标签页、截图、网络、拦截、设备模拟 ——
//!   必须碰 `AppHandle` 或直接服务 UI；
//! - **agentd**（`apps/agentd/src/browser`）：`read` / `act` / `wait` ——
//!   只有 Playwright 能穿透 iframe 并做 actionability。
//!
//! 这些工具操作的是**用户正在看的那个内嵌浏览器**，不是网络抓取：`tab` 省略时
//! 一律落到当前活动标签页，和浏览器插件的直觉一致。

use serde_json::{Value, json};

use super::{Effect, ToolSpec};

pub const OPEN: &str = "cogito_browser_open";
pub const CLOSE: &str = "cogito_browser_close";
pub const TABS: &str = "cogito_browser_tabs";
pub const READ: &str = "cogito_browser_read";
pub const ACT: &str = "cogito_browser_act";
pub const WAIT: &str = "cogito_browser_wait";
pub const SCREENSHOT: &str = "cogito_browser_screenshot";
pub const NETWORK: &str = "cogito_browser_network";
pub const CONSOLE: &str = "cogito_browser_console";
pub const INTERCEPT: &str = "cogito_browser_intercept";
pub const DEVICE: &str = "cogito_browser_device";

const NAMES: [&str; 11] = [
    OPEN, CLOSE, TABS, READ, ACT, WAIT, SCREENSHOT, NETWORK, CONSOLE, INTERCEPT, DEVICE,
];

/// `tab` 的公共属性：省略即当前活动标签页
fn tab_property() -> Value {
    json!({
        "type": "string",
        "description": "标签页 label（形如 browser-<uuid>）；省略表示当前活动的那个；未选中的 tab 也可传"
    })
}

/// 可选的 frame 序号：不传就在「主 frame → 各子 frame」里自动找
fn frame_property() -> Value {
    json!({
        "type": ["integer", "string"],
        "description": "iframe 序号（read 的 outline 结果里带 frame 字段）；省略则先找主 frame、再按顺序找各子 frame。read 的 text / outline 可传 'all' 合并全部帧；传了不存在的序号会直接报错，而不是静默返回空"
    })
}

fn spec(name: &str, description: &str, effect: Effect, input_schema: Value) -> ToolSpec {
    // 风险等级由 effect 推导：浏览器工具的副作用只落在用户正在看的那个标签页上，
    // 不需要 Guarded 那层「按参数再判一次」。
    super::describe(name, description, effect, input_schema)
}

#[must_use]
pub fn specs() -> Vec<ToolSpec> {
    vec![
        spec(
            OPEN,
            "在内嵌浏览器里打开一个地址，返回标签页的 label。默认复用同 host+port 的已有标签并激活；需要并列开多页时传 forceNew=true。用户能看到这个页面。",
            Effect::Read,
            json!({
                "type": "object",
                "properties": {
                    "url": { "type": "string", "description": "要打开的地址，可以省略协议（example.com 会补 https://）" },
                    "forceNew": {
                        "type": "boolean",
                        "description": "true 时强制新建标签页；默认 false，同 host+port 已有标签则复用并激活"
                    }
                },
                "required": ["url"]
            }),
        ),
        spec(
            CLOSE,
            "关闭一个标签页（tab 省略则关当前活动的那个）。验证完把为测试开过的页面收掉，不要留给用户手动关。",
            Effect::Read,
            json!({
                "type": "object",
                "properties": {
                    "tab": tab_property()
                }
            }),
        ),
        spec(
            TABS,
            "列出内嵌浏览器里的所有标签页：label（其余工具的 tab 参数就用它）、地址、标题、loaded（false = 上次会话恢复出来的、点开才创建页面）、设备模拟状态，以及当前活动标签。会话重启、换了模型或不清楚现在有哪些页时先调它。",
            Effect::Read,
            json!({
                "type": "object",
                "properties": {}
            }),
        ),
        spec(
            READ,
            "读取内嵌浏览器的页面：`outline` 返回可交互元素清单（带 selector，可直接喂给 cogito_browser_act），`text` 返回正文。老后台的主体常在一个 iframe 里：正文读不到时先看 outline 返回的 frame 字段，再用 frame 指定或传 'all' 合并全部帧。`text` 配上 selector 则返回**单个元素的值**（innerText / value / checked / 属性），用来取“某个单元格/输入框到底写了什么”。`assertText` / `assertVisible` 做断言，失败时附当前文本片段、最相近的前缀命中与命中次数，不用再人工比对。",
            Effect::Read,
            json!({
                "type": "object",
                "properties": {
                    "tab": tab_property(),
                    "frame": frame_property(),
                    "mode": {
                        "type": "string",
                        "enum": ["outline", "text", "assertText", "assertVisible"],
                        "description": "默认 outline；text 不带 selector 时返回正文（可配 frame）；assertText 需 value=期望子串；assertVisible 需 selector"
                    },
                    "limit": {
                        "type": "integer",
                        "minimum": 1,
                        "description": "「outline」最多返回多少个可交互元素，默认 60，上限 200（不影响正文）"
                    },
                    "maxChars": { "type": "integer", "minimum": 200, "description": "「text」返回的正文上限（字符），默认 8000，上限 200000；超出时 truncated=true" },
                    "selector": { "type": "string", "description": "assertVisible 的选择器；assertText 的断言范围；text 模式下表示取这个元素的值（而不是整页正文）" },
                    "value": { "type": "string", "description": "assertText 的期望子串" },
                    "includeHidden": { "type": "boolean", "description": "outline 是否包含隐藏元素（默认 false；包含时隐藏项带 hidden:true，skippedHidden 仍会计数）" }
                }
            }),
        ),
        spec(
            ACT,
            "操作内嵌浏览器：点击 / 双击 / 输入 / 追加键入 / 清空 / 按键 / 滚动 / 悬停 / 刷新 / 选择 native select / 勾选。selector 用 cogito_browser_read 返回的那个。会自动滚入视口、等到元素可交互再动作；iframe 里的元素同样可以操作（selector 撞车时用 frame 指定第几个）。type 是**覆盖**式输入（先清空再写），要保留原内容并追加用 append。点完需要等新页面或接口稳下来时传 waitAfter。设备模拟（cogito_browser_device）下 click 会走触摸派发，返回值里的 mode 说明实际通道：playwright / force。",
            Effect::Write,
            json!({
                "type": "object",
                "properties": {
                    "tab": tab_property(),
                    "frame": frame_property(),
                    "action": {
                        "type": "string",
                        "enum": [
                            "click",
                            "dblclick",
                            "type",
                            "append",
                            "clear",
                            "press",
                            "scroll",
                            "hover",
                            "reload",
                            "select",
                            "check",
                            "uncheck"
                        ],
                        "description": "scroll 作用于整个页面（value 为像素），reload 重载当前页（不需要 selector），clear / check / uncheck 不需要 value，其余作用于 selector"
                    },
                    "selector": { "type": "string", "description": "CSS 选择器；scroll 与 reload 时可省略" },
                    "value": { "type": "string", "description": "type 的输入 / append 追加的内容 / press 的按键 / scroll 像素 / reload=hard / select 的选项" },
                    "waitAfter": {
                        "type": "string",
                        "enum": ["nav", "idle"],
                        "description": "动作后额外等待：nav = 等新文档就位（点链接跳转后用），idle = 等短窗口无新请求（接口驱动的页面）"
                    }
                },
                "required": ["action"]
            }),
        ),
        spec(
            WAIT,
            "等待页面条件：selector 出现/可点，或 networkIdle。替代固定 sleep，走通 H5/PC 交互链时优先用它。iframe 里的元素也能等（selector 撞车时用 frame 指定）。networkIdle 只适合会安静下来的页面：老后台常有轮询 / 长连接，那类页面等 selector / visible 或具体请求，不要反复等 networkIdle。",
            Effect::Read,
            json!({
                "type": "object",
                "properties": {
                    "tab": tab_property(),
                    "frame": frame_property(),
                    "condition": {
                        "type": "string",
                        "enum": ["selector", "visible", "clickable", "networkIdle"],
                        "description": "默认 selector（元素出现在 DOM）；visible=可见；clickable=可见且未 disabled；networkIdle=连续 500ms 无在飞请求（长轮询 / 长连接页面永远不会满足，别用它）"
                    },
                    "selector": { "type": "string", "description": "CSS 选择器；networkIdle 时可省略" },
                    "timeoutMs": {
                        "type": "integer",
                        "minimum": 100,
                        "description": "超时毫秒，默认 8000，上限 60000"
                    }
                }
            }),
        ),
        spec(
            SCREENSHOT,
            "对当前标签页截图，返回一张图片。只读 DOM 拿不到视觉信息（配色、间距、字体、布局、图片/图表内容）—— 需要判断页面到底长什么样、样式对不对、有没有错位，或者要看图本身时用它。默认是眼前这一屏（完整视口）；只有需要滚动区域以下的内容时才传 fullPage=true。回执里还带 path（已落盘的位置）：如果当前客户端没能展示图片，用这个路径直接读文件。",
            Effect::Read,
            json!({
                "type": "object",
                "properties": {
                    "tab": tab_property(),
                    "fullPage": {
                        "type": "boolean",
                        "description": "true 时截整页（含视口以外）。默认 false，只截当前视口。整页图更大，且 Chromium 偶尔会在底部重复顶部内容"
                    }
                }
            }),
        ),
        spec(
            NETWORK,
            "查看这个标签页的网络请求。默认返回列表（方法 / URL / 状态码 / 大小 / 耗时，最新的在前）；传 requestId 则返回**那一条的详情**：请求体（postData）与响应体（responseBody，截断到 2 万字符，取不到时带 bodyError 说明原因）。接口级验证（查询参数对不对、返回的数据对不对）用 requestId 那条路径。列表里 pending=true 表示请求还在路上（状态码、大小、失败原因都尚未回填），不是失败；被掐断的请求带 error（如 net::ERR_BLOCKED_BY_CLIENT），不算 pending。",
            Effect::Read,
            json!({
                "type": "object",
                "properties": {
                    "tab": tab_property(),
                    "requestId": { "type": "string", "description": "列表里的 id；传了就返回这一条的请求体 / 响应体，而不是列表" },
                    "filter": { "type": "string", "description": "URL 子串过滤，例如 api/ 或某个域名" },
                    "limit": { "type": "integer", "minimum": 1, "description": "最多返回多少条，默认 200" }
                }
            }),
        ),
        spec(
            CONSOLE,
            "读取这个标签页的控制台输出与未捕获异常（最新的在前）。页面 JS 报错、console.error、资源加载失败的真实原因都在这里——比盯着 network 的状态码猜可靠得多。level 可只取 error / exception；回执里的 errorCount 一眼就能看出这页有没有报错。",
            Effect::Read,
            json!({
                "type": "object",
                "properties": {
                    "tab": tab_property(),
                    "level": {
                        "type": "string",
                        "description": "只看某一档：log / warning / error / info / debug / exception；省略返回全部"
                    },
                    "limit": { "type": "integer", "minimum": 1, "description": "最多返回多少条，默认 100，上限 300" }
                }
            }),
        ),
        spec(
            INTERCEPT,
            "设置请求拦截规则：命中 pattern 的请求可以直接掉断（block）、换成固定响应（mock），或者改地址/改头/改体后再放行（edit，即改参重发）。pattern 是 URL 子串，不是 glob/正则：**不要写 `**` 或 `*`**（会直接报错），写 `HuLibd/list` 这样的片段即可。传空数组关闭拦截。规则在当前标签页内一直生效，用完就清掉；回执里的 matched 会随命中累计，恒为 0 说明 pattern 没写对或还没发相关请求。",
            Effect::Write,
            json!({
                "type": "object",
                "properties": {
                    "tab": tab_property(),
                    "rules": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {
                                "pattern": { "type": "string", "description": "URL 子串，命中即生效；不支持 * / ** 通配符" },
                                "action": { "type": "string", "enum": ["block", "mock", "edit"] },
                                "status": { "type": "integer", "description": "mock 的状态码，默认 200" },
                                "body": { "type": "string", "description": "mock 的响应体原文" },
                                "mime": { "type": "string", "description": "mock 的 Content-Type，默认 application/json" },
                                "url": { "type": "string", "description": "edit：把请求改发到这个地址" },
                                "headers": {
                                    "type": "array",
                                    "description": "edit：覆盖/追加的请求头",
                                    "items": {
                                        "type": "object",
                                        "properties": {
                                            "name": { "type": "string" },
                                            "value": { "type": "string" }
                                        },
                                        "required": ["name", "value"]
                                    }
                                },
                                "postData": { "type": "string", "description": "edit：替换的请求体原文" }
                            },
                            "required": ["pattern", "action"]
                        }
                    }
                },
                "required": ["rules"]
            }),
        ),
        spec(
            DEVICE,
            "把内嵌浏览器切换成某个设备（移动端 H5 调试）：设定 CSS 视口尺寸、DPR、移动端 UA、触摸与 `pointer: coarse`，并把预览缩放适配面板。验 H5 移动端效果前先用它切设备，再用 cogito_browser_read / cogito_browser_screenshot 看效果；用完传 off=true 复原。判断是否真的复原看 readback 的 innerWidth / userAgent / pointerCoarse：dpr 跟随系统显示缩放（Windows 300% 就是 3），不一定是模拟残留。",
            Effect::Write,
            json!({
                "type": "object",
                "properties": {
                    "tab": tab_property(),
                    "preset": {
                        "type": "string",
                        "enum": ["iphone-15-pro", "iphone-se", "pixel-8", "ipad-mini", "android", "desktop"],
                        "description": "预设设备（iPhone 15 Pro / iPhone SE / Pixel 8 / iPad Mini / Android / 桌面）；与 width+height 二选一"
                    },
                    "width": { "type": "integer", "minimum": 1, "description": "自定义 CSS 视口宽度" },
                    "height": { "type": "integer", "minimum": 1, "description": "自定义 CSS 视口高度" },
                    "dpr": { "type": "number", "description": "devicePixelRatio；省略 = 跟随系统" },
                    "mobile": { "type": "boolean", "description": "是否按移动端处理（默认 true：触摸合成 + pointer: coarse）" },
                    "userAgent": { "type": "string", "description": "覆盖 UA；省略 = 用预设的，桌面预设则保持桌面 UA" },
                    "off": { "type": "boolean", "description": "传 true 退出模拟，恢复桌面视口与 UA" }
                }
            }),
        ),
    ]
}

/// 这个名字是否归浏览器工具面管（`bridge` 靠它决定交给谁执行）
#[must_use]
pub fn owns(name: &str) -> bool {
    NAMES.contains(&name)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn catalog_covers_every_owned_name() {
        let names: Vec<String> = specs().into_iter().map(|spec| spec.name).collect();
        for name in NAMES {
            assert!(names.iter().any(|item| item == name), "{name} 缺描述");
        }
    }

    #[test]
    fn every_schema_is_object() {
        for spec in specs() {
            assert_eq!(
                spec.input_schema.get("type").and_then(Value::as_str),
                Some("object"),
                "{} 的 inputSchema 必须是 object",
                spec.name
            );
        }
    }

    #[test]
    fn read_spec_separates_entry_limit_from_text_length() {
        let read = specs()
            .into_iter()
            .find(|spec| spec.name == READ)
            .expect("read 工具必须在目录里");
        let properties = &read.input_schema["properties"];
        assert!(properties.get("limit").is_some(), "outline 仍要能限条目数");
        assert!(
            properties.get("maxChars").is_some(),
            "正文长度必须单列：limit 曾经把 text 卡在 60 个字符"
        );
        assert!(
            read.description.contains("maxChars") || read.description.contains("正文"),
            "描述里要说清 text 有独立的长度上限"
        );
    }

    #[test]
    fn act_spec_documents_the_dispatch_mode() {
        let act = specs()
            .into_iter()
            .find(|spec| spec.name == ACT)
            .expect("act 工具必须在目录里");
        assert!(
            act.description.contains("mode"),
            "模拟态点击走哪条通道必须能从工具描述看出来"
        );
    }

    #[test]
    fn write_tools_are_exactly_act_intercept_and_device() {
        for spec in specs() {
            let expected = if matches!(spec.name.as_str(), ACT | INTERCEPT | DEVICE) {
                Effect::Write
            } else {
                Effect::Read
            };
            assert_eq!(spec.effect, expected, "{} 的效果标错了", spec.name);
        }
    }

    #[test]
    fn wait_spec_is_read_and_listed() {
        assert!(NAMES.contains(&WAIT));
        let wait = specs()
            .into_iter()
            .find(|spec| spec.name == WAIT)
            .expect("wait 工具必须在目录里");
        assert_eq!(wait.effect, Effect::Read);
    }

    #[test]
    fn screenshot_full_page_is_opt_in() {
        let shot = specs()
            .into_iter()
            .find(|spec| spec.name == SCREENSHOT)
            .expect("截图工具必须在目录里");
        let full_page = &shot.input_schema["properties"]["fullPage"];
        assert_eq!(full_page["type"], "boolean");
        let required = shot.input_schema.get("required").and_then(Value::as_array);
        assert!(
            required.is_none_or(|items| !items.iter().any(|item| item == "fullPage")),
            "fullPage 必须可选，默认仍是当前视口"
        );
    }

    #[test]
    fn device_spec_covers_profiles_and_off() {
        let device = specs()
            .into_iter()
            .find(|spec| spec.name == DEVICE)
            .expect("设备工具必须在目录里");
        let properties = &device.input_schema["properties"];
        assert!(properties.get("tab").is_some(), "要能指定标签页");
        assert!(properties.get("preset").is_some());
        assert!(properties.get("width").is_some());
        assert!(properties.get("height").is_some());
        assert!(properties.get("dpr").is_some());
        assert!(properties.get("mobile").is_some());
        assert!(properties.get("userAgent").is_some());
        assert!(properties.get("off").is_some(), "退出模拟只能靠 off");
        assert!(
            device.input_schema.get("required").is_none(),
            "全部可选：preset 与 width+height 二选一，由实现校验"
        );
    }
}
