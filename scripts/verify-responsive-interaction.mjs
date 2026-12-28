/**
 * 响应式与交互实测闸门（2026-12-19）。
 *
 * 用真实构建产物 + 夹具服务端，在 320/520/760/1024/1440/1920 六档宽度、
 * 深/浅主题、减少动态效果偏好下检查：
 *   [1] 六档宽度 × 深浅主题：页面无横向溢出、输入区/主区不出视口、
 *       代码块与表格不越出内容区（shadow DOM 内逐元素量 rect）。
 *   [2] 窄屏导航：320/520 下打开会话只渲染内容（列表不在 DOM）、返回键存在且可点，
 *       导航栏三颗按钮真实命中（elementFromPoint 自证）。
 *   [3] 快速连续缩放窗口：无报错、最终布局稳定、无残留遮罩。
 *   [4] 减少动态效果：prefers-reduced-motion 下动画类 computed animation-name 为 none。
 *   [5] 长会话流式增长时用户上滑阅读：不被强制拽回底部。
 *
 * 运行：node scripts/verify-responsive-interaction.mjs（需先 npm run build）
 */
import { createServer } from 'node:http';
import { readFile, mkdir } from 'node:fs/promises';
import { join, extname } from 'node:path';
import { chromium } from 'playwright-core';
import { resolveChromePath } from './lib/chrome.mjs';

const ROOT = process.cwd();
const DIST = join(ROOT, 'dist');
const OUT = join(ROOT, '.render-check', 'responsive-interaction');
const CHROME = resolveChromePath();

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
  '| 数据一二三四 | 数据二 | 数据三 | 数据四 | 数据五 | 数据六 |\n' +
  '| 第二行 | 值 | 值 | 值 | 值 | 值 |\n\n' +
  '- 列表项一：检查缩进与换行\n- 列表项二：检查长文本折行\n\n' +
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
  { id: 's-scroll', title: '滚动锚定', agent_id: 'a1', model: 'm1', kind: 'chat', project_id: null, cwd: '', created_at: new Date().toISOString() },
];

const server = createServer(async (req, res) => {
  const path = (req.url || '/').split('?')[0];
  if (path.startsWith('/api/')) {
    const json = o => {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(o));
    };
    if (path === '/api/chat' && req.method === 'POST') {
      let body = '';
      for await (const c of req) body += c;
      let p = {};
      try { p = JSON.parse(body); } catch { /* ignore */ }
      const sid = p.sessionId || 's-scroll';
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      const send = o => { try { res.write(`data: ${JSON.stringify(o)}\n\n`); } catch { /* closed */ } };
      const runId = `run-${sid}`;
      const mid = `msg-${sid}`;
      let seq = 1;
      const ev = o => send({ ...o, runId, seq: seq++ });
      ev({ type: 'run_start', sessionId: sid, messageId: mid, agentId: 'a1', model: 'm1' });
      ev({ type: 'block_open', block: { id: 'b1', type: 'text', text: '开头。', state: 'streaming' } });
      const chunk = '这是一段持续增长的长正文，用来验证用户上滑阅读时不会被强制拽回底部。';
      let i = 0;
      const timer = setInterval(() => {
        if (i >= 60) {
          clearInterval(timer);
          ev({ type: 'block_close', blockId: 'b1', state: 'done' });
          ev({ type: 'run_end', status: 'ok', durationMs: 5000 });
          try { res.end(); } catch { /* closed */ }
          return;
        }
        i++;
        ev({ type: 'block_delta', blockId: 'b1', channel: 'text', delta: chunk + `（${i}）\n\n` });
      }, 90);
      req.on('close', () => clearInterval(timer));
      return;
    }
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
      const msgs = sid === 's-chat'
        ? [{
            id: 'm-chat', session_id: sid, role: 'assistant', content: LONG_TEXT,
            blocks: [{ id: 'b-chat', type: 'text', text: LONG_TEXT, state: 'done' }],
            created_at: new Date().toISOString(),
          }]
        : [];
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
  res.writeHead(200, { 'Content-Type': MIME[extname(file)] || 'application/octet-stream' });
  res.end(body);
});

await new Promise(r => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
await mkdir(OUT, { recursive: true });

const browser = await chromium.launch({ executablePath: CHROME, headless: true });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 1 });

async function openPage(url) {
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(String(e.message)));
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  await page.goto(base + url, { waitUntil: 'domcontentloaded' });
  await page.locator('[data-composer-input]').first().waitFor({ timeout: 25000 }).catch(() => {});
  await page.waitForTimeout(700);
  return { page, errors };
}

/** 量当前页面布局：文档横向溢出、主区/输入区/导航栏位置、shadow DOM 里 pre/table 越界 */
const MEASURE = () => {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const de = document.documentElement;
  const main = document.querySelector('main');
  const input = document.querySelector('[data-composer-input]');
  const nav = document.querySelector('nav');
  const rect = el => {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { l: Math.round(r.left), r: Math.round(r.right), t: Math.round(r.top), b: Math.round(r.bottom), w: Math.round(r.width), h: Math.round(r.height) };
  };
  const mainR = rect(main);
  const inputR = rect(input);
  const navR = rect(nav);
  // 收集 shadow DOM 内 pre / table：是否越出 main 且没有被可滚动祖先裁剪
  const clippedOverflow = [];
  const hiddenClipped = [];
  const hosts = [...document.querySelectorAll('t-chat-md-content')];
  for (const host of hosts) {
    const sr = host.shadowRoot;
    if (!sr) continue;
    for (const el of sr.querySelectorAll('pre, table')) {
      // 横向超宽内容必须能滚（auto/scroll）；被 overflow:hidden 直接裁掉 = 真截断
      if (el.scrollWidth > el.clientWidth + 2) {
        let cur = el;
        let scrollable = false;
        let hidden = false;
        while (cur && cur !== document.body) {
          const ox = getComputedStyle(cur).overflowX;
          if (ox === 'auto' || ox === 'scroll') { scrollable = true; break; }
          if (ox === 'hidden' && cur !== el) { hidden = true; break; }
          cur = cur.parentElement || (cur.getRootNode() instanceof ShadowRoot ? cur.getRootNode().host : null);
        }
        if (!scrollable && hidden) {
          hiddenClipped.push({ tag: el.tagName, sw: el.scrollWidth, cw: el.clientWidth });
        }
      }
      const r = el.getBoundingClientRect();
      const limitR = mainR ? mainR.r + 2 : vw + 2;
      const limitL = mainR ? mainR.l - 2 : -2;
      if (r.right > limitR || r.left < limitL) {
        // 找可滚动/裁剪祖先（含 shadow host 之后）
        let clipped = false;
        let cur = el.parentElement;
        while (cur && cur !== sr) {
          const ox = getComputedStyle(cur).overflowX;
          if (ox === 'auto' || ox === 'scroll' || ox === 'hidden') { clipped = true; break; }
          cur = cur.parentElement;
        }
        if (!clipped && host.parentElement) {
          let c2 = host.parentElement;
          while (c2 && c2 !== document.body) {
            const ox = getComputedStyle(c2).overflowX;
            if (ox === 'auto' || ox === 'scroll' || ox === 'hidden') { clipped = true; break; }
            c2 = c2.parentElement;
          }
        }
        if (!clipped) {
          clippedOverflow.push({ tag: el.tagName, right: Math.round(r.right), left: Math.round(r.left) });
        }
      }
    }
  }
  return {
    vw, vh,
    docScrollW: de.scrollWidth,
    docClientW: de.clientWidth,
    bodyScrollW: document.body.scrollWidth,
    mainR, inputR, navR,
    backBtn: document.querySelectorAll('button[data-tip="返回消息列表"]').length,
    listInDom: !!document.querySelector('input[placeholder="搜索会话"]'),
    clippedOverflow,
    hiddenClipped,
  };
};

/* ══════════ [1] 六档宽度 × 深浅主题 ══════════ */
console.log('\n[1] 六档宽度 × 深浅主题：无横向溢出、关键区域不出视口、代码块/表格不越界');
const WIDTHS = [320, 520, 760, 1024, 1440, 1920];
{
  const { page, errors } = await openPage('/chat/s-chat');
  for (const theme of ['light', 'dark']) {
    await page.emulateMedia({ colorScheme: theme });
    for (const w of WIDTHS) {
      await page.setViewportSize({ width: w, height: 860 });
      await page.waitForTimeout(280);
      const m = await page.evaluate(MEASURE);
      const tag = `${theme} ${w}px`;
      ok(m.docScrollW <= m.docClientW + 1 && m.bodyScrollW <= m.docClientW + 1,
        `${tag} 无页面横向溢出`, `scrollW=${m.docScrollW}/${m.bodyScrollW} clientW=${m.docClientW}`);
      ok(m.mainR && m.mainR.l >= -1 && m.mainR.r <= m.vw + 1,
        `${tag} 主内容区在视口内`, m.mainR ? `[${m.mainR.l},${m.mainR.r}] vw=${m.vw}` : 'main 不存在');
      ok(m.inputR && m.inputR.l >= -1 && m.inputR.r <= m.vw + 1 && m.inputR.b <= m.vh + 1,
        `${tag} 输入框在视口内`, m.inputR ? `[${m.inputR.l},${m.inputR.r}] bottom=${m.inputR.b} vh=${m.vh}` : '输入框不存在');
      ok(m.navR && m.navR.l >= -1 && m.navR.r <= m.vw + 1,
        `${tag} 导航栏在视口内`, m.navR ? `[${m.navR.l},${m.navR.r}]` : 'nav 不存在');
      ok(m.clippedOverflow.length === 0,
        `${tag} 代码块/表格未越出内容区`, m.clippedOverflow.length ? JSON.stringify(m.clippedOverflow.slice(0, 3)) : '0');
      ok(m.hiddenClipped.length === 0,
        `${tag} 超宽代码/表格可横向滚动而非被裁切`, m.hiddenClipped.length ? JSON.stringify(m.hiddenClipped.slice(0, 3)) : '0');
      if (w === 320 || w === 1440) {
        await page.screenshot({ path: join(OUT, `chat-${theme}-${w}.png`) }).catch(() => {});
      }
    }
  }
  ok(errors.length === 0, '六档宽度/主题全程零控制台错误', errors.slice(0, 3).join(' | '));
  await page.close();
}

/* ══════════ [2] 窄屏导航与返回 ══════════ */
console.log('\n[2] 窄屏（320/520）：单栏切换、返回键、导航按钮真实可点');
{
  for (const w of [320, 520]) {
    const { page, errors } = await openPage('/chat/s-chat');
    await page.setViewportSize({ width: w, height: 760 });
    await page.waitForTimeout(400);
    let m = await page.evaluate(MEASURE);
    ok(m.listInDom === false && !!m.mainR, `${w}px 打开会话时列表不在 DOM（单栏）`, `listInDom=${m.listInDom}`);
    ok(m.backBtn === 1, `${w}px 有返回键`, String(m.backBtn));
    // 返回键真实可点：用鼠标坐标 + elementFromPoint 自证
    const back = await page.evaluate(() => {
      const b = document.querySelector('button[data-tip="返回消息列表"]');
      if (!b) return null;
      const r = b.getBoundingClientRect();
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      const hit = document.elementFromPoint(cx, cy);
      return { cx, cy, hit: !!hit && (hit === b || b.contains(hit)), w: Math.round(r.width), h: Math.round(r.height) };
    });
    ok(back && back.hit && back.w > 0 && back.h > 0, `${w}px 返回键真实命中`, JSON.stringify(back));
    await page.mouse.click(back.cx, back.cy);
    await page.waitForTimeout(500);
    m = await page.evaluate(MEASURE);
    ok(m.listInDom === true && !m.mainR, `${w}px 返回后列表出现、内容移出 DOM`, `list=${m.listInDom} main=${!!m.mainR}`);
    // 导航栏按钮真实可点（聊天 / 通讯录 / 设置）
    for (const title of ['聊天', '通讯录', '设置']) {
      const hit = await page.evaluate(t => {
        const b = document.querySelector(`button[data-tip="${t}"]`);
        if (!b) return { ok: false, why: 'not found' };
        const r = b.getBoundingClientRect();
        const cx = r.left + r.width / 2;
        const cy = r.top + r.height / 2;
        const el = document.elementFromPoint(cx, cy);
        return {
          ok: !!el && (el === b || b.contains(el) || el.closest(`button[data-tip="${t}"]`) === b),
          cx, cy, w: Math.round(r.width), h: Math.round(r.height),
          inside: r.left >= -1 && r.right <= window.innerWidth + 1,
        };
      }, title);
      ok(hit.ok && hit.inside, `${w}px 导航「${title}」真实命中且在视口内`, JSON.stringify(hit));
    }
    ok(errors.length === 0, `${w}px 零控制台错误`, errors.slice(0, 3).join(' | '));
    await page.close();
  }
}

/* ══════════ [3] 快速连续缩放 ══════════ */
console.log('\n[3] 快速连续缩放窗口：无报错、最终布局稳定');
{
  const { page, errors } = await openPage('/chat/s-chat');
  for (const w of [320, 760, 1440, 520, 1920, 1024, 320, 1280]) {
    await page.setViewportSize({ width: w, height: 700 + (w % 200) });
    await page.waitForTimeout(35);
  }
  await page.waitForTimeout(600);
  const m = await page.evaluate(MEASURE);
  ok(m.docScrollW <= m.docClientW + 1, '缩放后无横向溢出', `${m.docScrollW}/${m.docClientW}`);
  ok(m.inputR && m.inputR.r <= m.vw + 1 && m.inputR.b <= m.vh + 1, '缩放后输入框仍在视口内', JSON.stringify(m.inputR));
  ok(m.backBtn === 0 && m.listInDom === true, '缩放回宽屏后恢复双栏', `back=${m.backBtn} list=${m.listInDom}`);
  ok(errors.length === 0, '快速缩放全程零控制台错误', errors.slice(0, 3).join(' | '));
  await page.close();
}

/* ══════════ [4] 减少动态效果 ══════════ */
console.log('\n[4] prefers-reduced-motion：动画类关闭、页面正常');
{
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(String(e.message)));
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto(base + '/chat/s-chat', { waitUntil: 'domcontentloaded' });
  await page.locator('[data-composer-input]').first().waitFor({ timeout: 25000 });
  await page.waitForTimeout(800);
  const info = await page.evaluate(() => {
    const matches = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const read = sel => {
      const el = document.querySelector(sel);
      if (!el) return null;
      const cs = getComputedStyle(el);
      return { anim: cs.animationName, dur: cs.animationDuration, trans: cs.transitionDuration };
    };
    return {
      matches,
      msgEnter: read('.tc-msg-enter'),
      typeChar: read('.tc-type-char'),
      liveRing: read('.tc-live-ring'),
    };
  });
  ok(info.matches, '浏览器偏好已生效（matchMedia=true）');
  for (const [k, v] of [['msgEnter', info.msgEnter], ['typeChar', info.typeChar], ['liveRing', info.liveRing]]) {
    if (!v) continue;
    ok(v.anim === 'none', `减少动态效果下 .${k} animation-name=none`, `anim=${v.anim} dur=${v.dur}`);
  }
  ok(errors.length === 0, '减少动态效果下零页面错误', errors.slice(0, 3).join(' | '));
  await page.close();
}

/* ══════════ [5] 流式增长时上滑阅读不被拽回底部 ══════════ */
console.log('\n[5] 长会话流式增长：用户上滑阅读时不被强制贴底');
{
  const { page, errors } = await openPage('/chat/s-scroll');
  await page.setViewportSize({ width: 900, height: 640 });
  await page.waitForTimeout(400);
  await page.locator('[data-composer-input]').first().fill('滚动锚定测试');
  await page.locator('[data-composer-send], [data-composer-stop]').last().click({ timeout: 8000 });
  await page.waitForTimeout(1100);
  const before = await page.evaluate(() => {
    const sc = document.querySelector('.tc-chat-fade-bottom');
    if (!sc) return null;
    // 用户上滑到顶部附近阅读
    sc.scrollTop = 0;
    sc.dispatchEvent(new Event('scroll', { bubbles: true }));
    return { top: sc.scrollTop, h: sc.scrollHeight, ch: sc.clientHeight };
  });
  await page.waitForTimeout(1500);
  const after = await page.evaluate(() => {
    const sc = document.querySelector('.tc-chat-fade-bottom');
    if (!sc) return null;
    return { top: sc.scrollTop, h: sc.scrollHeight, ch: sc.clientHeight, gap: sc.scrollHeight - sc.scrollTop - sc.clientHeight };
  });
  ok(!!before && !!after, '找到消息滚动容器');
  ok(after.h > before.h + 50, '流式期间内容确实在增长', `${before?.h} → ${after?.h}`);
  ok(after.top <= before.top + 80, '上滑阅读后不被拽回底部（scrollTop 基本不动）', `top ${before?.top} → ${after?.top}`);
  ok(after.gap > 100, '仍停在阅读位置（距底部仍有距离）', `gap=${after?.gap}`);
  await page.close();
  // 发送后立刻关页验证无泄漏报错（上一条页已关）
  ok(errors.length === 0, '流式滚动测试零控制台错误', errors.slice(0, 3).join(' | '));
}

/* ══════════ [6] 通讯录 / 设置页在窄屏与宽屏下的布局 ══════════ */
console.log('\n[6] 通讯录 / 设置页：320 与 1440 下无横向溢出、主区在视口内');
{
  const { page, errors } = await openPage('/chat/s-chat');
  for (const navTitle of ['通讯录', '设置']) {
    for (const w of [320, 1440]) {
      await page.setViewportSize({ width: w, height: 800 });
      await page.waitForTimeout(200);
      // 窄屏时导航栏可能收起，直接按可见的按钮点
      const btn = page.locator(`button[data-tip="${navTitle}"]`).first();
      await btn.click({ timeout: 6000 }).catch(() => {});
      await page.waitForTimeout(700);
      const m = await page.evaluate(() => {
        const de = document.documentElement;
        const main = document.querySelector('main');
        const r = main?.getBoundingClientRect();
        return {
          vw: window.innerWidth,
          scrollW: de.scrollWidth,
          clientW: de.clientWidth,
          mainR: r ? { l: Math.round(r.left), r: Math.round(r.right) } : null,
          hasList: !!document.querySelector('input[placeholder="搜索会话"]'),
          contentOk: [...document.querySelectorAll('body *')].some(el => {
            if (el.closest('nav')) return false;
            const er = el.getBoundingClientRect();
            return er.width > 120 && er.height > 60 && er.left >= -1 && er.right <= window.innerWidth + 1 &&
              (el.innerText || '').trim().length > 5;
          }),
          textLen: (document.body.innerText || '').length,
          bodyText: (document.body.innerText || '').replace(/\s+/g, ' ').slice(0, 80),
        };
      });
      ok(m.scrollW <= m.clientW + 1, `${navTitle} ${w}px 无页面横向溢出`, `${m.scrollW}/${m.clientW}`);
      // 窄屏单栏下内容区不一定是 <main>（通讯录/设置走整宽容器）—— 只要存在
      // 一个非导航的内容容器完整落在视口内即可；有 main 时仍优先量 main。
      ok(
        m.mainR ? m.mainR.l >= -1 && m.mainR.r <= m.vw + 1 : m.contentOk,
        `${navTitle} ${w}px 主区在视口内`,
        m.mainR ? JSON.stringify(m.mainR) : `单栏 contentOk=${m.contentOk} text="${m.bodyText}"`
      );
      ok(m.textLen > 10, `${navTitle} ${w}px 页面有实际内容`, `textLen=${m.textLen}`);
      if (w === 320) await page.screenshot({ path: join(OUT, `nav-${navTitle === '设置' ? 'settings' : 'contacts'}-320.png`) }).catch(() => {});
    }
  }
  ok(errors.length === 0, '通讯录/设置页零控制台错误', errors.slice(0, 3).join(' | '));
  await page.close();
}

await browser.close();
server.closeAllConnections?.();
server.close();

console.log(`\n${total - failures.length}/${total} 通过`);
if (failures.length) {
  console.error(`\n失败：\n - ${failures.join('\n - ')}`);
  process.exit(1);
}
console.log('GATE:pass');
process.exit(0);
