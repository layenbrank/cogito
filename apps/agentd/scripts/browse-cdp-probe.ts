/**
 * browse 子 webview 的 CDP 端点探针（Playwright 改造的 Phase 0 门禁）。
 *
 * 为什么要有它：browse 的自动化原先是「宿主进程内直接调 WebView2 的
 * `CallDevToolsProtocolMethod`」，但要交给 Playwright 就必须有一个**真实可达的 CDP
 * 端点**（WebView2 的事件订阅按事件名逐个登记，没有通配事件流，宿主侧写透明代理
 * 这条路不成立）。这个脚本不引入任何新依赖，只用 Node 内置的 WebSocket 说 CDP，
 * 用来确认下面四件事在真实运行的应用上成立：
 *
 * 1. `--remote-debugging-port` 真的起来了（`/json/version` 有 `webSocketDebuggerUrl`）；
 * 2. 每个 browse tab 都出现在 `/json/list` 里且 `type=page`；
 * 3. 页面级域可用（`Browser.getVersion` / `Page.getFrameTree` / `Runtime.evaluate`）；
 * 4. iframe 能单独拿到执行上下文 —— 包括跨域 OOPIF（走 `Target.setAutoAttach` 的
 *    flat session），这是「browse 现在操作不了 iframe」这个问题的核心验证点。
 *
 * 用法：
 *
 * ```powershell
 * # 1. 带端口启动 dev 客户端（打包版同理，设好用户环境变量即可）
 * $env:COGITO_BROWSE_CDP_PORT = '19999'; pnpm dev:client:isolated
 * # 2. 在应用里打开一个带 iframe 的页面（浏览器面板），然后
 * pnpm --filter @cogito/agentd browse:probe -- --port 19999
 * ```
 *
 * 退出码：0 = 全部通过；1 = 有断言失败（打印哪一条）。
 */

type Json = Record<string, unknown>;

interface FrameNode {
  frame: { id: string; url: string; name?: string; parentId?: string };
  childFrames?: FrameNode[];
}

interface ContextInfo {
  /** 所属 CDP session（OOPIF 在独立 session 上） */
  session: string;
  contextId: number;
  frameId: string;
  origin: string;
  isDefault: boolean;
}

interface ProbeResult {
  name: string;
  ok: boolean;
  detail: string;
}

const results: ProbeResult[] = [];

function check(name: string, ok: boolean, detail: string): void {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name} — ${detail}`);
}

function parsePort(argv: string[]): number {
  const inline = argv.find(function (value) {
    return value.startsWith('--port=');
  });
  if (inline) return Number(inline.slice('--port='.length));
  const index = argv.indexOf('--port');
  if (index >= 0 && argv[index + 1]) return Number(argv[index + 1]);
  return Number(process.env.COGITO_BROWSE_CDP_PORT ?? 0);
}

async function getJSON(port: number, path: string): Promise<unknown> {
  const response = await fetch(`http://127.0.0.1:${port}${path}`);
  if (!response.ok) throw new Error(`GET ${path} → ${response.status}`);
  return response.json();
}

type CdpListener = (method: string, params: Json, sessionId: string) => void;

interface CdpWaiter {
  resolve: (value: Json) => void;
  reject: (error: Error) => void;
}

/** 极简 CDP 客户端：只把 id → promise 对上，外加 sessionId 透传。 */
interface CdpClient {
  on(listener: CdpListener): void;
  send(method: string, params?: Json, sessionId?: string): Promise<Json>;
  close(): void;
}

/**
 * 连上调试端点。
 *
 * 用工厂 + 闭包而不是 class：仓库禁箭头函数，而 class 方法里的回调要访问实例成员就得
 * `const self = this`，`no-this-alias` 又不允许 —— 闭包把这两个约束一起避开。
 */
function connectCDP(url: string): Promise<CdpClient> {
  const ws = new WebSocket(url);
  const pending = new Map<number, CdpWaiter>();
  const listeners: CdpListener[] = [];
  let seq = 0;

  ws.addEventListener('message', function (event: MessageEvent) {
    const message = JSON.parse(String(event.data)) as Json;
    const id = message.id as number | undefined;
    if (typeof id === 'number') {
      const waiter = pending.get(id);
      if (!waiter) return;
      pending.delete(id);
      if (message.error) {
        waiter.reject(new Error(JSON.stringify(message.error)));
      } else {
        waiter.resolve((message.result ?? {}) as Json);
      }
      return;
    }
    const method = message.method as string | undefined;
    if (!method) return;
    const params = (message.params ?? {}) as Json;
    const sessionId = (message.sessionId as string | undefined) ?? '';
    for (const listener of listeners) listener(method, params, sessionId);
  });

  const opened = new Promise<void>(function (resolve, reject) {
    ws.addEventListener('open', function () {
      resolve();
    }, { once: true });
    ws.addEventListener('error', function () {
      reject(new Error(`连不上 ${url}`));
    }, { once: true });
  });

  return opened.then(function (): CdpClient {
    return {
      on(listener: CdpListener): void {
        listeners.push(listener);
      },
      send(method: string, params: Json = {}, sessionId?: string): Promise<Json> {
        const id = ++seq;
        const payload: Json = { id, method, params };
        if (sessionId) payload.sessionId = sessionId;
        return new Promise<Json>(function (resolve, reject) {
          pending.set(id, { resolve, reject });
          ws.send(JSON.stringify(payload));
        });
      },
      close(): void {
        ws.close();
      },
    };
  });
}

function flattenFrames(node: FrameNode, depth = 0, out: { depth: number; frame: FrameNode['frame'] }[] = []) {
  out.push({ depth, frame: node.frame });
  for (const child of node.childFrames ?? []) flattenFrames(child, depth + 1, out);
  return out;
}

async function main(): Promise<void> {
  const port = parsePort(process.argv.slice(2));
  if (!Number.isInteger(port) || port < 1024) {
    console.error(
      `需要一个端口：--port 19999 或环境变量 COGITO_BROWSE_CDP_PORT。应用侧必须带 COGITO_BROWSE_CDP_PORT 启动，否则不会监听调试端口。`,
    );
    process.exitCode = 1;
    return;
  }

  // 1. 端点存在
  const version = (await getJSON(port, '/json/version')) as Json;
  const wsUrl = version.webSocketDebuggerUrl as string | undefined;
  check('端点可访问', Boolean(wsUrl), `Browser=${String(version.Browser)} ws=${wsUrl ?? '(缺失)'}`);
  if (!wsUrl) {
    process.exitCode = 1;
    return;
  }

  // 2. tab 列表
  const targets = (await getJSON(port, '/json/list')) as Json[];
  const pages = targets.filter(function (item) {
    return item.type === 'page';
  });
  check(
    'tab 出现在 /json/list',
    pages.length > 0,
    `${pages.length} 个 page（共 ${targets.length} 个 target）`,
  );

  const cdp = await connectCDP(wsUrl);
  const contexts: ContextInfo[] = [];
  // 当前 tab 所属的 session 集合：自身 + flat 自动挂上的 OOPIF 子 target
  let pageSessions = new Set<string>();
  cdp.on(function (method, params, sessionId) {
    if (method === 'Target.attachedToTarget') {
      const child = params.sessionId;
      if (typeof child === 'string') {
        pageSessions.add(child);
        // 子 session（OOPIF）也要开 Runtime，否则它的执行上下文不会上报
        void cdp.send('Runtime.enable', {}, child).catch(function () {
          return undefined;
        });
      }
      return;
    }
    if (method !== 'Runtime.executionContextCreated') return;
    const context = params.context as Json | undefined;
    const auxData = (context?.auxData ?? {}) as Json;
    contexts.push({
      session: sessionId,
      contextId: Number(context?.id),
      frameId: String(auxData.frameId ?? ''),
      origin: String(context?.origin ?? ''),
      isDefault: Boolean(auxData.isDefault),
    });
  });

  // 3. 浏览器域
  const browserVersion = await cdp.send('Browser.getVersion');
  check(
    'Browser.getVersion',
    Boolean(browserVersion.product),
    `${String(browserVersion.product)} / protocol ${String(browserVersion.protocolVersion)}`,
  );

  // 4. 逐 tab：帧树 + 逐帧执行上下文
  for (const page of pages) {
    const targetId = String(page.id);
    const label = `${String(page.url).slice(0, 60)}`;
    const attached = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    const sessionId = String(attached.sessionId);
    pageSessions = new Set([sessionId]);

    const tree = await cdp.send('Page.getFrameTree', {}, sessionId);
    const frames = flattenFrames(tree.frameTree as FrameNode);
    check(
      `帧树（${label}）`,
      frames.length > 0,
      frames.map(function (entry) {
        return `${'  '.repeat(entry.depth)}${entry.frame.url || 'about:blank'}`;
      }).join(' | '),
    );

    // flat session 的子 target（OOPIF）通过 attachedToTarget 事件暴露
    await cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, sessionId);
    await cdp.send('Runtime.enable', {}, sessionId);
    await new Promise(function (resolve) {
      setTimeout(resolve, 500);
    });

    const mine = contexts.filter(function (context) {
      return pageSessions.has(context.session);
    });
    const frameCount = new Set(mine.map(function (context) {
      return context.frameId;
    })).size;
    const isolatedCount = mine.filter(function (context) {
      return !context.isDefault;
    }).length;
    check(
      `执行上下文（${label}）`,
      mine.length > 0,
      `${mine.length} 个（含 ${frameCount} 个 frame，${isolatedCount} 个 isolated）`,
    );

    // 在每个默认上下文里求值：能拿到 href 说明该 frame 可被独立驱动
    let evaluated = 0;
    const failures: string[] = [];
    for (const context of mine.filter(function (item) {
      return item.isDefault;
    })) {
      try {
        const value = await cdp.send(
          'Runtime.evaluate',
          { expression: 'location.href', contextId: context.contextId, returnByValue: true },
          context.session || sessionId,
        );
        if (value.exceptionDetails) throw new Error('evaluate 抛异常');
        evaluated += 1;
      } catch (error) {
        failures.push(`${context.frameId || '(unknown)'}: ${(error as Error).message}`);
      }
    }
    check(
      `逐帧求值（${label}）`,
      evaluated > 0 && failures.length === 0,
      failures.length === 0 ? `${evaluated} 个 frame 求值成功` : failures.join('; '),
    );

    // 3a. 宿主注入的 label：Playwright 会话靠它把 label 和 page 对上。
    //     没有它就只能按 URL 猜，同站点开两页时会选错。
    const labelProbe = await cdp.send(
      'Runtime.evaluate',
      { expression: 'window.__cogitoLabel ?? null', returnByValue: true },
      sessionId,
    );
    const injected = (labelProbe.result as Json | undefined)?.value;
    check(
      `label 注入（${label}）`,
      typeof injected === 'string' && injected.startsWith('browser-'),
      typeof injected === 'string' ? injected : '(没有 __cogitoLabel)',
    );

    // 3b. rAF 是否还在跑：让位到窗口外之后如果页面被判成 hidden，rAF 会停摆，
    //     Playwright 的 actionability（两帧稳定）就会一路等到超时。
    const rafProbe = await cdp.send(
      'Runtime.evaluate',
      {
        expression: `new Promise(function (resolve) {
          var n = 0
          function step() { n += 1; if (n >= 2) resolve(n); else requestAnimationFrame(step) }
          requestAnimationFrame(step)
          setTimeout(function () { resolve(-1) }, 2000)
        })`,
        awaitPromise: true,
        returnByValue: true,
      },
      sessionId,
    );
    const rafValue = (rafProbe.result as Json | undefined)?.value;
    check(
      `rAF 仍在跑（${label}）`,
      rafValue === 2,
      rafValue === 2 ? '两帧正常回调' : `两帧内未回调（值=${String(rafValue)}，页面可能被判 hidden）`,
    );

    // 3c. 截图非空白：空白页面也能"截成功"，只能用体积做下限判断
    const shot = await cdp.send(
      'Page.captureScreenshot',
      { format: 'jpeg', quality: 60 },
      sessionId,
    );
    const base64 = typeof shot.data === 'string' ? shot.data : '';
    check(`截图非空白（${label}）`, base64.length > 2000, `${base64.length} 字符 base64`);
  }

  // 4. 反复 attach/detach：对齐 WebView2Feedback #5588 —— 关掉一个 webview
  //    可能让别的 target 被 detach。这里只验「连接本身不断」。
  if (process.argv.includes('--stress') && pages.length > 0) {
    const first = pages[0];
    const targetId = String(first.id);
    let failedDetach = 0;
    for (let round = 0; round < 20; round += 1) {
      try {
        const attached = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
        await cdp.send('Target.detachFromTarget', { sessionId: String(attached.sessionId) });
      } catch {
        failedDetach += 1;
      }
    }
    const alive = await cdp.send('Browser.getVersion');
    check(
      '反复 attach/detach 20 次后连接仍可用',
      failedDetach === 0 && Boolean(alive.product),
      failedDetach === 0 ? '全部成功' : `${failedDetach} 次失败`,
    );
  }

  cdp.close();

  const failed = results.filter(function (item) {
    return !item.ok;
  });
  console.log(`\n${results.length - failed.length}/${results.length} 项通过`);
  if (failed.length > 0) process.exitCode = 1;
}

main().catch(function (error: unknown) {
  console.error('探针失败：', error);
  process.exitCode = 1;
});
