/**
 * P3 验证：CDP 附着（人机同屏）。
 *
 * ## 为什么必须真跑一遍 Electron
 *
 * P3 的全部价值在一句话上：**Agent 能驱动用户眼前那个页面**。这句话
 * 用源码断言证明不了（契约只能证明「开关加了」），用 Chrome 里的
 * `verify:render` 更证明不了（那里连 `window.opc` 都没有）。
 *
 * 所以这里做一件很具体的事：起一个真的应用实例，然后开**两条独立的
 * CDP 连接**：
 *
 *   连接 ①（本脚本）     驱动应用自己的渲染进程：建会话 → 开面板 →
 *                        切到浏览器标签 → 加载探针页
 *   连接 ②（扮演 Agent） 从 `data/cdp.json` 里发现端点，附着到**同一个**
 *                        探针页 target 上，点一下页面里的按钮
 *
 * 点完之后读回页面状态：计数器变了，就说明「Agent 点哪、用户看哪」不是
 * 一句宣传语。两条连接是独立的（`connectOverCDP` 各建一个 session），
 * 连接 ② 对连接 ① 一无所知，除了那个共享的 target。
 *
 * ## 端点是怎么被发现的（这一段本身也是被测对象）
 *
 * 端口由 Chromium 用 `--remote-debugging-port=0` 自己选，写进 userData 下的
 * `DevToolsActivePort`；主进程再把它整理成 `data/cdp.json`。本脚本**只读
 * 这两个文件**，不看进程内存 —— 和真正的 Agent 走完全相同的发现路径。
 *
 * 运行：npx tsx scripts/verify-a79-cdp.ts
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer, get } from 'node:http';
import { chromium, type Browser, type Page } from 'playwright-core';

/**
 * 回环地址绝不能走宿主代理。
 *
 * 2026-11-11 本机实测：宿主注入 `HTTP_PROXY/HTTPS_PROXY=http://127.0.0.1:56191`
 * 且没有 `NO_PROXY` 时，Playwright 的 `connectOverCDP()` 去回环端口取
 * `/json/version` 会被代理接管，拿到 404，整段冒烟假红成 41/42；清掉代理变量后
 * 同一份代码 48/48。`launchApp()` 只清了**子进程**的代理变量，但 Playwright
 * 的请求走的是**本进程**，所以必须在这里补一道。
 *
 * 只把回环加进 NO_PROXY，其它地址仍按宿主代理走 —— 不改脚本的其它网络行为。
 */
for (const key of ['NO_PROXY', 'no_proxy']) {
  const prev = (process.env[key] ?? '').split(',').map(s => s.trim()).filter(Boolean);
  process.env[key] = [...new Set([...prev, '127.0.0.1', 'localhost', '::1'])].join(',');
}

const failures: string[] = [];
const checks = { total: 0 };

function ok(cond: boolean, label: string, detail?: string) {
  checks.total++;
  if (!cond) failures.push(detail ? `${label} —— ${detail}` : label);
}

function read(rel: string): string {
  return fs.readFileSync(path.join(process.cwd(), rel), 'utf8');
}

const SLEEP = (ms: number) => new Promise(r => setTimeout(r, ms));

/**
 * 带超时的 fetch。API 卡住时不能把整个冒烟无限期拖住（实测挂住过）。
 *
 * M01：harness 模式下 /api/* 需要 x-opc-token —— runSmoke 把令牌文件路径
 * 挂到 harnessTokenFile，这里每请求现读（重启会换代）。
 */
let harnessTokenFile: string | null = null;
async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const headers: Record<string, string> = { ...((init?.headers as Record<string, string>) ?? {}) };
  if (harnessTokenFile) {
    try {
      const token = (JSON.parse(fs.readFileSync(harnessTokenFile, 'utf8')) as { token?: string }).token;
      if (token) headers['x-opc-token'] = token;
    } catch {
      /* 令牌文件还没落（探针在握手前打）→ 无头请求；/api/health 有豁免 */
    }
  }
  // 整链后段负载下，CDP 端点发现这一次 fetch 曾被 20s 硬截止误杀
  // （同代码单跑 57/57 绿，整链第 124 段 44/45 + TimeoutError）。
  // 这里只放宽**夹具等待**到 60s，端点/回环/target 唯一性等产品断言不变。
  const res = await fetch(url, { ...init, headers, signal: AbortSignal.timeout(60_000) });
  return (await res.json()) as T;
}

/* ── A. 源码契约 ─────────────────────────────────────────────────────── */
function checkContracts() {
  const cdp = read('electron/cdp.ts');

  // 端口交给 Chromium：`=0` + 读 DevToolsActivePort，而不是自己占端口猜
  ok(cdp.includes("appendSwitch('remote-debugging-port', '0')"), '契约：端口用 =0 交给 Chromium 分配');
  ok(cdp.includes('DevToolsActivePort'), '契约：从 DevToolsActivePort 读回真实端口');
  ok(cdp.includes("appendSwitch('remote-debugging-address', '127.0.0.1')"), '契约：显式只绑回环');
  ok(!/pickFreeLoopbackPort|net\.createServer/.test(cdp), '契约：没有自己占端口猜端口号的逻辑');
  ok(cdp.includes("process.env.OPC_CDP === '0'"), '契约：OPC_CDP=0 能关掉调试端口');

  // P0-01（2026-11-26）：默认关闭，偏好/环境变量显式开启才开
  ok(/export function cdpShouldEnable\(\)/.test(cdp), '契约：CDP 判定有单一出口 cdpShouldEnable()');
  ok(cdp.includes("process.env.OPC_CDP === '1'"), '契约：OPC_CDP=1 强制开（脚本/闸门用）');
  ok(cdp.includes('loadPrefs().cdpEnabled === true'), '契约：偏好 cdpEnabled 显式 true 才开（缺键=关）');
  ok(/if \(!cdpShouldEnable\(\)\)/.test(cdp), '契约：开关层与端点层都走同一判定（默认关）');

  // 端点要落地：Agent 是外部子进程，看不见主进程内存
  ok(cdp.includes("CDP_FILE_NAME = 'cdp.json'"), '契约：描述符文件名固定');
  ok(cdp.includes('writeCdpDescriptor'), '契约：描述符会写盘');
  ok(cdp.includes('process.env.OPC_CDP_ENDPOINT'), '契约：端点同时进环境变量（子进程继承）');
  ok(cdp.includes('process.env.OPC_CDP_TARGET'), '契约：预览视图 target 的 ws 也进环境变量');

  // target 解析：认错比认不出危险得多
  ok(cdp.includes('appUrls'), '契约：记录应用自己的窗口 URL');
  // e43487f 把「精确相等」换成了 isAppTarget()（同 origin + 路径前缀）：
  // 应用窗口的 URL 会变成 /chat/<id>、?glass=1，精确相等认不出来。
  // 断言钉住的是语义（排除应用自己的页面），不是某一种写法。
  ok(
    /function isAppTarget\(/.test(cdp) && /pages\.filter\(t => !isAppTarget\(t\.url\)\)/.test(cdp),
    '契约：解析 target 时把应用自己的窗口排除掉（同 origin + 路径前缀，不止精确相等）'
  );
  ok(/多于一个就宁可交出去 null/.test(cdp), '契约：候选不唯一时宁可给 null（不让 Agent 点到应用自己的界面）');

  // 主进程接线：开关必须在 ready 之前同步追加
  const main = read('electron/main.ts');
  ok(main.includes('enableCdp();'), '契约：main 调用了 enableCdp()');
  const enableIdx = main.indexOf('enableCdp();');
  const readyIdx = main.indexOf('app.whenReady()');
  ok(enableIdx > -1 && readyIdx > -1 && enableIdx < readyIdx, '契约：enableCdp() 在 app.whenReady() 之前（Chromium 初始化后追加开关无效）');
  ok(main.includes('await initCdpEndpoint()') || main.includes('initCdpEndpoint()'), '契约：ready 之后读回真实端口');
  ok(main.includes('setCdpAppUrls([url])'), '契约：把应用窗口 URL 交给 target 解析');
  ok(/void initCdpEndpoint\(\)\.then/.test(main), '契约：端点解析不阻塞窗口创建');

  // 视图导航后要刷新 target（URL 变了，Agent 手里的 ws 端点也得跟着变）
  const view = read('electron/browser-view.ts');
  ok(/did-navigate'[\s\S]{0,200}refreshCdpDescriptor/.test(view), '契约：did-navigate 后刷新 CDP target');
  ok(view.includes('refreshCdpDescriptor'), '契约：browser-view 引入 CDP 刷新');

  // 服务端路由只能读文件，不能 import electron（浏览器开发态服务跑在纯 Node 里）
  // F0-02②：/api/browser/cdp 已迁 server/routes/sessions.ts，接线判据跟着搬。
  const server = read('server/routes/sessions.ts');
  ok(server.includes('app.get("/api/browser/cdp"'), '契约：服务端暴露 /api/browser/cdp');
  ok(server.includes('fs.readFileSync(file, "utf8")'), '契约：服务端从文件读描述符（唯一真相）');
  const serverElectron = readdirSyncSafe('server').filter(f => /\.(ts|js)$/.test(f) &&
    /from ['"]electron['"]|require\(['"]electron['"]\)/.test(fs.readFileSync(path.join('server', f), 'utf8')));
  ok(serverElectron.length === 0, '契约：server/ 不 import electron', serverElectron.join(','));

  // preload 只给状态，不给 ws 端点（端点是要交给 Agent 的东西）
  const preload = read('electron/preload.cjs');
  ok(preload.includes('cdpInfo()'), '契约：preload 暴露 cdpInfo');
  ok(!/webSocketDebuggerUrl|wsUrl/.test(preload), '契约：preload 不泄露 ws 端点');

  // 端点怎么到 Agent 手里：主进程写进 process.env，子进程 spawn 时继承。
  // 这条链上任一处改成「显式白名单 env」，OPC_CDP_ENDPOINT 就会静默消失，
  // 而 Agent 侧的表现只是「连不上」—— 所以在这里钉住。
  // 2026-11-26：token 隔离后适配器不再裸写 `...process.env`，统一走
  // `agentChildEnv()` 收口。断言钉「走收口 + 收口函数保留全量 env（只删 token）」
  // 这个不变量，而不是钉 `...process.env` 这个会随重构漂移的实现字面量。
  const childEnv = read('server/child-env.ts');
  ok(/\.\.\.process\.env/.test(childEnv), '契约：子进程环境收口函数保留 process.env 全量（普通变量照常继承）');
  // P0-02 / 1.1：本机 token 与 CDP 端点都属于「本应用的敏感变量」，无条件剔除
  // （CDP 端点等于调试口访问权，不能顺着 env 交给不可信的 Agent 子进程）。
  ok(
    /ALWAYS_STRIP_ENV[\s\S]*?OPC_LOCAL_TOKEN_ENV[\s\S]*?'OPC_CDP_ENDPOINT'/.test(childEnv),
    '契约：收口函数无条件剔除本机 token 与 CDP 端点（ALWAYS_STRIP_ENV）'
  );
  // 反向探针：把 CDP 端点从剔除清单副本里删掉，断言必须判红
  {
    const stripped = childEnv.replace("'OPC_CDP_ENDPOINT',", '');
    ok(
      !/ALWAYS_STRIP_ENV[\s\S]*?OPC_LOCAL_TOKEN_ENV[\s\S]*?'OPC_CDP_ENDPOINT'/.test(stripped),
      '反向探针：剔除清单去掉 CDP 端点 → 判红'
    );
  }
  for (const adapter of ['server/agents/adapters/cli.ts', 'server/agents/adapters/acp.ts']) {
    const src = read(adapter);
    ok(
      /agentSpawnEnv\(|agentChildEnv\(/.test(src),
      `契约：${path.basename(adapter)} 的子进程走统一环境收口（本机 token 与别家 Key 不随 env 外传）`
    );
  }

  // 面板状态持久化
  const browserUi = read('src/components/WorkspaceBrowser.tsx');
  ok(browserUi.includes("LAST_URL_KEY = 'opc.workspace-last-url'"), '契约：上次 URL 有持久化键');
  ok(/isRestorableUrl/.test(browserUi) && /protocol === 'http:'/.test(browserUi), '契约：恢复 URL 前校验协议（localStorage 不是信任输入）');
  ok(browserUi.includes("nav.url !== 'about:blank'"), '契约：about:blank 不当成有效 URL');
  const panel = read('src/components/WorkspacePanel.tsx');
  ok(panel.includes("TAB_KEY = 'opc.workspace-tab'"), '契约：标签选择有持久化键');
}

function readdirSyncSafe(dir: string): string[] {
  try {
    return fs.readdirSync(path.join(process.cwd(), dir));
  } catch {
    return [];
  }
}

/* ── B. 真 Electron 冒烟 ─────────────────────────────────────────────── */

/** 探针页：一个按钮 + 一个计数器。Agent 点按钮，计数器就变。 */
const PROBE_HTML = `<!doctype html><meta charset="utf-8">
<title>cdp-probe</title>
<body style="margin:0;background:#0F6E56;color:#fff;font:14px system-ui,sans-serif">
  <div style="padding:20px">
    <div id="n" style="font-size:28px">0</div>
    <button id="b" style="margin-top:12px;padding:8px 18px;border:0;border-radius:8px;
      background:#fff;color:#0F6E56;font-size:14px;cursor:pointer">Agent 点我</button>
  </div>
  <script>window.__n = 0;
    document.getElementById('b').addEventListener('click', () => {
      window.__n++; document.getElementById('n').textContent = String(window.__n);
    });</script>
</body>`;

interface ActivePort {
  port: number;
  wsPath: string;
}

/** 读 userData 下的 DevToolsActivePort（Chromium 自己写的真实端口）。 */
async function waitForActivePort(userData: string, timeoutMs = 25_000): Promise<ActivePort | null> {
  const file = path.join(userData, 'DevToolsActivePort');
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const text = fs.readFileSync(file, 'utf8');
      const [p, ws] = text.split(/\r?\n/);
      const port = Number((p ?? '').trim());
      if (Number.isInteger(port) && port > 0) {
        return { port, wsPath: (ws ?? '').trim() || '/devtools/browser/' };
      }
    } catch {
      /* 还没写出来 */
    }
    await SLEEP(300);
  }
  return null;
}

/**
 * 等描述符文件落地（默认 / 负面用例都要它）。
 *
 * 整链负载下本脚本会同时挂着 3 个 Electron 实例，实测第 2 个写到盘上要 10s、
 * 第 3 个要 23s；原来 30×500ms（15s）的窗口会把「产品没写」和「还没轮到它启动」
 * 混成一件事，红点于是在「默认」和「负面」之间随机漂移。这里只放宽**夹具等待**，
 * `enabled=false` 的产品语义断言不变。
 */
async function waitForDescriptorFile(dataDir: string, timeoutMs = 60_000): Promise<{ enabled?: boolean } | null> {
  const file = path.join(dataDir, 'cdp.json');
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8')) as { enabled?: boolean };
    } catch {
      await SLEEP(500);
    }
  }
  return null;
}

/** 等 data/cdp.json 里的 target 解析到指定 URL。 */
async function waitForDescriptorTarget(dataDir: string, url: string, timeoutMs = 20_000) {
  const file = path.join(dataDir, 'cdp.json');
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const d = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (d?.target?.url === url) return d;
    } catch {
      /* 还没写出来 */
    }
    await SLEEP(300);
  }
  return null;
}

function httpGetJson<T>(port: number, urlPath: string): Promise<T | null> {
  return new Promise(resolve => {
    const req = get({ host: '127.0.0.1', port, path: urlPath, timeout: 2000 }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', c => (body += c));
      res.on('end', () => {
        try {
          resolve(JSON.parse(body) as T);
        } catch {
          resolve(null);
        }
      });
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => {
      req.destroy();
      resolve(null);
    });
  });
}

/** 起一次应用实例。返回子进程与隔离目录。 */
function launchApp(extraEnv: Record<string, string> = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opc-cdp-smoke-'));
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    OPC_SAFE_GRAPHICS: '1',
    OPC_USER_DATA_DIR: dataDir,
    OPC_DATA_DIR: dataDir,
    PORT: '0',
    ...extraEnv,
  };
  // 宿主 CLI 自带的这几个变量会把 electron 当 node 跑 / 让 CDP 走代理拿 502
  for (const key of [
    'NODE_OPTIONS',
    'ELECTRON_RUN_AS_NODE',
    'OPC_GLASS',
    'HTTP_PROXY',
    'http_proxy',
    'HTTPS_PROXY',
    'https_proxy',
  ]) {
    delete env[key];
  }
  const child = spawn(path.resolve('node_modules/electron/dist/electron.exe'), ['.', '--no-sandbox', '--disable-gpu-sandbox'], {
    cwd: process.cwd(),
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', d => (log += String(d)));
  child.stderr.on('data', d => (log += String(d)));
  return { child, dataDir, log: () => log };
}

async function runSmoke() {
  const root = process.cwd();
  fs.mkdirSync(path.join(root, '.tmp'), { recursive: true });

  // 探针页服务（与真实预览走同一条 http 加载路径）
  const probe = createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(PROBE_HTML);
  });
  await new Promise<void>(r => probe.listen(0, '127.0.0.1', r));
  const probePort = (probe.address() as { port: number }).port;
  const probeUrl = `http://127.0.0.1:${probePort}/`;

  // P0-01 后 CDP 默认关：正向用例必须显式 OPC_CDP=1（脚本逃生口），
  // 否则这里等不到 DevToolsActivePort，整条闸门会红在启动而非产品缺陷。
  const { child, dataDir, log } = launchApp({ OPC_CDP: '1' });
  harnessTokenFile = path.join(dataDir, 'harness-token.json');
  let harness: Browser | null = null;
  let agent: Browser | null = null;

  /**
   * 看门狗。
   *
   * 实测过一次：脚本在某个等待上挂住，十分钟没有任何输出，只能手动杀。
   * 冒烟脚本挂住比失败更糟 —— 失败会告诉你哪里错了，挂住只浪费所有人的时间。
   * 所以这里给一个总上限，超时就连子进程一起收掉并明确报出来。
   */
  const watchdog = setTimeout(() => {
    try {
      child.kill();
    } catch {
      /* 已经退了 */
    }
    console.error('冒烟看门狗超时（180s）—— 应用或 CDP 连接卡住了');
    console.error(log().slice(-2500));
    process.exit(1);
  }, 180_000);

  try {
    // ── 端点发现：只靠 Chromium 写的文件，和真正的 Agent 同一条路 ──
    console.log('  · 等 DevToolsActivePort…');
    const active = await waitForActivePort(dataDir);
    ok(!!active, '冒烟：Chromium 写出了 DevToolsActivePort（端口真的开了）');
    if (!active) throw new Error('没拿到调试端口\n' + log().slice(-1500));

    // 主机名必须是回环：暴露到局域网等于把应用交给全网
    const version = await httpGetJson<{ webSocketDebuggerUrl?: string; Browser?: string }>(
      active.port,
      '/json/version'
    );
    ok(!!version?.webSocketDebuggerUrl, '冒烟：/json/version 可用');
    ok(
      (version?.webSocketDebuggerUrl ?? '').startsWith('ws://127.0.0.1:'),
      '冒烟：浏览器级 ws 端点绑在回环上',
      version?.webSocketDebuggerUrl
    );

    console.log('  · 连接 ①（驱动应用渲染进程）…');
    /* ── 连接 ①：本脚本，驱动应用自己的渲染进程 ── */
    harness = await chromium.connectOverCDP(`http://127.0.0.1:${active.port}`, { timeout: 20_000 });
    // M01：窗口等 harness 握手后才 loadURL —— CDP 连上时页面可能还没出生，轮询等
    let appPage = null;
    for (let i = 0; i < 50 && !appPage; i++) {
      appPage = harness.contexts().flatMap(c => c.pages())[0] ?? null;
      if (!appPage) await SLEEP(300);
    }
    if (!appPage) throw new Error('没找到应用窗口的 page');
    await appPage.waitForFunction(() => document.querySelector('nav') !== null, { timeout: 40_000 });

    const m = log().match(/地址:\s*http:\/\/127\.0\.0\.1:(\d+)/);
    if (!m) throw new Error('没从启动日志拿到 API 端口\n' + log().slice(-1500));
    const api = `http://127.0.0.1:${m[1]}`;

    const { session } = await fetchJson<{ session?: { id?: string } }>(`${api}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'CDP 附着实拍', cwd: root }),
    });
    ok(!!session?.id, '冒烟：会话创建成功');
    if (!session?.id) throw new Error('会话没建出来');

    await appPage.goto(`${api}/chat/${session.id}`, { waitUntil: 'domcontentloaded' });
    await appPage.evaluate(() => {
      try {
        // App.tsx 存的开关值就是 '1' / '0'（`=== '1'` 判定）。
        // 这里曾写成 'true'，读回来恒为 false —— 面板永远不挂，等 tablist 必然超时。
        localStorage.setItem('opc.workspace-open', '1');
      } catch {
        /* 隐私模式 */
      }
    });
    await appPage.reload({ waitUntil: 'domcontentloaded' });
    await appPage.waitForFunction(() => document.querySelector('nav') !== null, { timeout: 40_000 });

    // 面板渲染要等两件事：localStorage 读回来、会话列表 fetch 完（currentSession
    // 有了面板才会挂）。所以先等 tablist 出现，等不到再点一次栏头开关 ——
    // 不猜时序，两种顺序都要能工作。
    const ensurePanel = async () => {
      try {
        await appPage.waitForSelector('[role="tablist"]', { timeout: 8000 });
        return true;
      } catch {
        const toggle = appPage.getByRole('button', { name: /展开工作区|收起工作区/ });
        if (await toggle.count()) {
          const pressed = await toggle.first().getAttribute('aria-pressed');
          if (pressed === 'false') await toggle.first().click();
        }
        await appPage.waitForSelector('[role="tablist"]', { timeout: 15000 });
        return true;
      }
    };
    await ensurePanel();

    await appPage.getByRole('tab', { name: '浏览器' }).click();
    const address = appPage.getByPlaceholder('http://localhost:5173');
    await address.waitFor({ timeout: 15_000 });
    await address.fill(probeUrl);
    await address.press('Enter');
    await appPage.waitForFunction(
      () => document.querySelector('input[aria-label="预览地址"]')?.value.startsWith('http://127.0.0.1:'),
      { timeout: 20_000 }
    );

    console.log('  · 等 cdp.json 认出预览视图 target…');
    /* ── 描述符：主进程把预览视图的 target 认出来并落地 ── */
    const descriptor = await waitForDescriptorTarget(dataDir, probeUrl);
    ok(!!descriptor?.target, '冒烟：cdp.json 里认出了预览视图的 target', JSON.stringify(descriptor ?? null).slice(0, 300));
    if (!descriptor?.target) throw new Error('没拿到预览视图的 target');
    ok(descriptor.target.wsUrl.startsWith('ws://127.0.0.1:'), '冒烟：target ws 端点绑在回环上');
    ok(descriptor.enabled === true, '冒烟：描述符标记 enabled');
    // 应用自己的窗口不能被交出去
    const appWindowUrl = appPage.url();
    ok(descriptor.target.url !== appWindowUrl, '冒烟：交出去的不是应用自己的窗口', `${descriptor.target.url} vs ${appWindowUrl}`);

    /* ── 服务端路由：与文件是同一份真相 ── */
    const route = await fetchJson<Record<string, unknown>>(`${api}/api/browser/cdp`);
    ok(route.enabled === true, '冒烟：/api/browser/cdp 报 enabled', JSON.stringify(route));
    ok(route.port === active.port, '冒烟：路由报的端口与 Chromium 实际监听的一致', `${route.port} vs ${active.port}`);
    ok(route.hasTarget === true && route.targetUrl === probeUrl, '冒烟：路由报出预览视图的 URL', JSON.stringify(route));

    console.log('  · 连接 ②（扮演 Agent，只认识描述符）…');
    /* ── 连接 ②：扮演 Agent。只认识 descriptor，别的什么都不知道 ── */
    agent = await chromium.connectOverCDP(`http://127.0.0.1:${active.port}`, { timeout: 20_000 });
    const agentPages = agent.contexts().flatMap(c => c.pages());
    // Agent 不必靠 URL 猜：descriptor 已经给了 target id
    const targetPage: Page | undefined =
      agentPages.find(p => p.url() === probeUrl) ?? agentPages[agentPages.length - 1];
    ok(!!targetPage, '冒烟：第二条独立连接能看到同一个页面 target');
    if (!targetPage) throw new Error('Agent 连接看不到探针页');

    // 身份核对：Playwright 附着的就是 descriptor 里那个 target
    const cdpSession = await targetPage.context().newCDPSession(targetPage);
    const info = (await cdpSession.send('Target.getTargetInfo')) as {
      targetInfo: { targetId: string; url: string };
    };
    ok(
      info.targetInfo.targetId === descriptor.target.id,
      '冒烟：Agent 附着的 target 与 descriptor 交给用户的是同一个',
      `${info.targetInfo.targetId} vs ${descriptor.target.id}`
    );

    // Agent 动手：点页面里的按钮
    /* 真窗口在无显示/最小化环境里，预览 WebContentsView 可能是 0×0：
       附着上的 page 报 innerWidth/innerHeight=0，Playwright 的真实点击会
       被 actionability 判成「element is outside of the viewport」。
       这里只给附着目标设置渲染视口度量并置前（不改页面内容、不派发合成
       事件），保证下面的 page.click 仍是真实鼠标坐标点击。 */
    const zeroViewport = await targetPage.evaluate(() => window.innerWidth <= 0 || window.innerHeight <= 0);
    if (zeroViewport) {
      await cdpSession.send('Emulation.setDeviceMetricsOverride' as any, {
        width: 400, height: 300, deviceScaleFactor: 1, mobile: false,
      });
      await cdpSession.send('Page.bringToFront' as any);
    }
    const viewport = await targetPage.evaluate(() => [window.innerWidth, window.innerHeight]);
    ok(viewport[0] > 0 && viewport[1] > 0, '冒烟：探针页有可点击的视口', `${viewport[0]}×${viewport[1]}${zeroViewport ? '（原 0×0，已设度量）' : ''}`);

    const before = await targetPage.textContent('#n');
    await targetPage.click('#b');
    await targetPage.waitForFunction(
      prev => document.getElementById('n')?.textContent !== prev,
      before ?? '0',
      { timeout: 5000 }
    );
    const after = await targetPage.textContent('#n');
    ok(after === '1', '冒烟：Agent 的点击真的作用在用户眼前那个页面上', `before=${before} after=${after}`);

    // 面板里的地址栏要反映同一状态（人机同屏：用户看到的 URL 就是 Agent 驱动的那个）
    const shownUrl = await appPage.inputValue('input[aria-label="预览地址"]');
    ok(shownUrl === probeUrl, '冒烟：面板地址栏与 Agent 驱动的页面一致', `${shownUrl} vs ${probeUrl}`);

    console.log('  · 默认关闭用例（P0-01：不传 env、不写偏好）…');
    /* ── 默认：全新数据目录、无偏好、无环境变量 → 端口不开 ── */
    const def = launchApp();
    try {
      const defActive = await waitForActivePort(def.dataDir, 8000);
      ok(defActive === null, '默认：新装用户不写偏好时不写 DevToolsActivePort（端口默认关）');
      const defDesc = await waitForDescriptorFile(def.dataDir);
      ok(defDesc !== null, '默认：描述符仍然落地（UI 能如实显示「关」）');
      ok(defDesc?.enabled === false, '默认：描述符标记 enabled=false');
    } finally {
      try {
        def.child.kill();
      } catch {
        /* 已退 */
      }
    }

    console.log('  · 负面用例（OPC_CDP=0）…');
    /* ── 负面：OPC_CDP=0 时不开端口 ── */
    const off = launchApp({ OPC_CDP: '0' });
    try {
      const offActive = await waitForActivePort(off.dataDir, 8000);
      ok(offActive === null, '负面：OPC_CDP=0 时不写 DevToolsActivePort（端口没开）');
      // 描述符仍然要写（标记 enabled=false）：这样 UI 与服务端能如实说「关着」，
      // 而不是「查不到」。给它足够的启动时间 —— 应用要连库、注册 Agent 才建窗。
      const offDesc = await waitForDescriptorFile(off.dataDir);
      ok(offDesc !== null, '负面：OPC_CDP=0 时描述符仍然落地（UI 能如实显示「关」）');
      ok(offDesc?.enabled === false, '负面：OPC_CDP=0 时描述符标记 enabled=false');
    } finally {
      try {
        off.child.kill();
      } catch {
        /* 已退 */
      }
    }
  } catch (e) {
    ok(false, '冒烟：整体异常', e instanceof Error ? e.message.split('\n')[0] : String(e));
    console.error(e);
  } finally {
    clearTimeout(watchdog);
    for (const b of [harness, agent]) {
      try {
        await b?.close();
      } catch {
        /* 已断 */
      }
    }
    try {
      child.kill();
    } catch {
      /* 已退 */
    }
    probe.close();
    try {
      fs.rmSync(dataDir, { recursive: true, force: true });
    } catch {
      /* Windows 上进程可能还持着锁 */
    }
  }
}

async function main() {
  // `electron .` 跑的是 dist-electron/ 产物，不先构建的话测的是上一版代码
  const build = spawnSync('npm', ['run', '-s', 'build:electron'], {
    cwd: process.cwd(),
    stdio: 'ignore',
    shell: true,
  });
  if (build.status !== 0) {
    ok(false, '冒烟：build:electron 失败', `exit=${build.status}`);
  } else {
    console.log('[A] 源码契约');
    checkContracts();
    console.log('[B] 真实 Electron 冒烟（两条独立 CDP 连接）');
    await runSmoke();
  }

  const passed = checks.total - failures.length;
  console.log(`\nCDP 附着 / 人机同屏（P3）断言：${passed}/${checks.total} 通过`);
  if (failures.length) {
    console.log('\n✗ 失败项：');
    for (const f of failures) console.log('  · ' + f);
    process.exit(1);
  }
  console.log('✓ 端点发现 / 回环绑定 / target 唯一性 / 外部客户端真附着均符合预期');
}

main()
  .then(() => {
    /**
     * 断言全绿后显式退出。
     *
     * 这个脚本里还留着 CDP socket / Electron 子进程等句柄，`finally` 关闭后
     * 事件循环仍可能被占住 —— 不 exit 进程就会「断言全过、进程不动」。
     * 挂进 `verify:ui` 的 `&&` 主链后，表现是整条链吊死（2026-11-04 实测
     * 48/48 通过后卡住不动，后面段一个都不跑）。与 a129 / a119 的坑同类。
     */
    process.exit(0);
  })
  .catch(e => {
    console.error('验证脚本自身出错:', e);
    process.exit(1);
  });
