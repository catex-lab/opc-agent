/**
 * B4：ACP 原生会话能力面板闸门（分支 / 额外目录 / Agent 侧会话）。
 *
 * ## 守的是什么
 *
 * 这三件事的失败模式全都长一个样：**按钮在那儿，点下去什么也没发生**。
 * 服务端的协议正确性已经由 `verify:acp-session-admin` 钉住了（含反向探针），
 * 这条闸门只管「用户能不能真的点到、点到之后是不是真发生了」：
 *
 *   1. ⋯ 菜单里有入口，且只在 ACP Agent 上出现（非 ACP 不摆假入口）；
 *   2. 打开面板会真去协商，能力芯片按协商结果画（on/off 各有锚点）；
 *   3. 未声明能力时控件**真的 disabled**，不是「能点但没反应」；
 *   4. 没有 Agent 侧上下文时分支按钮 disabled 并给出原因；
 *   5. 真实鼠标点击分支 → 真的发了 POST /fork → 新会话被切到前台；
 *   6. 协商失败时显示原因，不画假控件。
 *
 * ## 为什么要点「真实鼠标坐标 + elementFromPoint」
 *
 * `force: true` 和事件派发都能让「被浮层盖住的按钮」看起来可点。
 * ⋯ 菜单是自绘浮层，面板是 portal 到 body 的 —— 这两层正是遮挡最容易
 * 发生的地方，所以主路径必须自证「中心点命中的就是它」。
 *
 * 运行：node scripts/verify-acp-session-panel.mjs（需先 npm run build）
 */
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { gotoReady } from './lib/goto-ready.mjs';
import { resolveChromePath } from './lib/chrome.mjs';

const ROOT = process.cwd();
const DIST = join(ROOT, 'dist');
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
};
const NOW = new Date().toISOString();
const CWD = 'C:\\proj\\main';

let total = 0;
const failures = [];
function ok(cond, label, detail = '') {
  total++;
  console.log(`  ${cond ? '✓' : '✗'} ${label}${detail ? ` — ${detail}` : ''}`);
  if (!cond) failures.push(label);
}
function eq(actual, expected, label) {
  ok(
    JSON.stringify(actual) === JSON.stringify(expected),
    label,
    `实际 ${JSON.stringify(actual)} / 期望 ${JSON.stringify(expected)}`
  );
}

const stripComments = s =>
  String(s ?? '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');

console.log('\n[A] 静态契约：入口接线');
{
  const header = stripComments(await readFile(join(ROOT, 'src/components/ChatHeader.tsx'), 'utf8'));
  // 批次 3.2 起 App 逻辑在 src/hooks/useAppState.ts —— 读应用根层全域视图。
  const app = stripComments(
    (await readFile(join(ROOT, 'src/App.tsx'), 'utf8')) +
      '\n' +
      (await readFile(join(ROOT, 'src/hooks/useAppState.ts'), 'utf8'))
  );
  const panel = stripComments(await readFile(join(ROOT, 'src/components/AcpSessionPanel.tsx'), 'utf8'));
  ok(/data-chat-acp/.test(header), 'A-1 ⋯ 菜单里有稳定锚点 data-chat-acp');
  /* 入口必须按通道挡：非 ACP Agent 上没有这套方法，摆出来就是假入口。 */
  ok(/agent\?\.kind === 'acp'/.test(header), 'A-2 入口按 agent.kind === "acp" 门控');
  /* 钉不变量而不是写法：分支/接回的实现留在 App（它要切会话），面板只接回调。
     所以「App 里有这两个 handler」+「面板自己不发这两个请求」两条一起判。 */
  ok(
    /onFork:\s*handleForkSession/.test(app) && /onAdopt:\s*handleAdoptSession/.test(app),
    'A-3 App 把分支/接回的 handler 注入面板（面板不自己实现）'
  );
  ok(
    !/\/api\/sessions\/(adopt|\$\{)/.test(panel),
    'A-3b 面板自己不直接调会话写接口（只走注入的回调）'
  );
  ok(/\/api\/sessions\/\$\{currentSessionId\}\/fork/.test(app), 'A-4 App 调的是 /api/sessions/:id/fork');
  ok(/\/api\/sessions\/adopt/.test(app), 'A-5 接回调 /api/sessions/adopt');
  ok(/data-acp-panel/.test(panel) && /data-acp-fork/.test(panel) && /data-acp-dirs/.test(panel),
    'A-6 面板三个分区各有锚点');

  /* B4 视觉收口：品牌实底芯片只给主题卡/主按钮。stripComments 已剥注释，
     所以注释里提到旧类名不会把这条断言污染成假红。 */
  ok(!/tc-chip-brand/.test(panel), 'A-7 面板不再借用品牌实底徽章');
  const css = stripComments(await readFile(join(ROOT, 'src/index.css'), 'utf8'));
  ok(/\.tc-acp-status[\s\S]{0,400}var\(--td-success-color\)/.test(css),
    'A-8 已声明标签走成功令牌淡底，不是黑块');
  ok(/\.tc-acp-meta-chip[\s\S]{0,300}var\(--tc-fill-hover\)/.test(css),
    'A-9 当前目录标记走中性填充，不是品牌色');
}

const ACP_AGENT = {
  id: 'kimicli',
  name: 'Kimi Code',
  vendor: 'Moonshot',
  kind: 'acp',
  icon: 'kimi',
  color: '#7C5CFF',
  description: 'x',
  capabilities: ['chat'],
  status: { availability: 'ready', version: '2.5.3' },
};
const SDK_AGENT = {
  id: 'workbuddy',
  name: 'WorkBuddy',
  vendor: '腾讯',
  kind: 'sdk',
  sdkProvider: 'tencent',
  icon: 'workbuddy',
  color: '#0EC8A9',
  description: 'x',
  capabilities: ['chat'],
  status: { availability: 'ready', version: '2' },
};
const MODELS = [{ modelId: 'm1', name: 'Hy4', providerName: 'Tencent', billing: { multiplier: 1 } }];

/** 一份「六项全声明」的协商结果（形状与 kimi 实测回包一致）。 */
const CAPS_FULL = {
  loadSession: true,
  list: true,
  resume: true,
  close: true,
  delete: true,
  fork: true,
  additionalDirectories: true,
  agentName: 'Kimi Code CLI',
  agentVersion: '2.5.3',
};
const CAPS_NONE = {
  loadSession: false,
  list: false,
  resume: false,
  close: false,
  delete: false,
  fork: false,
  additionalDirectories: false,
  agentName: 'Hermes',
  agentVersion: '1.0.0',
};

function sessionRow(over = {}) {
  return {
    id: 's1',
    title: '原始会话',
    agent_id: 'kimicli',
    model: 'm1',
    kind: 'direct',
    cwd: CWD,
    sdk_session_id: 'remote-1',
    extra_dirs: null,
    created_at: NOW,
    updated_at: NOW,
    ...over,
  };
}

const server = createServer(async (req, res) => {
  const p = decodeURIComponent((req.url || '/').split('?')[0]);
  let file = join(DIST, p === '/' ? 'index.html' : p);
  let body;
  try {
    body = await readFile(file);
  } catch {
    file = join(DIST, 'index.html');
    body = await readFile(file);
  }
  res.writeHead(200, { 'Content-Type': MIME[join(file).endsWith('.html') ? '.html' : (file.slice(file.lastIndexOf('.')) || '.js')] || 'application/octet-stream' });
  res.end(body);
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({ executablePath: resolveChromePath(), headless: true });

/**
 * 打开一条会话，按场景注入夹具。
 *
 * `scene` 决定 `/api/agents/:id/acp/*` 怎么回 —— 这是本闸门的核心夹具：
 * 同一份前端代码，在「全声明 / 全没声明 / 协商失败」三种服务端下必须
 * 画出三种不同的界面。
 */
async function open(scene, sessionOver = {}, agent = ACP_AGENT) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await ctx.addInitScript(() => {
    window.__OPC_PREFS__ = {};
  });
  const state = { capsCalls: 0, listCalls: 0, forkPosts: [], patchPosts: [], adoptPosts: [], lifecyclePosts: [], deleteCalls: [] };
  await ctx.route('**/api/**', async route => {
    const req = route.request();
    const url = req.url();
    const json = o => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(o) });

    if (url.includes('/api/runs/active')) return json({ runs: [] });
    if (url.includes('/api/agents/probe') || /\/api\/agents(\?|$)/.test(url)) return json({ agents: [agent] });
    if (url.includes('/api/models')) return json({ models: MODELS });
    if (url.includes('/api/verify/commands')) return json({ cwd: null, projectTypes: [], commands: [], notes: [] });
    if (url.includes('/api/verify/results')) return json({ verifications: [] });
    if (url.includes('/api/files/evidence'))
      return json({ cwd: null, items: [], summary: { total: 0, landed: 0, notLanded: 0, other: 0, alarm: null } });
    if (url.includes('/api/preferences')) return json({});

    if (/\/api\/agents\/[^/]+\/acp\/capabilities$/.test(url)) {
      state.capsCalls += 1;
      if (scene === 'probe-fail') {
        return route.fulfill({
          status: 409,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'Agent 未安装或无法启动', code: 'agent-unavailable' }),
        });
      }
      return json({ ok: true, capabilities: scene === 'no-caps' ? CAPS_NONE : CAPS_FULL });
    }
    if (/\/api\/agents\/[^/]+\/acp\/sessions$/.test(url)) {
      state.listCalls += 1;
      return json({
        ok: true,
        sessions: [
          { sessionId: 'remote-1', cwd: CWD, title: '同一个目录的会话', updatedAt: '2026-12-10T10:00:00Z' },
          { sessionId: 'remote-2', cwd: 'C:\\other\\dir', title: '', updatedAt: '2026-12-09T09:00:00Z' },
        ],
        nextCursor: null,
        dropped: 2,
      });
    }
    if (/\/api\/sessions\/[^/]+\/fork$/.test(url) && req.method() === 'POST') {
      state.forkPosts.push(req.postDataJSON?.() ?? {});
      return json({ session: sessionRow({ id: 'forked-1', title: '分支：原始会话' }), forkedFrom: 's1' });
    }
    if (/\/api\/sessions\/adopt$/.test(url) && req.method() === 'POST') {
      state.adoptPosts.push(req.postDataJSON?.() ?? {});
      return json({ session: sessionRow({ id: 'adopted-1', title: '接回的会话' }) });
    }
    // B5：生命周期三动作。close/resume 回协商结果，delete 回 ok；两步确认的
    // 第一步不发请求，这一点由前端断言保证（不是靠夹具）。
    if (/\/api\/agents\/[^/]+\/acp\/sessions\/[^/]+\/(close|resume)$/.test(url) && req.method() === 'POST') {
      const m = url.match(/\/sessions\/([^/]+)\/(close|resume)$/);
      state.lifecyclePosts.push({
        action: m?.[2],
        sessionId: decodeURIComponent(m?.[1] ?? ''),
        body: req.postDataJSON?.() ?? {},
      });
      return json({ ok: true, capabilities: CAPS_FULL });
    }
    if (/\/api\/agents\/[^/]+\/acp\/sessions\/[^/]+$/.test(url) && req.method() === 'DELETE') {
      const id = decodeURIComponent(url.split('/sessions/')[1].split('/')[0]);
      state.deleteCalls.push(id);
      if (scene === 'delete-fail') {
        return route.fulfill({
          status: 400,
          contentType: 'application/json',
          body: JSON.stringify({ error: '已经接回，先删 OPC 那条', code: 'adopted', sessionId: 's1' }),
        });
      }
      return json({ ok: true });
    }
    if (/\/api\/sessions\/[^/]+$/.test(url) && req.method() === 'PATCH') {
      const body = req.postDataJSON?.() ?? {};
      state.patchPosts.push(body);
      return json({ success: true });
    }
    if (/\/api\/sessions\/[^/]+$/.test(url)) {
      const id = url.split('/api/sessions/')[1].split('?')[0];
      return json({
        session: id === 's1' ? sessionRow(sessionOver) : sessionRow({ id, ...sessionOver }),
        project: null,
        messages: [
          { id: 'a1', session_id: id, role: 'assistant', content: '已完成', blocks: [], created_at: NOW },
        ],
        dangling: null,
      });
    }
    if (/\/api\/sessions/.test(url)) {
      return json({ sessions: [sessionRow(sessionOver), sessionRow({ id: 'forked-1', title: '分支：原始会话' }), sessionRow({ id: 'adopted-1', title: '接回的会话' })] });
    }
    return json({});
  });

  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(String(e.message)));
  await gotoReady(page, `${base}/chat/s1`);
  await page.waitForSelector('[data-msg-list]', { timeout: 15000 });
  return { ctx, page, errors, state };
}

/**
 * 「这个控件是不是禁用态」。
 *
 * ⚠️ 不能用 Playwright 的 `isDisabled()`：TDesign 的 Button 渲染成
 * `<div disabled class="t-is-disabled">`（不是原生 `<button>`），
 * `el.disabled` 是 undefined，`isDisabled()` 恒 false —— 那条断言会**永远绿**，
 * 包括控件明明可点的时候。所以按 DOM 上真实存在的三种标记判。
 */
async function disabledLike(locator) {
  if ((await locator.count()) === 0) return null;
  return locator.first().evaluate(el => {
    return (
      el.hasAttribute('disabled') ||
      el.classList.contains('t-is-disabled') ||
      el.getAttribute('aria-disabled') === 'true'
    );
  });
}

/**
 * 真实鼠标坐标点击 + elementFromPoint 自证命中。
 * 不用 force:true / 事件派发 —— 那会掩盖遮挡，正是假绿的高发区。
 */
async function clickReal(page, selector) {
  const loc = page.locator(selector).first();
  if ((await loc.count()) === 0) return false;
  const box = await loc.boundingBox();
  if (!box) return false;
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  const hit = await page.evaluate(
    ([x, y, sel]) => {
      const el = document.elementFromPoint(x, y);
      return Boolean(el && el.closest(sel));
    },
    [x, y, selector]
  );
  if (!hit) return false;
  await page.mouse.click(x, y);
  await page.waitForTimeout(250);
  return true;
}

/**
 * 读真实计算样式，并把设计令牌转成 computed 值再比对。
 * 不写死 rgb/px 期望——期望值必须与被测对象不同源（同一份令牌从根节点现取）。
 */
async function styleInfo(page, selector) {
  return page.locator(selector).first().evaluate(el => {
    const cs = getComputedStyle(el);
    const probe = document.createElement('span');
    document.body.appendChild(probe);
    probe.style.color = 'var(--td-success-color)';
    const success = getComputedStyle(probe).color;
    probe.style.color = 'var(--td-brand-color)';
    const brand = getComputedStyle(probe).color;
    probe.remove();
    const root = getComputedStyle(document.documentElement);
    const token = name => root.getPropertyValue(name).trim();
    return {
      color: cs.color,
      background: cs.backgroundColor,
      fontSize: cs.fontSize,
      width: cs.width,
      height: cs.height,
      success,
      brand,
      tokens: {
        titleLg: token('--text-title-lg'),
        title: token('--text-title'),
        body: token('--text-body'),
        secondary: token('--text-secondary'),
        caption: token('--text-caption'),
      },
    };
  });
}

/** 打开 ⋯ 菜单 → 点「原生会话能力」。返回面板是否真的出现了。 */async function openPanel(page) {
  const summary = page.locator('[data-chat-more] summary');
  if ((await summary.count()) === 0) return false;
  const box = await summary.first().boundingBox();
  if (!box) return false;
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await page.waitForTimeout(150);
  const item = page.locator('[data-chat-acp]');
  if ((await item.count()) === 0) return false;
  const ibox = await item.first().boundingBox();
  if (!ibox) return false;
  // 真实坐标点击 + 命中自证：菜单是自绘浮层，force 点击会掩盖遮挡
  const hit = await page.evaluate(
    ([x, y]) => {
      const el = document.elementFromPoint(x, y);
      return Boolean(el && el.closest('[data-chat-acp]'));
    },
    [ibox.x + ibox.width / 2, ibox.y + ibox.height / 2]
  );
  await page.mouse.click(ibox.x + ibox.width / 2, ibox.y + ibox.height / 2);
  await page.waitForTimeout(200);
  return hit;
}

console.log('\n[B] 全声明：三个分区都可用，真实点击能分支');
{
  const h = await open('full');
  const hit = await openPanel(h.page);
  ok(hit, 'B-1 ⋯ → 原生会话能力 的菜单项能被真实鼠标命中');
  eq(await h.page.locator('[data-acp-panel]').count(), 1, 'B-2 面板打开了');
  await h.page.waitForSelector('[data-acp-caps]', { timeout: 15000 });
  eq(h.state.capsCalls, 1, 'B-3 打开面板真的去协商了一次');
  eq(await h.page.locator('[data-acp-cap="fork:on"]').count(), 1, 'B-4 fork 芯片显示已声明');
  eq(await h.page.locator('[data-acp-cap="close:on"]').count(), 1, 'B-5 close 芯片显示已声明');

  /* B4 视觉收口：亮色主题里「已声明」不能再是黑块，字号只用既有八档。 */
  const dlgStyle = await styleInfo(h.page, '[data-acp-panel]');
  ok(parseFloat(dlgStyle.width) === 900 && parseFloat(dlgStyle.height) === 700,
    'B-D1 弹窗固定 900×700（与设置页同一档，不跟内容走）', `${dlgStyle.width}×${dlgStyle.height}`);
  const statusStyle = await styleInfo(h.page, '[data-acp-status]');
  ok(statusStyle.color === statusStyle.success, 'B-D2 已声明文字 = 成功令牌，不是石墨黑', statusStyle.color);
  ok(statusStyle.background !== statusStyle.brand && statusStyle.background !== 'rgba(0, 0, 0, 0)',
    'B-D3 已声明是淡语义底，不是品牌实底黑块', statusStyle.background);
  const h3Style = await styleInfo(h.page, '[data-acp-panel] h3');
  ok(h3Style.fontSize === h3Style.tokens.titleLg, 'B-D4 弹窗标题走 16px 档', h3Style.fontSize);
  const secStyle = await styleInfo(h.page, '[data-acp-panel] .text-title');
  ok(secStyle.fontSize === secStyle.tokens.title, 'B-D5 分区标题走 15px 档', secStyle.fontSize);
  const descStyle = await styleInfo(h.page, '[data-acp-panel] section p.text-secondary');
  ok(descStyle.fontSize === descStyle.tokens.secondary, 'B-D6 分区说明走 12px 档', descStyle.fontSize);
  const capStyle = await styleInfo(h.page, '[data-acp-cap="additionalDirectories:on"]');
  ok(capStyle.fontSize === capStyle.tokens.caption, 'B-D7 能力芯片走 11px 档', capStyle.fontSize);
  const capText = await h.page.locator('[data-acp-caps]').innerText();
  ok(capText.includes('分支') && capText.includes('会话列表') && !capText.includes('additionalDirectories'),
    'B-D8 能力芯片显示中文短名，不摆协议原话', capText.replace(/\s+/g, ' ').slice(0, 80));
  const rawTitle = await h.page.locator('[data-acp-cap="additionalDirectories:on"]').getAttribute('data-tip');
  ok(Boolean(rawTitle && rawTitle.includes('additionalDirectories')), 'B-D9 协议原话保留在 title 供排查', String(rawTitle));
  const cwdChip = h.page.locator('[data-acp-cwd-chip]');
  eq(await cwdChip.count(), 1, 'B-D10 当前目录行有独立中性标记');
  eq((await cwdChip.first().innerText()).trim(), '当前目录', 'B-D11 标记文案从「只看当前目录」改为状态词「当前目录」');
  /* 可选视觉留证：不改闸门判定，只在显式给路径时存一张真页面截图。 */
  if (process.env.ACP_PANEL_SHOT) {
    await h.page.screenshot({ path: process.env.ACP_PANEL_SHOT });
    console.log(`  · 面板截图：${process.env.ACP_PANEL_SHOT}`);
  }

  // 列表：协商出 list 之后自动拉一次
  await h.page.waitForSelector('[data-acp-list]', { timeout: 15000 });
  eq(h.state.listCalls, 1, 'B-6 自动拉了一次 Agent 侧会话');
  eq(await h.page.locator('[data-acp-session]').count(), 2, 'B-7 列表两条');
  const dropped = h.page.locator('[data-acp-list-dropped]');
  eq(await dropped.count(), 1, 'B-8 有坏条目时要显示「另有 N 条读不出来」');

  // 额外目录：加一个
  await h.page.locator('[data-acp-dir-input]').fill('C:\\proj\\lib');
  const addBtn = h.page.locator('[data-acp-dir-add]');
  const abox = await addBtn.boundingBox();
  ok(Boolean(abox), 'B-9 添加按钮有真实几何');
  if (abox) await h.page.mouse.click(abox.x + abox.width / 2, abox.y + abox.height / 2);
  await h.page.waitForTimeout(400);
  eq(h.state.patchPosts.length, 1, 'B-10 真的发了 PATCH 落库');
  eq(h.state.patchPosts[0]?.extraDirs, ['C:\\proj\\lib'], 'B-11 PATCH 带的是绝对路径数组');

  // 分支：真实点击
  const forkBtn = h.page.locator('[data-acp-fork]');
  eq(await disabledLike(forkBtn), false, 'B-12 有上下文时分支按钮不是禁用态');
  const fbox = await forkBtn.boundingBox();
  if (fbox) await h.page.mouse.click(fbox.x + fbox.width / 2, fbox.y + fbox.height / 2);
  await h.page.waitForTimeout(600);
  eq(h.state.forkPosts.length, 1, 'B-13 真的发了 POST /fork（一次）');
  const note = h.page.locator('[data-acp-fork-note]');
  eq(await note.count(), 1, 'B-14 成功后显示分支结果，不静默');
  // 新会话被切到前台：面板关掉、头部标题换成新会话
  const bodyText = await h.page.evaluate(() => document.body.innerText || '');
  ok(bodyText.includes('分支：原始会话'), 'B-15 新会话被切到前台（头部显示分支标题）', bodyText.slice(0, 80));
  ok(h.errors.length === 0, 'B-16 无页面运行时错误', h.errors.join(' | '));
  await h.ctx.close();
}

console.log('\n[C] 未声明：控件真的 disabled，不摆假控件');
{
  const h = await open('no-caps');
  await openPanel(h.page);
  await h.page.waitForSelector('[data-acp-caps]', { timeout: 15000 });
  eq(await h.page.locator('[data-acp-cap="fork:off"]').count(), 1, 'C-1 fork 芯片显示未声明');
  eq(await h.page.locator('[data-acp-cap="additionalDirectories:off"]').count(), 1, 'C-2 额外目录芯片显示未声明');
  eq(await disabledLike(h.page.locator('[data-acp-fork]')), true, 'C-3 未声明 fork ⇒ 分支按钮是禁用态');
  /* 只是「有禁用标记」还不够：真点一下确认没有请求发出去 ——
     标记和行为的组合才是「点了没反应」这件事的完整证据。 */
  const cbox = await h.page.locator('[data-acp-fork]').boundingBox();
  if (cbox) await h.page.mouse.click(cbox.x + cbox.width / 2, cbox.y + cbox.height / 2);
  await h.page.waitForTimeout(300);
  eq(h.state.forkPosts.length, 0, 'C-3b 真点了也不发分支请求');
  eq(await disabledLike(h.page.locator('[data-acp-dir-input]')), true, 'C-4 未声明额外目录 ⇒ 输入框禁用态');
  eq(h.state.listCalls, 0, 'C-5 未声明 list ⇒ 一次都不去拉列表（协议 MUST NOT）');
  const hints = await h.page.locator('[data-acp-unsupported]').count();
  ok(hints >= 2, 'C-6 两个分区都写了「未声明」的原因', String(hints));
  ok(h.errors.length === 0, 'C-7 无页面运行时错误', h.errors.join(' | '));
  await h.ctx.close();
}

console.log('\n[D] 没有 Agent 侧上下文：分支不可点并说明原因');
{
  const h = await open('full', { sdk_session_id: null });
  await openPanel(h.page);
  await h.page.waitForSelector('[data-acp-caps]', { timeout: 15000 });
  eq(await disabledLike(h.page.locator('[data-acp-fork]')), true, 'D-1 无上下文 ⇒ 分支按钮禁用态');
  const dbox = await h.page.locator('[data-acp-fork]').boundingBox();
  if (dbox) await h.page.mouse.click(dbox.x + dbox.width / 2, dbox.y + dbox.height / 2);
  await h.page.waitForTimeout(300);
  eq(h.state.forkPosts.length, 0, 'D-1b 真点了也不发分支请求（不发出去再让后端 400）');
  const text = await h.page.evaluate(() => document.body.innerText || '');
  ok(text.includes('先发一条消息再分支'), 'D-2 说清为什么不能点', text.slice(0, 80));
  ok(h.errors.length === 0, 'D-3 无页面运行时错误', h.errors.join(' | '));
  await h.ctx.close();
}

console.log('\n[E] 非 ACP Agent：菜单里没有这个入口');
{
  const h = await open('full', {}, SDK_AGENT);
  await openPanel(h.page);
  eq(await h.page.locator('[data-chat-acp]').count(), 0, 'E-1 sdk 通道的 Agent 不显示入口');
  eq(await h.page.locator('[data-acp-panel]').count(), 0, 'E-2 面板没有被打开');
  ok(h.errors.length === 0, 'E-3 无页面运行时错误', h.errors.join(' | '));
  await h.ctx.close();
}

console.log('\n[F] 协商失败：显示原因，不画假控件');
{
  const h = await open('probe-fail');
  await openPanel(h.page);
  await h.page.waitForSelector('[data-acp-probe-error]', { timeout: 15000 });
  const text = await h.page.evaluate(() => document.body.innerText || '');
  ok(text.includes('Agent 未安装或无法启动'), 'F-1 把后端的人话原因显示出来', text.slice(0, 120));
  eq(await h.page.locator('[data-acp-caps]').count(), 0, 'F-2 协商失败不画能力芯片');
  eq(await h.page.locator('[data-acp-fork]').count(), 0, 'F-3 协商失败不画分支按钮');
  ok(h.errors.length === 0, 'F-4 无页面运行时错误', h.errors.join(' | '));
  await h.ctx.close();
}

console.log('\n[G] 会话生命周期：门控、真实点击、两步确认与失败回滚（B5）');
{
  // G-1..G-25：全声明 → close → resume → delete 的真链路
  const h = await open('full');
  await openPanel(h.page);
  await h.page.waitForSelector('[data-acp-list]', { timeout: 15000 });

  const closeSel = '[data-acp-close="remote-1"]';
  eq(await disabledLike(h.page.locator(closeSel)), false, 'G-1 全声明时 close 可点');
  eq(await disabledLike(h.page.locator('[data-acp-delete="remote-1"]')), false, 'G-2 全声明时 delete 可点');
  ok(await clickReal(h.page, closeSel), 'G-3 close 按钮能被真实鼠标命中');
  eq(h.state.lifecyclePosts.length, 1, 'G-4 close 真发了一次请求');
  eq(h.state.lifecyclePosts[0]?.action, 'close', 'G-5 发的是 close');
  eq(h.state.lifecyclePosts[0]?.sessionId, 'remote-1', 'G-6 带的是那一行的 sessionId');
  eq(await h.page.locator('[data-acp-resume="remote-1"]').count(), 1, 'G-7 关闭后该行出现「恢复」');
  eq(await h.page.locator(closeSel).count(), 0, 'G-8 关闭后 close 消失（二选一）');

  ok(await clickReal(h.page, '[data-acp-resume="remote-1"]'), 'G-9 恢复按钮能被真实鼠标命中');
  eq(h.state.lifecyclePosts.length, 2, 'G-10 resume 真发了一次请求');
  eq(h.state.lifecyclePosts[1]?.action, 'resume', 'G-11 发的是 resume');
  eq(h.state.lifecyclePosts[1]?.body?.cwd, CWD, 'G-12 resume 带当前会话的 cwd');
  eq(await h.page.locator(closeSel).count(), 1, 'G-13 恢复后 close 按钮回来');

  // delete 是两步：第一步只出确认，绝不能发请求
  ok(await clickReal(h.page, '[data-acp-delete="remote-1"]'), 'G-14 删除按钮能被真实鼠标命中');
  eq(h.state.deleteCalls.length, 0, 'G-15 第一步不发 DELETE（不可逆动作不许一键完成）');
  eq(await h.page.locator('[data-acp-delete-confirm="remote-1"]').count(), 1, 'G-16 出现了确认按钮');
  ok(await clickReal(h.page, '[data-acp-delete-cancel]'), 'G-17 取消按钮能被真实鼠标命中');
  eq(h.state.deleteCalls.length, 0, 'G-18 取消后仍然没发 DELETE');
  eq(await h.page.locator('[data-acp-delete-confirm="remote-1"]').count(), 0, 'G-19 取消后确认按钮消失');

  ok(await clickReal(h.page, '[data-acp-delete="remote-1"]'), 'G-20 再次点删除');
  ok(await clickReal(h.page, '[data-acp-delete-confirm="remote-1"]'), 'G-21 确认按钮能被真实鼠标命中');
  eq(h.state.deleteCalls.length, 1, 'G-22 确认后才真发 DELETE');
  eq(h.state.deleteCalls[0], 'remote-1', 'G-23 DELETE 指向那一行');
  eq(await h.page.locator('[data-acp-session="remote-1"]').count(), 0, 'G-24 成功后该行移除（不幂等，不能留着再删一次）');
  ok(h.errors.length === 0, 'G-25 无页面运行时错误', h.errors.join(' | '));
  await h.ctx.close();
}

{
  // G-26..G-29：没声明 ⇒ 连会话行都不拉，自然没有生命周期按钮
  const h = await open('no-caps');
  await openPanel(h.page);
  await h.page.waitForSelector('[data-acp-panel]', { timeout: 15000 });
  eq(await h.page.locator('[data-acp-close]').count(), 0, 'G-26 未声明 list ⇒ 没有 close 按钮');
  eq(await h.page.locator('[data-acp-delete]').count(), 0, 'G-27 未声明 list ⇒ 没有 delete 按钮');
  eq(h.state.lifecyclePosts.length + h.state.deleteCalls.length, 0, 'G-28 未声明 ⇒ 一个生命周期请求都没发');
  ok(h.errors.length === 0, 'G-29 无页面运行时错误', h.errors.join(' | '));
  await h.ctx.close();
}

{
  // G-30..G-34：删除失败（409 adopted）⇒ 行还在 + 人话原因
  const h = await open('delete-fail');
  await openPanel(h.page);
  await h.page.waitForSelector('[data-acp-list]', { timeout: 15000 });
  ok(await clickReal(h.page, '[data-acp-delete="remote-1"]'), 'G-30 删除按钮可命中');
  ok(await clickReal(h.page, '[data-acp-delete-confirm="remote-1"]'), 'G-31 确认按钮可命中');
  await h.page.waitForSelector('[data-acp-row-error]', { timeout: 15000 });
  eq(await h.page.locator('[data-acp-session="remote-1"]').count(), 1, 'G-32 失败后那一行还在（不做乐观 UI）');
  const err = await h.page.locator('[data-acp-row-error]').innerText();
  ok(err.includes('已经接回'), 'G-33 显示后端的人话原因', err);
  ok(h.errors.length === 0, 'G-34 无页面运行时错误', h.errors.join(' | '));
  await h.ctx.close();
}

console.log('\n[H] 设计收口后的两个出口：重新协商 / 完成');
{
  const h = await open('full');
  await openPanel(h.page);
  await h.page.waitForSelector('[data-acp-caps]', { timeout: 15000 });
  const before = h.state.capsCalls;
  ok(await clickReal(h.page, '[data-acp-reprobe]'), 'H-1 重新协商按钮能被真实鼠标命中');
  await h.page.waitForTimeout(400);
  eq(h.state.capsCalls, before + 1, 'H-2 重新协商真的再握手一次（不是摆设按钮）');
  ok(await clickReal(h.page, '[data-acp-done]'), 'H-3 完成按钮能被真实鼠标命中');
  eq(await h.page.locator('[data-acp-panel]').count(), 0, 'H-4 完成按钮真的关掉面板');
  ok(h.errors.length === 0, 'H-5 无页面运行时错误', h.errors.join(' | '));
  await h.ctx.close();
}

await browser.close();
server.close();

console.log('');
if (failures.length) {
  console.log(`✗ ${failures.length} 项失败（共 ${total} 项）：\n`);
  failures.forEach((f, i) => console.log(`  ${i + 1}. ${f}`));
  process.exit(1);
}
console.log(`✓ ${total}/${total} 全部通过`);
