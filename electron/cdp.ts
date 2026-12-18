/**
 * P3：CDP 附着 —— 让「面板里的浏览器」变成 Agent 也能操作的同一个实例。
 *
 * ## 这条路在解决什么问题
 *
 * P1/P2 之后，用户在右侧面板里看到的是**自己**打开的页面：Agent 改完代码，
 * 刷新得人手点，截图也只能 Agent 自己另开一个浏览器去截 —— 人和机器看的
 * 根本不是同一份页面。
 *
 * 方案 A（`PLAN-WORKSPACE-PANEL.md` §3）：应用启动时带
 * `--remote-debugging-port`，把端点写进数据目录，Agent 侧用 Playwright
 * `connectOverCDP` 连**同一个**实例。于是「Agent 点哪、用户看哪」，截图与
 * 断言都作用在同一页面上。这是「人看」升级到「人机同屏」的分水岭。
 *
 * ## 端口怎么选：交给 Chromium，不自己猜
 *
 * 直觉做法是「在回环上占一个端口再放开，把端口号取回来」。那是**错的**：
 * 占端口是异步的，而 `appendSwitch` 必须在 app ready 之前同步完成 ——
 * 否则只能把端口选择挪到 ready 之后，那时开关已经失效。硬着头皮同步，
 * 就得到一段「用 Promise 冒充返回值」的代码，端口还可能是空的。
 *
 * 正确做法是 `--remote-debugging-port=0`：Chromium 自己选一个空闲端口，
 * 并把「端口 + ws 路径」写进 userData 下的 `DevToolsActivePort` 文件
 * （两行，第一行端口，第二行 `/devtools/browser/<uuid>`）。
 * 本机实测该文件确实生成（见 verify:a79-cdp）。我们只负责读它 ——
 * 不猜、不占、不撞。
 *
 * ## 三件必须做对的事
 *
 * 1. **只绑回环**。Chromium 现在默认就只绑 `127.0.0.1`，这里仍然显式
 *    `--remote-debugging-address=127.0.0.1`：安全默认值不该依赖
 *    「上游某天会不会改默认」。
 * 2. **端点要落地**。Agent 是外部 CLI 子进程，看不见我们的内存，所以把
 *    ws 端点写进数据目录的 `cdp.json`。
 *    （2026-12-18 P0-02 收口：`agentChildEnv` 现在会剔除 `OPC_CDP_ENDPOINT` /
 *    `OPC_CDP_TARGET`，不再靠继承 process.env 把调试端点漏给每个 Agent 子进程。）
 * 3. **区分描述符里的 target 与调试端口本身的覆盖面**。调试端口是浏览器级的，
 *    `/json/list` 会把应用主窗口也列出来。所以描述符只挑预览视图的 target，
 *    主窗口按 URL 排除。注意这**只管描述符**：端口本身仍然覆盖整个应用
 *    （含主窗口），只是绑定在回环地址上 —— 见下方「已知代价」。
 *
 * ## 已知代价（如实记，不美化）
 *
 * 端口开放意味着**本机任何进程都能驱动这个应用的所有页面**，包括应用自己的
 * 窗口 —— 那是 `--remote-debugging-port` 的语义，没法只开一半。因此 2026-11-26
 * 起（P0-01）改为**默认关闭**：用户在设置页显式开启才开放，且需重启生效。
 *
 * 判定单一出口是 `cdpShouldEnable()`，优先级：
 *   `OPC_CDP=0` 强制关 > `OPC_CDP=1` 强制开 > 偏好 `cdpEnabled`（缺键 = 关）。
 * 前两条给脚本/闸门用（冒烟必须能显式开、并行跑时必须能强制关），第三条是
 * 用户持久化选择。开关层和端点层必须都走它，避免出现「开关说开、端点说关」。
 */

import { app } from 'electron';
import { get } from 'node:http';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { loadPrefs } from '../server/preferences.js';

/** 描述符文件名。放在数据目录里，与 chat.db 同级 —— 卸载/迁移时一起走。 */
export const CDP_FILE_NAME = 'cdp.json';

/** Chromium 自己写「实际端口 + ws 路径」的文件，位于 userData 根下。 */
const DEVTOOLS_ACTIVE_PORT = 'DevToolsActivePort';

export interface CdpTargetInfo {
  id: string;
  /** 这个 target 自己的 ws 端点。Agent 直接连它，不必在 /json/list 里再认一次 */
  wsUrl: string;
  url: string;
  title: string;
  type: string;
}

export interface CdpDescriptor {
  /** false = 本次启动没开调试端口（默认关 / OPC_CDP=0 / 读取失败） */
  enabled: boolean;
  port: number | null;
  /** 浏览器级 ws 端点（`/json/version` 的 webSocketDebuggerUrl） */
  browserWs: string | null;
  /** 预览视图的 target。null = 视图还没建 / 还没导航 / 认不出来 */
  target: CdpTargetInfo | null;
  /** 应用自己的窗口 URL：列出来只是为了把它从 target 里排除 */
  appUrls: string[];
  pid: number;
  updatedAt: string;
}

let port: number | null = null;
let appUrls: string[] = [];
let last: CdpDescriptor = disabledDescriptor();

function disabledDescriptor(): CdpDescriptor {
  return {
    enabled: false,
    port: null,
    browserWs: null,
    target: null,
    appUrls: [...appUrls],
    pid: process.pid,
    updatedAt: new Date().toISOString(),
  };
}

/** 本次启动是否开了调试端口（开关层面的答案，不保证端点已解析出来）。 */
export function isCdpEnabled(): boolean {
  return port !== null;
}

/**
 * 本次启动是否开放 CDP 端口的**唯一判定**。开关层与端点层共用，避免分裂。
 *
 * 环境变量优先于偏好：脚本能无条件强制开/关；普通用户走持久化的设置页开关，
 * 缺键 = 关（安全默认）。用 `loadPrefs()` 而非读 localStorage：主进程与设置页
 * 写的是同一份 `preferences.json`（A154 的 closeBehavior 也是这个套路）。
 */
export function cdpShouldEnable(): boolean {
  if (process.env.OPC_CDP === '0') return false;
  if (process.env.OPC_CDP === '1') return true;
  return loadPrefs().cdpEnabled === true;
}

/**
 * 追加调试端口开关。**必须在 app ready 之前调用**（Chromium 初始化之后改不了）。
 *
 * 默认不开放（P0-01）。要走人机同屏：设置页打开「远程调试端口」后重启，
 * 或脚本显式 `OPC_CDP=1`。强制关 `OPC_CDP=0` 仍然优先。
 */
export function enableCdp(): void {
  if (!cdpShouldEnable()) {
    console.log('[CDP] 未开放远程调试端口（默认关；设置页开启后需重启，或 OPC_CDP=1）');
    last = disabledDescriptor();
    return;
  }
  app.commandLine.appendSwitch('remote-debugging-port', '0');
  // 显式绑回环。Chromium 现在默认就是回环，但不该把安全默认值寄托在
  // 「上游某天不会改默认」上。
  app.commandLine.appendSwitch('remote-debugging-address', '127.0.0.1');
  console.log('[CDP] 已申请远程调试端口（端口由 Chromium 分配，见 DevToolsActivePort）');
}

/**
 * 读回 Chromium 实际选中的端口。**ready 之后调用**。
 *
 * 文件由浏览器进程启动时写，可能比 ready 晚一点，所以给几次重试。
 * 返回 null = 没开（或没读到）—— 调用方照常用面板，只是 Agent 连不上。
 */
export async function initCdpEndpoint(): Promise<boolean> {
  if (!cdpShouldEnable()) {
    last = disabledDescriptor();
    return false;
  }
  const file = path.join(app.getPath('userData'), DEVTOOLS_ACTIVE_PORT);
  for (let i = 0; i < 20; i++) {
    const parsed = readActivePort(file);
    if (parsed) {
      port = parsed.port;
      console.log(`[CDP] 远程调试端点 127.0.0.1:${port}${parsed.wsPath}`);
      return true;
    }
    await new Promise(r => setTimeout(r, 250));
  }
  console.warn('[CDP] 没读到 DevToolsActivePort —— 本次人机同屏不可用（面板仍可正常预览）');
  last = disabledDescriptor();
  return false;
}

function readActivePort(file: string): { port: number; wsPath: string } | null {
  try {
    const text = readFileSync(file, 'utf8');
    const [portLine, wsLine] = text.split(/\r?\n/);
    const p = Number((portLine ?? '').trim());
    if (!Number.isInteger(p) || p <= 0) return null;
    const wsPath = (wsLine ?? '').trim() || '/devtools/browser/';
    return { port: p, wsPath: wsPath.startsWith('/') ? wsPath : `/${wsPath}` };
  } catch {
    return null;
  }
}

/** 记下应用自己的窗口 URL，供 target 解析时排除。 */
export function setCdpAppUrls(urls: string[]): void {
  appUrls = urls.filter(u => typeof u === 'string' && !!u);
  last.appUrls = [...appUrls];
}

/** 描述符落地路径（数据目录，与 chat.db 同级）。 */
export function cdpDescriptorPath(): string {
  const dir = process.env.OPC_DATA_DIR || app.getPath('userData');
  return path.join(dir, CDP_FILE_NAME);
}

/**
 * 读回描述符。
 *
 * 服务端路由用它：`server/**` 不能 import electron（浏览器开发态服务跑在
 * 纯 Node 里，import electron 会直接炸），所以那边只能读文件。
 */
export function readCdpDescriptor(): CdpDescriptor | null {
  try {
    return JSON.parse(readFileSync(cdpDescriptorPath(), 'utf8')) as CdpDescriptor;
  } catch {
    return null;
  }
}

function writeCdpDescriptor(d: CdpDescriptor): void {
  try {
    mkdirSync(path.dirname(cdpDescriptorPath()), { recursive: true });
    writeFileSync(cdpDescriptorPath(), JSON.stringify(d, null, 2));
  } catch (e) {
    // 写不进去不影响功能，只是 Agent 发现不到端点
    console.warn('[CDP] 描述符写入失败:', e instanceof Error ? e.message : e);
  }
}

function httpGetJson<T>(urlPath: string): Promise<T | null> {
  return new Promise(resolve => {
    if (!port) return resolve(null);
    const req = get(
      { host: '127.0.0.1', port, path: urlPath, timeout: 1500 },
      res => {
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
      }
    );
    req.on('error', () => resolve(null));
    req.on('timeout', () => {
      req.destroy();
      resolve(null);
    });
  });
}

/** 最近一次已知的描述符（含上次解析成功的 target）。 */
export function currentCdpDescriptor(): CdpDescriptor {
  return last;
}

/**
 * 这个 target 是不是**应用自己**的窗口（A86）。
 *
 * ## 为什么不能只做精确相等
 *
 * 原来这里写的是 `appUrls.some(u => t.url === u)`。`appUrls` 是应用启动时
 * 登记的那个 URL（`http://127.0.0.1:<port>`），而应用窗口的实际 URL 会变成
 * `http://127.0.0.1:<port>/chat/<id>` 或带 `?glass=1` —— **永远不等于**登记值。
 *
 * 实测后果：`data/cdp.json` 的 `target.url` 就是应用自己的窗口，
 * 等于把「点我们自己的界面」的权限交给了 Agent。而
 * `PLAN-WORKSPACE-PANEL.md` §3.1 的口径是「认错 target 比没有 target 危险得多」。
 *
 * ## 判定口径
 *
 * 同 origin + 路径前缀。`appUrls` 里登记的是根（`/`）时，同 origin 即视为应用
 * 自己的页面 —— 预览视图加载的是**别的端口**上的 dev server，不会撞上。
 * 代价是「在预览里打开应用自己」会被排除，那种情况本来就该用系统浏览器。
 */
function isAppTarget(url: string): boolean {
  for (const appUrl of appUrls) {
    if (!appUrl) continue;
    if (url === appUrl) return true;
    try {
      const a = new URL(appUrl);
      const b = new URL(url);
      if (a.origin !== b.origin) continue;
      const base = a.pathname.replace(/\/+$/, '');
      const target = b.pathname.replace(/\/+$/, '');
      // 登记的路径是根：同 origin 的应用页面一律算应用自己
      if (!base) return true;
      if (target === base || target.startsWith(`${base}/`)) return true;
    } catch {
      /* 解析不了就只认上面那条精确相等 */
    }
  }
  return false;
}

/**
 * 重新解析 target 并落地描述符。在视图创建与每次导航后调用。
 *
 * 失败时保留上一次的结果 —— 一次网络抖动不该让已经拿到 target 的 Agent
 * 突然发现端点没了。
 *
 * @param viewUrl 预览视图当前的 URL。空 / about:blank = 还没导航。
 */
export async function refreshCdpDescriptor(viewUrl: string): Promise<CdpDescriptor> {
  if (port === null) {
    last = disabledDescriptor();
    writeCdpDescriptor(last);
    return last;
  }

  const version = await httpGetJson<{ webSocketDebuggerUrl?: string }>('/json/version');
  const list = await httpGetJson<Array<Record<string, string>>>('/json/list');
  const pages = (Array.isArray(list) ? list : []).filter(t => t && t.type === 'page');

  // ① 先按 URL 精确匹配：视图导航过，这一步就能定下来
  let match =
    viewUrl && viewUrl !== 'about:blank'
      ? pages.find(t => t.url === viewUrl)
      : undefined;

  // ② 没匹配上（about:blank 或刚建出来）就把应用自己的窗口剔掉，
  //    剩下唯一一个 page 就是预览视图 —— DevTools 分离窗口此时没开，
  //    集合很小，这个推断是稳的。多于一个就宁可交出去 null：认错 target
  //    比没有 target 危险得多（那等于让 Agent 去点应用自己的界面）。
  if (!match) {
    const rest = pages.filter(t => !isAppTarget(t.url));
    if (rest.length === 1) match = rest[0];
  }

  const next: CdpDescriptor = {
    enabled: true,
    port,
    browserWs: version?.webSocketDebuggerUrl ?? null,
    target: match
      ? {
          id: match.id,
          wsUrl: match.webSocketDebuggerUrl,
          url: match.url,
          title: match.title ?? '',
          type: match.type,
        }
      : null,
    appUrls: [...appUrls],
    pid: process.pid,
    updatedAt: new Date().toISOString(),
  };
  last = next;
  writeCdpDescriptor(next);

  // 仍写入 process.env 供本进程内需要的一方读取；Agent 子进程经 agentChildEnv 收口时
  // 会被剔除（OPC_CDP_* 在 ALWAYS_STRIP_ENV 里），端点以数据目录 cdp.json 为准。
  process.env.OPC_CDP_ENDPOINT = `http://127.0.0.1:${port}`;
  if (next.target) process.env.OPC_CDP_TARGET = next.target.wsUrl;
  else delete process.env.OPC_CDP_TARGET;
  return next;
}
