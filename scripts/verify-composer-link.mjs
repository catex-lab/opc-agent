/**
 * Phase 2：输入框 URL 的 Ctrl/Cmd + 单击交互闸门。
 *
 *   [1] URL 高亮层给出真实几何，且文字仍是原始纯文本
 *   [2] 普通单击不打开（不能把打字变成误触外链）
 *   [3] Ctrl + 单击走 bridge.externalOpen，地址逐字一致
 *   [4] 非 URL 位置 Ctrl + 单击不误开
 *   [5] 无控制台错误
 *
 * 全离线：静态服务器托管 dist/ + Playwright 拦 /api/** 喂夹具，
 * bridge 用 addInitScript 注入，绝不真开浏览器。
 * 运行：node scripts/verify-composer-link.mjs（需先 npm run build）
 */
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { chromium } from 'playwright-core';
import { gotoReady } from './lib/goto-ready.mjs';
import { resolveChromePath } from './lib/chrome.mjs';

const ROOT = process.cwd();
const DIST = join(ROOT, 'dist');
const CHROME = resolveChromePath();
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
};

const AGENTS = [
  {
    id: 'workbuddy', name: 'WorkBuddy', vendor: '腾讯', kind: 'sdk', icon: 'workbuddy',
    color: '#0EC8A9', description: '通用编码助手', capabilities: ['chat', 'code'],
    status: { availability: 'ready', version: '2.4.1' },
    permissionSupport: { enforced: ['default'] },
  },
];
const MODELS = [{ modelId: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5', description: '均衡' }];
const SESSIONS = [
  { id: 's1', title: 'WorkBuddy', agent_id: 'workbuddy', model: 'claude-sonnet-4-5', kind: 'direct', agent_ids: null, orchestration: null, created_at: new Date().toISOString() },
];
const MESSAGES = [
  { id: 'm1', session_id: 's1', role: 'user', content: '给个链接', created_at: new Date().toISOString() },
];

const failures = [];
const checks = { total: 0 };
function ok(cond, label, detail) {
  checks.total++;
  if (cond) console.log(`  ✓ ${label}${detail ? ` — ${detail}` : ''}`);
  else {
    console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`);
    failures.push(label);
  }
}

const server = createServer(async (req, res) => {
  try {
    let p = decodeURIComponent(req.url.split('?')[0]);
    if (p === '/') p = '/index.html';
    let file = join(DIST, p);
    let body;
    try {
      body = await readFile(file);
    } catch {
      file = join(DIST, 'index.html');
      body = await readFile(file);
    }
    res.writeHead(200, { 'Content-Type': MIME[extname(file)] || 'application/octet-stream' });
    res.end(body);
  } catch (e) {
    res.writeHead(500).end(String(e));
  }
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

const browser = await chromium.launch({ executablePath: CHROME, headless: true });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const errors = [];
await ctx.addInitScript(() => {
  // 浏览器开发态没有 bridge，代码走 window.open 兜底。
  // 只拦这一个函数，绝不能整体覆盖 window.opc —— 应用启动还要调它别的成员（setTheme）。
  window.__opened = [];
  window.open = url => {
    window.__opened.push(String(url));
    return null;
  };
});
const page = await ctx.newPage();
page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
page.on('pageerror', e => errors.push(String(e)));
await ctx.route('**/api/**', async route => {
  const url = route.request().url();
  const json = o => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(o) });
  if (url.includes('/api/chat')) return route.fulfill({ status: 200, contentType: 'text/event-stream', body: 'data: {"type":"done"}\n' });
  if (url.includes('/api/agents/probe')) return json({ agents: AGENTS });
  if (/\/api\/agents(\?|$)/.test(url)) return json({ agents: AGENTS });
  if (/\/api\/models/.test(url)) return json({ models: MODELS });
  if (/\/api\/sessions\/[^/]+$/.test(url)) {
    const id = url.split('/api/sessions/')[1].split('?')[0];
    return json({ session: SESSIONS.find(s => s.id === id) ?? SESSIONS[0], messages: MESSAGES });
  }
  if (/\/api\/sessions/.test(url)) return json({ sessions: SESSIONS });
  return json({});
});

await gotoReady(page, base + '/chat/s1');
// 不赌固定毫秒：冷启动下 composer 挂载可能晚于 900ms，等到被测元素本身在场再断言
await page.locator('[data-chat-composer]').first().waitFor({ state: 'visible', timeout: 20000 });
const diag = await page.evaluate(() => ({
  hasComposer: !!document.querySelector('[data-chat-composer]'),
  body: document.body.innerText.slice(0, 240),
}));
ok(diag.hasComposer, '页面正常打开，原生输入区在场', diag.body.slice(0, 40));
const ta = page.locator('[data-composer-input]');
const URL_TEXT = 'https://example.com/docs';
await ta.fill(`看看 ${URL_TEXT} 这个链接`);
await page.waitForTimeout(250);

// [1] 高亮层必须给出可点的真实几何，否则后面真实鼠标坐标全部是假绿
console.log('\n[1] URL 高亮与纯文本');
const geo = await page.evaluate(() => {
  const span = document.querySelector('.opc-composer-url-mirror .opc-url-wash');
  if (!span) return null;
  const r = span.getBoundingClientRect();
  return { x: r.left, y: r.top, w: r.width, h: r.height, text: span.textContent };
});
ok(!!geo, 'URL 高亮层存在');
if (geo) {
  ok(geo.text === URL_TEXT, '高亮的是完整 URL', geo.text);
  ok(geo.w > 10 && geo.h > 5, '高亮有真实几何（可用真实鼠标坐标点中）', `${Math.round(geo.w)}×${Math.round(geo.h)}`);
}
const value = await ta.inputValue();
ok(value.includes(URL_TEXT), 'URL 仍是原始纯文本（没有被转成 markdown / <a>）', value);

// [2] 普通点击：光标可以落进 URL，但不能打开
console.log('\n[2] 普通单击不打开');
if (geo) {
  await page.mouse.click(geo.x + 3, geo.y + geo.h / 2);
  await page.waitForTimeout(150);
  const opened = await page.evaluate(() => window.__opened);
  ok(opened.length === 0, '普通单击不触发外链', JSON.stringify(opened));
}

// [3] Ctrl + 单击：真实鼠标事件 + 真实 caret 位置
console.log('\n[3] Ctrl + 单击打开链接');
if (geo) {
  // page.mouse.click 没有 modifiers 选项，必须显式按住修饰键
  await page.keyboard.down('Control');
  await page.mouse.click(geo.x + 3, geo.y + geo.h / 2);
  await page.keyboard.up('Control');
  await page.waitForTimeout(200);
  const opened = await page.evaluate(() => window.__opened);
  ok(opened.length === 1, 'Ctrl + 单击只打开一次', JSON.stringify(opened));
  ok(opened[0] === URL_TEXT, '打开的地址与正文里的 URL 逐字一致', String(opened[0]));
}

// [4] 否定断言配肯定断言：非 URL 位置不能误开
console.log('\n[4] 非 URL 位置不误开');
if (geo) {
  const box = await ta.boundingBox();
  await page.keyboard.down('Control');
  await page.mouse.click(box.x + 4, box.y + box.height / 2);
  await page.keyboard.up('Control');
  await page.waitForTimeout(150);
  const opened = await page.evaluate(() => window.__opened);
  ok(opened.length === 1, '点中文字符时 Ctrl + 单击不误开', JSON.stringify(opened));
}

console.log('\n[5] 控制台');
ok(errors.length === 0, '没有 console.error / pageerror', errors.slice(0, 3).join(' | ') || '0');

await browser.close();
server.close();
console.log(`\n=== ${checks.total - failures.length}/${checks.total} 通过 ===`);
if (failures.length) {
  console.log('失败：' + failures.join(' / '));
  process.exit(1);
}
