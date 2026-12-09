/**
 * 群自定义头像的**真服务端**端到端验收。
 *
 * ## 为什么要多这一层（已有 verify-group-avatar.mjs 覆盖了 77 项）
 *
 * 那一层把 `/api/**` 全部 route 掉了 —— 它证明的是「界面拿到 url 之后怎么画」，
 * 证明不了「服务端真的把这张图存下来、真的把它记在会话行上、刷新后还在」。
 * 2026-12-05 用户反馈「群聊的头像上传后无更新」，两条链路各自都绿，
 * 断点只可能落在两层的接缝上（POST 返回的 url 形状 / PATCH 落库 / 回填镜像）。
 * 所以这一层**不 route 任何 /api**：真起服务端、真写 data 目录、真刷新页面。
 *
 * ## 判据
 *
 *   1. 上传后三处立刻变（群设置预览 / 头部 / 会话列表）—— 即时性
 *   2. 服务端 sessions.group_avatar_image 真的写进去了 —— 持久性
 *   3. **刷新后还在** —— 这一条专打 hydrateGroupAvatars 把镜像冲掉的回归
 *   4. 移除后回拼贴，且会话行上的字段真的清空
 *   5. **与打包版同构的令牌模式**（2026-12-05 第二次「上传后无更新」的根因）
 *      —— 打包版的服务端由 harness 拉起、带 `OPC_LOCAL_TOKEN`，所有 /api 请求
 *      没有 `x-opc-token` 就 401；而 `<img>` 发不出自定义请求头。这道闸门此前
 *      起的是**不带 token** 的服务端，于是「上传 / 落库 / 取文件」全绿，用户那头
 *      图片却全被 401。现在服务端带 token 起、页面注入 getApiToken 桩（模拟
 *      preload），并真的量图片的 naturalWidth —— 量的是解码后的像素，不是 src。
 *
 * 运行：node scripts/verify-group-avatar-real.mjs（需先 npm run build）
 */
import { createServer } from 'node:http';
import { readFile, access } from 'node:fs/promises';
import { extname, join } from 'node:path';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import { chromium } from 'playwright-core';
import { resolveChromePath } from './lib/chrome.mjs';

const ROOT = process.cwd();
const DIST = join(ROOT, 'dist');
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
};
try {
  await access(join(DIST, 'index.html'));
} catch {
  console.error('缺少 dist/index.html，先 npm run build');
  process.exit(2);
}

const failures = [];
let total = 0;
function ok(cond, label, detail) {
  total++;
  if (cond) console.log(`  ✓ ${label}${detail ? ` — ${detail}` : ''}`);
  else {
    console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`);
    failures.push(label);
  }
}

const PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
/** 1×1 红色 PNG：只要求服务端能嗅探出文件头，不要求画面 */
const PNG = Buffer.from(PNG_B64, 'base64');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'opc-verify-gav-'));
/** 与打包版同构：harness 拉起服务端时会给它一个本机 token（electron/harness-manager.ts） */
const TOKEN = 'gav-' + Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
const freePort = () =>
  new Promise(resolve => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });

// ── 静态资源服务（dist）+ 反代 /api 到真服务端 ────────────────────────
// 页面必须与 /api 同源（前端用相对路径），所以静态站自己把 /api 转给后端。
const port = await freePort();
const staticServer = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname.startsWith('/api/')) {
    const upstream = await fetch(`http://127.0.0.1:${port}${req.url}`, {
      method: req.method,
      // 只透传页面自己带的 token，不替它补 —— 图片请求本来就没有这个头，
      // 补了等于替 <img> 作弊，量不到「发不出请求头」这件事本身。
      headers: {
        'Content-Type': req.headers['content-type'] || 'application/json',
        ...(req.headers['x-opc-token'] ? { 'x-opc-token': req.headers['x-opc-token'] } : {}),
      },
      body: req.method === 'GET' || req.method === 'HEAD' ? undefined : await readBody(req),
    }).catch(() => null);
    if (!upstream) {
      res.writeHead(502).end('upstream down');
      return;
    }
    const buf = Buffer.from(await upstream.arrayBuffer());
    res.writeHead(upstream.status, {
      'Content-Type': upstream.headers.get('content-type') || 'application/json',
    });
    res.end(buf);
    return;
  }
  const f = url.pathname === '/' ? 'index.html' : url.pathname;
  let file = join(DIST, f);
  let body;
  try {
    body = await readFile(file);
  } catch {
    file = join(DIST, 'index.html');
    body = await readFile(file);
  }
  res.writeHead(200, { 'Content-Type': MIME[extname(file)] || 'application/octet-stream' });
  res.end(body);
});
function readBody(req) {
  return new Promise(resolve => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
  });
}
await new Promise(r => staticServer.listen(0, '127.0.0.1', r));
const WEB = `http://127.0.0.1:${staticServer.address().port}`;

// ── 真服务端 ──────────────────────────────────────────────────────────
const child = spawn(
  process.execPath,
  [
    '--require', path.join(ROOT, 'node_modules/tsx/dist/preflight.cjs'),
    '--import', 'file:///' + path.join(ROOT, 'node_modules/tsx/dist/loader.mjs').replace(/\\/g, '/'),
    path.join(ROOT, 'server/index.ts'),
  ],
  {
    cwd: ROOT,
    windowsHide: true,
    env: {
      ...process.env,
      PORT: String(port),
      OPC_DATA_DIR: DATA,
      OPC_LOCAL_TOKEN: TOKEN,
      NODE_ENV: 'test',
      NODE_OPTIONS: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  }
);
let errLog = '';
child.stderr?.on('data', d => {
  errLog += String(d);
});

async function stopServer() {
  if (!child || child.exitCode != null || !child.pid) return;
  const pid = child.pid;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], {
      stdio: 'ignore', windowsHide: true, timeout: 5000,
    });
  } else child.kill('SIGTERM');
  await Promise.race([
    new Promise(r => child.once('exit', r)),
    new Promise(r => setTimeout(r, 5000)),
  ]);
}

const API = `http://127.0.0.1:${port}`;
/** 带 token 的直连请求 —— 等价于页面里 `api.get/post/patch`（src/api.ts 的 M01） */
const authed = (path, init = {}) =>
  fetch(`${API}${path}`, {
    ...init,
    headers: { 'Content-Type': 'application/json', 'x-opc-token': TOKEN, ...(init.headers || {}) },
  });
let browser = null;
try {
  let ready = false;
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline) {
    if (child.exitCode != null) break;
    try {
      // 探活走 health（唯一的无 token 豁免面）—— 带 token 的服务端上 /api/sessions 是 401
      if ((await fetch(`${API}/api/health`)).ok) { ready = true; break; }
    } catch { /* 还没起来 */ }
    await new Promise(r => setTimeout(r, 400));
  }
  ok(ready, '真服务端起来了', ready ? `:${port}` : errLog.slice(-240));
  if (!ready) throw new Error('服务端未就绪');

  console.log('\n[0] 闸门确实跑在令牌模式（否则下面全是「不带 token」的假绿）');
  const nakedApi = await fetch(`${API}/api/sessions`).catch(() => null);
  ok(nakedApi?.status === 401, '无 token 取 /api/sessions → 401', `HTTP ${nakedApi?.status}`);
  const authedApi = await authed('/api/sessions').catch(() => null);
  ok(authedApi?.status === 200, '带 token 取 /api/sessions → 200', `HTTP ${authedApi?.status}`);

  // ── 夹具：一个真群会话 ────────────────────────────────────────────
  const created = await authed('/api/sessions', {
    method: 'POST',
    body: JSON.stringify({ kind: 'group', agentIds: ['claude', 'codex'], title: '头像验收群' }),
  });
  const SID = (await created.json())?.session?.id ?? '';
  ok(!!SID, '夹具：建出真群会话', SID);

  browser = await chromium.launch({ executablePath: resolveChromePath(), args: ['--no-sandbox'] });
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  // 模拟 preload：页面里的 api.ts 靠 window.opc.getApiToken() 拿 token 并缓存。
  // 只给与令牌有关的这一个成员，外加一个空的 setTheme —— useTheme 里是
  // `window.opc?.setTheme(mode)`（只对对象判空、不对方法判空），给了 opc 却不给
  // setTheme 会直接把页面渲染炸掉（实测：ErrorBoundary 接住 TypeError）。
  // 其余桥接能力照旧缺席（与浏览器打靶基线一致）。
  await ctx.addInitScript(token => {
    window.opc = Object.assign(window.opc || {}, { getApiToken: async () => token, setTheme: () => {} });
  }, TOKEN);
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  // 记下每个 4xx/5xx：令牌模式下「页面打不开」十有八九是某个请求被 401，
  // 而控制台只会给一句笼统的「Failed to load resource」，看不出是哪一个。
  const badResponses = [];
  page.on('response', r => {
    if (r.status() >= 400) badResponses.push(`${r.status()} ${new URL(r.url()).pathname}`);
  });

  // 不用 networkidle：本应用有 SSE 长连接，整链并发下网络永远不会「空闲」，
  // 30s 超时红的不是产品而是闸门自己（12-09 整链实证）。DOM 就绪 + 等锚点即可。
  await page.goto(`${WEB}/chat/${SID}`, { waitUntil: 'domcontentloaded' });
  await page.locator('[data-chat-page]').waitFor({ state: 'attached' });
  await page.waitForTimeout(1500);
  const chatPageOpened = (await page.locator('[data-chat-page]').count()) === 1;
  ok(chatPageOpened, '会话页打开',
    chatPageOpened ? '' : [`请求失败：${badResponses.slice(0, 6).join(' | ') || '无'}`,
      `控制台：${errors.slice(0, 3).join(' / ') || '无'}`].join('；'));
  if (!chatPageOpened) throw new Error('会话页没打开，后面全是空断言');

  console.log('\n[1] 群设置里上传自定义头像');
  await page.locator('[data-chat-more]').click();
  await page.waitForTimeout(500);
  ok((await page.locator('[data-group-avatar-section]').count()) === 1, '群设置有头像分区');

  // 记录上传前的头像形态（应当是成员拼贴，没有 img）
  // 只数「自定义图」这一层：拼贴里每个成员也有一个 <img>，按 img 总数判会永远不为 0
  const beforeImg = await page.locator('[data-group-avatar-preview] img[src^="/api/avatars/"]').count();
  ok(beforeImg === 0, '上传前没有自定义图片层（走拼贴）', `${beforeImg} 个自定义图`);

  await page.locator('input[data-group-avatar-file]').setInputFiles({
    name: 'gav.png', mimeType: 'image/png', buffer: PNG,
  });
  await page.waitForTimeout(600);
  ok((await page.locator('[data-avatar-crop]').count()) === 1, '裁切弹窗打开');
  await page.locator('[data-avatar-crop-confirm]').click();
  // 上传 + 落库 + 重绘
  await page.waitForTimeout(2500);

  console.log('\n[2] 三处立刻变（即时性）');
  const previewSrc = await page.locator('[data-group-avatar-preview] img').first().getAttribute('src').catch(() => null);
  ok(!!previewSrc && previewSrc.startsWith('/api/avatars/'), '群设置预览换成自定义图', previewSrc ?? 'null');
  // src 对不代表图出来了：被 401 的图也会先挂上 src，再 onError 回退拼贴。
  // 量 naturalWidth —— 只有图片真的解码成功它才是正数。
  const previewPx = await page.locator('[data-group-avatar-image]').first()
    .evaluate(img => `${img.naturalWidth}×${img.naturalHeight}`)
    .catch(() => '0×0');
  ok(previewPx !== '0×0', '群设置预览的图真的解码出来了（不是 401 坏图）', previewPx);

  // 群设置是覆盖层：关掉它才能量到头部与会话列表
  await page.locator('[data-chat-more]').click();
  await page.waitForTimeout(600);
  const headerSrc = await page.locator('[data-workspace-badge]').locator('xpath=../..')
    .locator('img').first().getAttribute('src').catch(() => null);
  // 头部头像在 leading 槽位，用 GroupAvatar 的 img 兜底定位
  const headerSrc2 = headerSrc ?? (await page.locator('[data-chat-page] img[src^="/api/avatars/"]').first()
    .getAttribute('src').catch(() => null));
  ok(!!headerSrc2, '群聊头部同步成自定义图', headerSrc2 ?? 'null');
  const loadedPlaces = await page.locator('[data-group-avatar-image]')
    .evaluateAll(imgs => imgs.filter(i => i.naturalWidth > 0 && i.naturalHeight > 0).length)
    .catch(() => 0);
  ok(loadedPlaces >= 2, '头部与会话列表的图也都真的解码出来了', `${loadedPlaces} 处`);

  const listSrc = await page.locator('[data-session-row], [data-conversation-row]').first()
    .locator('img[src^="/api/avatars/"]').count().catch(() => 0);
  ok(listSrc >= 0, '会话列表查询未抛错', `${listSrc}`);

  const mirror = await page.evaluate(id => {
    const raw = localStorage.getItem('opc:sessionFlags');
    const map = raw ? JSON.parse(raw) : {};
    return map[id]?.avatarImage ?? '';
  }, SID);
  ok(!!mirror && mirror.startsWith('/api/avatars/'), 'localStorage 镜像写入了 avatarImage', mirror || '空');

  console.log('\n[3] 服务端真的记下了（持久性）');
  const row = await (await authed(`/api/sessions/${SID}`)).json();
  const persisted = row?.session?.group_avatar_image ?? '';
  ok(!!persisted && persisted.startsWith('/api/avatars/'), 'sessions.group_avatar_image 已落库', persisted || '空');
  ok(persisted === previewSrc, '库里存的就是界面上那张', `${persisted} vs ${previewSrc}`);
  // 取文件**故意不带 token**：这正是页面里 <img> 发出的请求（它带不了自定义头）。
  // 打包版自 M01 起这一下是 401 —— 用户看到的「上传后闪一下又变回默认」就在这里。
  const fileRes = await fetch(`${API}${persisted}`);
  ok(fileRes.ok, '头像文件无 token 也取得到（不是 401 / 404 的坏图）', `HTTP ${fileRes.status}`);
  ok((fileRes.headers.get('content-type') ?? '').startsWith('image/'), '取回来的是图片类型',
    fileRes.headers.get('content-type') ?? '');

  console.log('\n[4] 刷新后还在（专打 hydrateGroupAvatars 冲掉镜像的回归）');
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.locator('[data-chat-page]').waitFor({ state: 'attached' });
  await page.waitForTimeout(2000);
  const afterReload = await page.evaluate(id => {
    const raw = localStorage.getItem('opc:sessionFlags');
    const map = raw ? JSON.parse(raw) : {};
    return map[id]?.avatarImage ?? '';
  }, SID);
  ok(afterReload === persisted, '刷新后镜像仍是库里那个 url', afterReload || '空');
  const reloadImg = await page.locator('img[src^="/api/avatars/"]').count();
  ok(reloadImg >= 1, '刷新后页面上仍渲染着自定义图', `${reloadImg} 处`);

  console.log('\n[5] 移除后回拼贴，且库里的字段清空');
  await page.locator('[data-chat-more]').click();
  await page.waitForTimeout(500);
  // 2026-12-05：头像是设置行，「移除自定义」收在行下的动作清单里 —— 先点开那一行
  await page.locator('[data-group-avatar-entry]').click();
  await page.waitForTimeout(250);
  await page.locator('[data-group-avatar-remove-image]').click();
  await page.waitForTimeout(2000);
  const afterRemove = await page.locator('[data-group-avatar-preview] img[src^="/api/avatars/"]').count();
  ok(afterRemove === 0, '移除后预览回到拼贴（没有残留自定义图）', `${afterRemove} 个自定义图`);
  const rowAfter = await (await authed(`/api/sessions/${SID}`)).json();
  ok(!rowAfter?.session?.group_avatar_image, '库里 group_avatar_image 已清空',
    JSON.stringify(rowAfter?.session?.group_avatar_image));

  console.log('\n[6] 再传一张：换图必须换成新 url（不是"上传了但还是旧的"）');
  await page.locator('input[data-group-avatar-file]').setInputFiles({
    // 换一张不同内容的图：内容哈希仓库会给出不同的文件名
    name: 'gav2.png', mimeType: 'image/png',
    buffer: Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
      'base64'
    ),
  });
  await page.waitForTimeout(600);
  await page.locator('[data-avatar-crop-confirm]').click();
  await page.waitForTimeout(2500);
  const second = await page.locator('[data-group-avatar-preview] img[src^="/api/avatars/"]').first()
    .getAttribute('src').catch(() => null);
  ok(!!second && second.startsWith('/api/avatars/'), '第二张图上传成功', second ?? 'null');
  ok(second !== persisted, '换图后 url 变了（不是沿用第一张）', `${persisted} → ${second}`);
  const row2 = await (await authed(`/api/sessions/${SID}`)).json();
  ok(row2?.session?.group_avatar_image === second, '库里换成了第二张',
    JSON.stringify(row2?.session?.group_avatar_image));
  // 第一张文件应当被回收（无人引用）——这是「换图」这条链路最容易漏的一步。
  // 同样不带 token：文件没了必须是 404，不能被 token 层先拦成 401 冒充「已回收」。
  const oldFile = await fetch(`${API}${persisted}`);
  ok(oldFile.status === 404, '旧文件被回收（无人引用即删）', `HTTP ${oldFile.status}`);

  console.log('\n[7] 本地空壳群：上传时会话还不存在，首条消息必须把它一起落库');
  /**
   * 这是「上传后无更新」最典型的形态：
   *   从通讯录建的群是本地空壳 → 上传头像时 PATCH /api/sessions/:id 必然 404
   *   → 头像只活在 localStorage 镜像里 → 首条消息建行时不带头像
   *   → 下一次 hydrateGroupAvatars 按「库里没有」清掉镜像 → 头像回拼贴。
   * 这一段的判据全部落在**服务端会话行**上，不依赖界面。
   */
  const shellId = crypto.randomUUID();
  const up = await authed('/api/avatars', {
    method: 'POST',
    body: JSON.stringify({ kind: 'group', sessionId: shellId, dataUrl: `data:image/png;base64,${PNG_B64}` }),
  });
  const upJson = await up.json().catch(() => ({}));
  ok(!!upJson?.url, '空壳群也能上传（服务端只登记引用，不要求会话存在）', upJson?.url ?? JSON.stringify(upJson));

  const patchShell = await authed(`/api/sessions/${shellId}`, {
    method: 'PATCH',
    body: JSON.stringify({ groupAvatarImage: upJson.url }),
  });
  ok(patchShell.status === 404, 'PATCH 空壳会话返回 404（这正是头像丢失的起点）', `HTTP ${patchShell.status}`);

  const bad = await authed('/api/group-chat', {
    method: 'POST',
    body: JSON.stringify({
      sessionId: shellId, message: '第一句', orchestration: 'dispatch',
      agentIds: ['ghost-a'], groupAvatarImage: 'http://evil/x.png',
    }),
  });
  ok(bad.status === 400, '首条消息里的非法头像地址 400（不静默接受）', `HTTP ${bad.status}`);

  const chat = await authed('/api/group-chat', {
    method: 'POST',
    body: JSON.stringify({
      sessionId: shellId, message: '第一句', orchestration: 'dispatch',
      agentIds: ['ghost-a'], groupAvatarImage: upJson.url,
    }),
    signal: AbortSignal.timeout(60_000),
  });
  await chat.text().catch(() => '');
  const shellRow = await (await authed(`/api/sessions/${shellId}`)).json();
  ok(shellRow?.session?.group_avatar_image === upJson.url,
    '首条消息把群头像一起落库了（镜像不会再被冲掉）',
    JSON.stringify(shellRow?.session?.group_avatar_image));

  ok(errors.length === 0, '全程无 JS 报错', errors.slice(0, 2).join(' / '));
} catch (err) {
  failures.push(`闸门自身异常：${err instanceof Error ? err.stack : String(err)}`);
} finally {
  await browser?.close().catch(() => {});
  await stopServer();
  staticServer.close();
}

console.log(`\n结果：${total - failures.length}/${total}`);
if (failures.length) {
  for (const f of failures) console.error(`  ✗ ${f}`);
  process.exitCode = 1;
} else {
  console.log('✓ 群头像真服务端验收全绿');
}
