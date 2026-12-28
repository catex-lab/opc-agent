/**
 * 布局顺序 / 断点 / 缩放 / 减少动态效果 / 键盘焦点 实测闸门（2026-12-20，审计第三节 P2 收口）。
 *
 * 用真实构建产物 + 夹具服务端，在浏览器里量：
 *   [1] 宽屏三栏顺序（导航 → 列表 → 内容，x 递增且 DOM 顺序一致）+ 中屏可折叠侧栏
 *       （真实鼠标坐标命中折叠钮、收起后列表整块卸载、主区左移补位、展开恢复）
 *   [2] 窄屏单栏（760/520/320）：列表不在 DOM、返回键在 DOM 中先于主内容、真实命中可返回
 *   [3] 200% 缩放等效（DPR=2 + 720/512/320 CSS px）：无横向溢出、关键区域在视口内
 *   [4] 减少动态效果：正常态动画类确实有 animationName；reduce 下全部 animation-name=none
 *       （含本次补齐的 8 处），页面仍可用；源码契约逐类钉住
 *   [5] 键盘焦点与弹层关闭：折叠钮 Enter 可触发；资料弹窗 Esc 关闭后焦点回到触发按钮
 *
 * 运行：node scripts/verify-layout-order.mjs（需先 npm run build）
 */
import { createServer } from 'node:http';
import { readFile, mkdir } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { join, extname } from 'node:path';
import { chromium } from 'playwright-core';
import { resolveChromePath } from './lib/chrome.mjs';

const ROOT = process.cwd();
const DIST = join(ROOT, 'dist');
const OUT = join(ROOT, '.render-check', 'layout-order');
const CHROME = resolveChromePath();
const PROBE = (() => {
  const arg = process.argv.find(a => a.startsWith('--probe='));
  return arg ? arg.slice('--probe='.length) : null;
})();
/** 探针：把 reduce 媒体块整段剔掉；兼顾源码多行块与打包后的压缩单行块 */
function stripReduceBlocks(css) {
  const re = /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{/g;
  let out = '';
  let last = 0;
  let m;
  while ((m = re.exec(css))) {
    let depth = 1;
    let i = re.lastIndex;
    while (i < css.length && depth > 0) {
      const c = css[i++];
      if (c === '{') depth += 1;
      else if (c === '}') depth -= 1;
    }
    out += css.slice(last, m.index);
    last = i;
  }
  return out + css.slice(last);
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
};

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

const LONG_TEXT =
  '## 长内容排版实测\n\n' +
  '这是一段用于检查窄屏换行的中文正文，包含一个很长的链接：' +
  'https://example.com/very/long/path/segment-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa?query=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\n\n' +
  '```js\n' +
  'const veryLongLine = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";\n' +
  'function demo() { return veryLongLine.length + 1; }\n' +
  '```\n\n' +
  '| 列一 | 列二 | 列三 | 列四 | 列五 | 列六 |\n' +
  '| --- | --- | --- | --- | --- | --- |\n' +
  '| 数据一二三四 | 数据二 | 数据三 | 数据四 | 数据五 | 数据六 |\n\n' +
  '结尾段落。'.repeat(12);

const AGENTS = [
  {
    id: 'a1', name: 'AgentA', vendor: 'v', kind: 'sdk', icon: 'workbuddy', color: '#0EC8A9',
    description: 'x', capabilities: ['chat'], status: { availability: 'ready', version: '1' },
  },
];
const MODELS = [{ modelId: 'm1', name: 'Auto', providerName: 'P', multiplier: '0.00x', tag: '免费' }];
const SESSIONS = [
  { id: 's-chat', title: '长内容会话', agent_id: 'a1', model: 'm1', kind: 'chat', project_id: null, cwd: '', created_at: new Date().toISOString() },
];

const server = createServer(async (req, res) => {
  const path = (req.url || '/').split('?')[0];
  if (path.startsWith('/api/')) {
    const json = o => {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(o));
    };
    if (path === '/api/runs/active') return json({ runs: [] });
    if (path === '/api/agents/custom') return json({ agents: [] });
    if (path === '/api/agent-credentials') return json({ credentials: [] });
    if (path === '/api/agents') return json({ agents: AGENTS });
    if (path.startsWith('/api/memory')) return json({ core: '', user: '', skills: [], budget: { used: 0, limit: 800 } });
    if (path.startsWith('/api/permission-rules')) return json({ rules: [] });
    if (path.startsWith('/api/models')) return json({ models: MODELS });
    if (path.startsWith('/api/user-profile')) return json({ nickname: '', avatar: '' });
    if (path.startsWith('/api/projects')) return json({ projects: [] });
    if (path.startsWith('/api/check-login')) return json({ isLoggedIn: false, envConfigured: false, cliConfigured: false, envVars: {} });
    const one = path.match(/^\/api\/sessions\/([^/]+)$/);
    if (one) {
      const sid = one[1];
      const msgs = [{
        id: 'm-chat', session_id: sid, role: 'assistant', content: LONG_TEXT,
        agent_id: 'a1', agentId: 'a1',
        blocks: [{ id: 'b-chat', type: 'text', text: LONG_TEXT, state: 'done' }],
        created_at: new Date().toISOString(),
      }];
      return json({ session: SESSIONS.find(s => s.id === sid) || SESSIONS[0], messages: msgs });
    }
    if (path.startsWith('/api/sessions')) return json({ sessions: SESSIONS });
    return json({});
  }

  let fp = decodeURIComponent(path);
  if (fp === '/') fp = '/index.html';
  let file = join(DIST, fp);
  let body;
  try { body = await readFile(file); }
  catch { file = join(DIST, 'index.html'); body = await readFile(file); }
  if (extname(file) === '.css' && PROBE === 'no-reduce-guard') {
    body = Buffer.from(stripReduceBlocks(body.toString('utf8')));
  }
  res.writeHead(200, { 'Content-Type': MIME[extname(file)] || 'application/octet-stream' });
  res.end(body);
});

await new Promise(r => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
await mkdir(OUT, { recursive: true });

const browser = await chromium.launch({ executablePath: CHROME, headless: true });

async function openPage(ctx, url, waitFor = '[data-composer-input]') {
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(String(e.message)));
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  await page.goto(base + url, { waitUntil: 'domcontentloaded' });
  await page.locator(waitFor).first().waitFor({ timeout: 25000 }).catch(() => {});
  await page.waitForTimeout(600);
  return { page, errors };
}

/** 当前页面关键区域几何 + DOM 顺序 */
const MEASURE = () => {
  const rect = el => {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { l: Math.round(r.left), r: Math.round(r.right), t: Math.round(r.top), b: Math.round(r.bottom), w: Math.round(r.width), h: Math.round(r.height) };
  };
  const nav = document.querySelector('nav');
  const listInput = document.querySelector('input[placeholder="搜索会话"]');
  const main = document.querySelector('main');
  const back = document.querySelector('button[data-tip="返回消息列表"]');
  const precedes = (a, b) => !!(a && b && (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING));
  return {
    vw: window.innerWidth,
    vh: window.innerHeight,
    docScrollW: document.documentElement.scrollWidth,
    docClientW: document.documentElement.clientWidth,
    bodyScrollW: document.body.scrollWidth,
    navR: rect(nav),
    listR: rect(listInput),
    mainR: rect(main),
    inputR: rect(document.querySelector('[data-composer-input]')),
    backR: rect(back),
    listInDom: !!listInput,
    backInDom: !!back,
    domOrder: {
      navBeforeList: precedes(nav, listInput),
      listBeforeMain: precedes(listInput, main),
      backBeforeComposer: precedes(back, document.querySelector('[data-composer-input]')),
    },
  };
};

/** 用真实鼠标坐标点一个元素，并先用 elementFromPoint 自证命中 */
async function realClick(page, selector) {
  const hit = await page.evaluate(sel => {
    const el = document.querySelector(sel);
    if (!el) return { ok: false, why: 'not found' };
    const r = el.getBoundingClientRect();
    const cx = r.left + r.width / 2;
    const cy = r.top + r.height / 2;
    const at = document.elementFromPoint(cx, cy);
    return {
      ok: !!at && (at === el || el.contains(at) || (at.closest && at.closest(sel) === el)),
      cx, cy, w: Math.round(r.width), h: Math.round(r.height),
    };
  }, selector);
  if (hit.ok) await page.mouse.click(hit.cx, hit.cy);
  return hit;
}

/* ══════════ [1] 宽屏三栏顺序 + 中屏折叠侧栏 ══════════ */
console.log('\n[1] 宽屏三栏顺序（导航 → 列表 → 内容）与中屏可折叠侧栏');
{
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 860 }, deviceScaleFactor: 1 });
  for (const w of [1440, 1024]) {
    const { page, errors } = await openPage(ctx, '/chat/s-chat');
    await page.setViewportSize({ width: w, height: 860 });
    await page.waitForTimeout(400);
    const m = await page.evaluate(MEASURE);
    ok(m.navR && m.listR && m.mainR, `${w}px 三栏齐全（导航/列表/内容）`, `nav=${!!m.navR} list=${!!m.listR} main=${!!m.mainR}`);
    ok(m.navR && m.listR && m.navR.r <= m.listR.l + 1 && m.listR.r <= m.mainR.l + 1,
      `${w}px 视觉顺序 导航 → 列表 → 内容（x 递增）`,
      `nav.r=${m.navR?.r} list.l=${m.listR?.l} list.r=${m.listR?.r} main.l=${m.mainR?.l}`);
    ok(m.domOrder.navBeforeList && m.domOrder.listBeforeMain,
      `${w}px DOM 顺序与视觉顺序一致`, JSON.stringify(m.domOrder));
    ok(m.docScrollW <= m.docClientW + 1, `${w}px 无横向溢出`, `${m.docScrollW}/${m.docClientW}`);

    // 折叠钮真实命中 + 收起后列表整块卸载、主区左移补位
    const beforeMainLeft = m.mainR.l;
    const toggle = await realClick(page, '[data-titlebar] [role="button"][aria-label="收起二级栏"]');
    ok(toggle.ok, `${w}px 折叠钮真实命中`, JSON.stringify(toggle));
    await page.waitForTimeout(350);
    const collapsed = await page.evaluate(MEASURE);
    ok(collapsed.listInDom === false, `${w}px 收起后列表整块不在 DOM`, `listInDom=${collapsed.listInDom}`);
    ok(collapsed.mainR && collapsed.mainR.l < beforeMainLeft, `${w}px 收起后主区左移补位`,
      `main.l ${beforeMainLeft} → ${collapsed.mainR?.l}`);
    ok(collapsed.navR && collapsed.mainR && collapsed.navR.r <= collapsed.mainR.l + 1,
      `${w}px 收起后导航与内容之间无空洞`, `nav.r=${collapsed.navR?.r} main.l=${collapsed.mainR?.l}`);

    // 键盘 Enter 展开（同时验证 role=button 的键盘契约）
    await page.locator('[data-titlebar] [role="button"][aria-label="展开二级栏"]').focus();
    await page.keyboard.press('Enter');
    await page.waitForTimeout(350);
    const expanded = await page.evaluate(MEASURE);
    ok(expanded.listInDom === true && expanded.mainR && expanded.mainR.l >= beforeMainLeft - 2,
      `${w}px 键盘 Enter 展开侧栏、主区回到原位`, `list=${expanded.listInDom} main.l=${expanded.mainR?.l}`);
    ok(errors.length === 0, `${w}px 三栏/折叠全程零控制台错误`, errors.slice(0, 3).join(' | '));
    await page.close();
  }
  await ctx.close();
}

/* ══════════ [2] 窄屏单栏顺序与返回 ══════════ */
console.log('\n[2] 窄屏单栏（760/520/320）：列表不在 DOM、返回键先于主内容、真实可点');
{
  const ctx = await browser.newContext({ viewport: { width: 760, height: 760 }, deviceScaleFactor: 1 });
  for (const w of [760, 520, 320]) {
    const { page, errors } = await openPage(ctx, '/chat/s-chat');
    await page.setViewportSize({ width: w, height: 760 });
    await page.waitForTimeout(350);
    let m = await page.evaluate(MEASURE);
    ok(m.listInDom === false && !!m.mainR, `${w}px 打开会话时列表不在 DOM（单栏）`, `list=${m.listInDom} main=${!!m.mainR}`);
    ok(m.backInDom === true && m.domOrder.backBeforeComposer, `${w}px 返回键存在且 DOM 中位于消息区/输入区之前`, JSON.stringify(m.domOrder));
    ok(m.backR && m.backR.l >= -1 && m.backR.r <= m.vw + 1, `${w}px 返回键在视口内`, JSON.stringify(m.backR));
    ok(m.docScrollW <= m.docClientW + 1, `${w}px 无横向溢出`, `${m.docScrollW}/${m.docClientW}`);

    const back = await realClick(page, 'button[data-tip="返回消息列表"]');
    ok(back.ok, `${w}px 返回键真实命中`, JSON.stringify(back));
    await page.waitForTimeout(450);
    m = await page.evaluate(MEASURE);
    ok(m.listInDom === true && !m.mainR, `${w}px 返回后列表出现、内容移出 DOM`, `list=${m.listInDom} main=${!!m.mainR}`);
    ok(m.docScrollW <= m.docClientW + 1, `${w}px 返回列表后无横向溢出`, `${m.docScrollW}/${m.docClientW}`);
    ok(errors.length === 0, `${w}px 窄屏全程零控制台错误`, errors.slice(0, 3).join(' | '));
    await page.close();
  }
  await ctx.close();
}

/* ══════════ [3] 200% 缩放等效（DPR=2 + 半宽 CSS 视口） ══════════ */
console.log('\n[3] 200% 缩放等效（DPR=2）：720 / 512 / 320 CSS px 无溢出、关键区域在视口内');
{
  for (const w of [720, 512, 320]) {
    const ctx = await browser.newContext({ viewport: { width: w, height: 480 }, deviceScaleFactor: 2 });
    const { page, errors } = await openPage(ctx, '/chat/s-chat');
    await page.waitForTimeout(400);
    const m = await page.evaluate(MEASURE);
    ok(m.docScrollW <= m.docClientW + 1 && m.bodyScrollW <= m.docClientW + 1,
      `200%·${w}px 无页面横向溢出`, `scrollW=${m.docScrollW}/${m.bodyScrollW} clientW=${m.docClientW}`);
    ok(m.mainR && m.mainR.l >= -1 && m.mainR.r <= m.vw + 1,
      `200%·${w}px 主内容区在视口内`, m.mainR ? `[${m.mainR.l},${m.mainR.r}] vw=${m.vw}` : 'main 不存在');
    ok(m.inputR && m.inputR.l >= -1 && m.inputR.r <= m.vw + 1 && m.inputR.b <= m.vh + 1,
      `200%·${w}px 输入框在视口内`, m.inputR ? `[${m.inputR.l},${m.inputR.r}] b=${m.inputR.b}` : '输入框不存在');
    ok(m.navR && m.navR.l >= -1 && m.navR.r <= m.vw + 1,
      `200%·${w}px 导航栏在视口内`, m.navR ? `[${m.navR.l},${m.navR.r}]` : 'nav 不存在');
    ok(errors.length === 0, `200%·${w}px 零控制台错误`, errors.slice(0, 3).join(' | '));
    if (w === 320) await page.screenshot({ path: join(OUT, 'zoom200-320.png') }).catch(() => {});
    await ctx.close();
  }
}

/* ══════════ [4] 减少动态效果：全部动画类统一守卫 ══════════ */
console.log('\n[4] prefers-reduced-motion：全部动画类关闭、页面可用');

/** 注入一组带动画类的元素，读计算后的 animationName */
const ANIM_PROBE = () => {
  const host = document.createElement('div');
  host.id = 'layout-order-probe';
  host.innerHTML = [
    '<div class="tc-pop-in"></div>',
    '<div class="animate-fade-in"></div>',
    '<div class="tc-copy-flash"></div>',
    '<div class="tc-session-drag-ghost"></div>',
    '<div class="tc-chat-secondary"></div>',
    '<div class="tc-split-empty-drop"></div>',
    '<div class="tc-answer-linktip"></div>',
    '<div class="tc-msg-enter"></div>',
    '<span class="tc-type-char">x</span>',
    '<div class="tc-live-dot"><span class="tc-live-core"></span><span class="tc-live-ring"></span></div>',
    '<div class="tc-step is-running"><span class="tc-step-dot"></span></div>',
    '<div class="tc-chat-stage" data-stage-narrow="1"><div class="tc-chat-secondary"></div></div>',
  ].join('');
  document.body.appendChild(host);
  const q = sel => {
    const el = host.querySelector(sel);
    return el ? getComputedStyle(el).animationName : 'MISSING';
  };
  const out = {
    popIn: q('.tc-pop-in'),
    fadeIn: q('.animate-fade-in'),
    copyFlash: q('.tc-copy-flash'),
    dragGhost: q('.tc-session-drag-ghost'),
    splitPane: q('.tc-chat-secondary'),
    splitDrop: q('.tc-split-empty-drop'),
    linktip: q('.tc-answer-linktip'),
    msgEnter: q('.tc-msg-enter'),
    typeChar: q('.tc-type-char'),
    liveRing: q('.tc-live-ring'),
    stepDot: q('.tc-step.is-running .tc-step-dot'),
    splitNarrow: q('.tc-chat-stage[data-stage-narrow="1"] .tc-chat-secondary'),
  };
  host.remove();
  return out;
};

const ANIM_KEYS = [
  'popIn', 'fadeIn', 'copyFlash', 'dragGhost', 'splitPane', 'splitDrop', 'linktip',
  'msgEnter', 'typeChar', 'liveRing', 'stepDot', 'splitNarrow',
];
{
  // 正常态：证明这些类真的带动画（否则 reduce 下的 none 可能只是因为本来就没有）
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 });
  const { page, errors } = await openPage(ctx, '/chat/s-chat');
  const normal = await page.evaluate(ANIM_PROBE);
  for (const k of ANIM_KEYS) {
    ok(normal[k] !== 'none' && normal[k] !== 'MISSING', `正常态 ${k} 有动画`, `animationName=${normal[k]}`);
  }
  ok(errors.length === 0, '正常态动画探针零控制台错误', errors.slice(0, 3).join(' | '));
  await page.close();

  // 减少动态效果：全部应为 none，且页面仍可用
  const page2 = await ctx.newPage();
  const errors2 = [];
  page2.on('pageerror', e => errors2.push(String(e.message)));
  page2.on('console', m => { if (m.type() === 'error') errors2.push(m.text()); });
  await page2.emulateMedia({ reducedMotion: 'reduce' });
  await page2.goto(base + '/chat/s-chat', { waitUntil: 'domcontentloaded' });
  await page2.locator('[data-composer-input]').first().waitFor({ timeout: 25000 });
  await page2.waitForTimeout(600);
  const matches = await page2.evaluate(() => window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  ok(matches, '浏览器减少动态效果偏好已生效');
  const reduced = await page2.evaluate(ANIM_PROBE);
  for (const k of ANIM_KEYS) {
    ok(reduced[k] === 'none', `减少动态效果下 ${k} animation-name=none`, `animationName=${reduced[k]}`);
  }
  const usable = await page2.evaluate(() => !!document.querySelector('[data-composer-input]') && (document.body.innerText || '').length > 10);
  ok(usable, '减少动态效果下页面仍正常可用');
  ok(errors2.length === 0, '减少动态效果下零控制台错误', errors2.slice(0, 3).join(' | '));
  await page2.close();
  await ctx.close();
}

/* ══════════ [5] 键盘焦点与弹层关闭 ══════════ */
console.log('\n[5] 键盘焦点与弹层关闭：Esc 关闭资料弹窗、焦点回到触发按钮');
{
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 820 }, deviceScaleFactor: 1 });
  const { page, errors } = await openPage(ctx, '/chat/s-chat');
  // 消息流里的 Agent 头像打开资料弹窗（入口在弹窗外、关闭后仍在，焦点有处可还）
  const avatar = await realClick(page, '[data-agent-avatar="a1"]');
  ok(avatar.ok, '消息流 Agent 头像真实命中', JSON.stringify(avatar));
  await page.locator('[data-agent-detail-overlay]').first().waitFor({ timeout: 8000 });
  const opened = await page.evaluate(() => {
    const ov = document.querySelector('[data-agent-detail-overlay]');
    const dlg = ov?.querySelector('[role="dialog"][aria-modal="true"]');
    const active = document.activeElement;
    return {
      dialog: !!dlg,
      focusInside: !!(ov && active && ov.contains(active)),
      activeTag: active?.tagName || '',
    };
  });
  ok(opened.dialog, '资料弹窗打开且带 role=dialog aria-modal=true', JSON.stringify(opened));
  ok(opened.focusInside, '打开后焦点在弹窗内（不会留在背景）', `active=${opened.activeTag}`);
  await page.keyboard.press('Escape');
  await page.waitForTimeout(350);
  const closed = await page.evaluate(() => {
    const active = document.activeElement;
    return {
      overlayGone: !document.querySelector('[data-agent-detail-overlay]'),
      restoredToTrigger: active?.matches?.('[data-agent-avatar="a1"]') === true,
      activeTag: active?.tagName || '',
    };
  });
  ok(closed.overlayGone, 'Esc 关闭弹窗', JSON.stringify(closed));
  ok(closed.restoredToTrigger, '关闭后焦点回到触发按钮（Agent 头像）', `active=${closed.activeTag}`);
  ok(errors.length === 0, '弹窗交互零控制台错误', errors.slice(0, 3).join(' | '));
  await page.close();
  await ctx.close();
}

/* ══════════ [6] 源码契约 ══════════ */
console.log('\n[6] 源码契约：减少动态效果守卫与焦点归还');
{
  let css = readFileSync(join(ROOT, 'src/index.css'), 'utf8');
  if (PROBE === 'no-reduce-guard') css = stripReduceBlocks(css);
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const blocks = [...stripped.matchAll(/@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{([\s\S]*?)\n\}/g)].map(m => m[1]);
  const guardText = blocks.join('\n');
  for (const sel of [
    '.tc-pop-in', '.animate-fade-in', '.tc-copy-flash', '.tc-step.is-running .tc-step-dot',
    '.tc-chat-secondary', '.tc-split-empty-drop', '.tc-session-drag-ghost', '.tc-answer-linktip',
  ]) {
    ok(guardText.includes(sel), `index.css reduce 块覆盖 ${sel}`);
  }
  ok(/\.tc-chat-stage\[data-stage-narrow='1'\]\s+\.tc-chat-secondary\s*\{[^}]*animation-name:\s*none/.test(guardText),
    "index.css reduce 块覆盖窄容器分支 .tc-chat-stage[data-stage-narrow='1'] .tc-chat-secondary");

  let modal = readFileSync(join(ROOT, 'src/components/AgentDetailModal.tsx'), 'utf8');
  let agentsDlg = readFileSync(join(ROOT, 'src/components/GetAgentsDialog.tsx'), 'utf8');
  if (PROBE === 'no-focus-restore') {
    modal = modal.replace('if (back && back.isConnected) back.focus();', 'void back;');
    agentsDlg = agentsDlg.replace('if (back && back.isConnected) back.focus();', 'void back;');
  }
  for (const [name, src] of [['AgentDetailModal', modal], ['GetAgentsDialog', agentsDlg]]) {
    ok(/restoreFocusRef/.test(src) && /if \(back && back\.isConnected\) back\.focus\(\)/.test(src),
      `${name} 关闭后归还焦点（restoreFocusRef + isConnected 守卫）`);
  }
}

await browser.close();
server.closeAllConnections?.();
server.close();

console.log(`\n${total - failures.length}/${total} 通过`);
if (PROBE) {
  if (!failures.length) {
    console.error(`探针无效：${PROBE} 变异后仍然全绿`);
    process.exit(1);
  }
  console.log(`探针有效：${PROBE} 变异后 ${failures.length} 条变红（按预期）`);
  process.exit(0);
}
if (failures.length) {
  console.error(`\n失败：\n - ${failures.join('\n - ')}`);
  process.exit(1);
}
console.log('GATE:pass');
process.exit(0);
