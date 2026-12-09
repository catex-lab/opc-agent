/**
 * Phase 3：输入框「光标处补全」闸门（`/` 命令面板 + `@成员` 候选）。
 *
 *   [1] 打 `/` 弹出命令面板，四条命令齐全，类型标为 command
 *   [2] 继续打字变成关键词过滤（`/mo` 只剩 `/model`）
 *   [3] ↑/↓ 真的在移动高亮（aria-selected 跟着换，不是只画个框）
 *   [4] Enter 取项：正文里的 `/mo` 被摘掉（命令不留在正文里当噪声）
 *   [5] `/model` 取项后真的打开了模型浮层 —— 证明命令接上了动作，
 *       而不是「浮层一关就算通过」那种假绿
 *   [6] `/clear` 把整段草稿清空（多行里末行才是命令）
 *   [7] Esc 只关浮层、不改正文（否定式断言配一个肯定式：正文仍在）
 *   [8] 群聊里打 `@` 弹成员候选，取项后正文变成 `@名字 + 空格`
 *   [9] 全程没有 console.error / pageerror
 *
 * 全离线：静态服务器托管 dist/ + 拦 /api/** 喂夹具。
 * 运行：node scripts/verify-composer-complete.mjs（需先 npm run build）
 */
import { createServer } from 'node:http';
import { readFile, access } from 'node:fs/promises';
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

try {
  await access(join(DIST, 'index.html'));
} catch {
  console.error('缺少 dist/index.html —— 请先执行 npm run build');
  process.exit(2);
}

const AGENTS = [
  {
    id: 'workbuddy', name: 'WorkBuddy', vendor: '腾讯', kind: 'sdk', icon: 'workbuddy',
    color: '#0EC8A9', description: '通用编码助手', capabilities: ['chat', 'code'],
    status: { availability: 'ready', version: '2.4.1' },
  },
  {
    id: 'hermes', name: 'Hermes', vendor: 'Nous Research', kind: 'acp', icon: 'hermes',
    color: '#834EC2', description: '多 provider 网关', capabilities: ['chat', 'code'],
    status: { availability: 'ready', version: '0.21.6' },
  },
];
const MODELS = [
  { modelId: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5', description: '均衡，日常首选' },
];
const SESSIONS = [
  {
    id: 's1', title: 'WorkBuddy', agent_id: 'workbuddy', model: 'claude-sonnet-4-5',
    kind: 'direct', agent_ids: null, orchestration: null, created_at: new Date().toISOString(),
  },
  {
    id: 'g1', title: 'WorkBuddy、Hermes', agent_id: null, model: '',
    kind: 'group', agent_ids: JSON.stringify(['workbuddy', 'hermes']),
    orchestration: 'mention', created_at: new Date().toISOString(),
  },
];
const MESSAGES = {
  s1: [{ id: 'm1', session_id: 's1', role: 'user', content: '在吗', created_at: new Date().toISOString() }],
  g1: [{ id: 'm2', session_id: 'g1', role: 'user', content: '开会', author_agent_id: null, created_at: new Date().toISOString() }],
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

const server = createServer(async (req, res) => {
  try {
    let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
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
await ctx.route('**/api/**', async route => {
  const url = route.request().url();
  const json = o => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(o) });
  if (url.includes('/api/chat')) {
    return route.fulfill({ status: 200, contentType: 'text/event-stream', body: 'data: {"type":"done"}\n' });
  }
  if (url.includes('/api/agents/probe')) return json({ agents: AGENTS });
  if (/\/api\/agents(\?|$)/.test(url)) return json({ agents: AGENTS });
  if (/\/api\/models/.test(url)) return json({ models: MODELS, defaultModel: 'claude-sonnet-4-5' });
  const one = url.match(/\/api\/sessions\/([^/?]+)/);
  if (one && !url.includes('/messages')) {
    const id = one[1];
    return json({
      session: SESSIONS.find(s => s.id === id) ?? SESSIONS[0],
      messages: MESSAGES[id] ?? [],
    });
  }
  if (/\/api\/sessions/.test(url)) return json({ sessions: SESSIONS });
  return json({});
});

const page = await ctx.newPage();
page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
page.on('pageerror', e => errors.push(String(e)));

const ta = () => page.locator('[data-composer-input]');
const popup = () => page.locator('[data-composer-completions]');

/** 打一段字并等浮层稳定（React 需要一帧才会把浮层挂上去） */
async function type(value) {
  const el = ta();
  await el.click();
  await el.fill(value);
  await page.waitForTimeout(220);
}

await gotoReady(page, base + '/chat/s1');
await page.waitForTimeout(900);
const opened = await page.evaluate(() => ({
  composer: !!document.querySelector('[data-chat-composer]'),
  body: document.body.innerText.slice(0, 200),
}));
ok(opened.composer, '页面正常打开，输入区在场', opened.body.slice(0, 40));

// ── [1] `/` 弹出命令面板 ────────────────────────────────────────────────
console.log('\n[1] 打 / 弹出命令面板');
await type('/');
{
  const n = await popup().count();
  ok(n === 1, '浮层出现', `count=${n}`);
  const kind = await popup().first().getAttribute('data-completion-kind').catch(() => null);
  ok(kind === 'command', '浮层类型标为 command', String(kind));
  const items = await popup().locator('[data-completion-item]').all();
  const ids = await Promise.all(items.map(i => i.getAttribute('data-completion-item')));
  ok(ids.length === 4, '列出四条命令', ids.join(','));
  ok(
    ['plan', 'workflow', 'clear', 'model'].every(id => ids.includes(id)),
    '四条命令一条不少（plan/workflow/clear/model）',
    ids.join(',')
  );
  // 每一条都得有可读的说明，否则用户只能靠猜
  const hints = await popup().locator('[data-completion-item] span:nth-child(2)').count();
  ok(hints === 4, '每条命令都带一句说明', `hints=${hints}`);
}

// ── [2] 关键词过滤 ─────────────────────────────────────────────────────
console.log('\n[2] 关键词过滤');
await type('/mo');
{
  const items = await popup().locator('[data-completion-item]').all();
  const ids = await Promise.all(items.map(i => i.getAttribute('data-completion-item')));
  ok(ids.length === 1 && ids[0] === 'model', '`/mo` 只剩 `/model`', ids.join(','));
}

// ── [3] ↑/↓ 真的在移动高亮 ─────────────────────────────────────────────
console.log('\n[3] ↑/↓ 移动高亮');
await type('/');
{
  const sel = () => popup().locator('[data-completion-item][aria-selected="true"]').getAttribute('data-completion-item');
  ok((await sel()) === 'plan', '初始高亮第一条', String(await sel()));
  await page.keyboard.press('ArrowDown');
  await page.waitForTimeout(120);
  ok((await sel()) === 'workflow', '↓ 之后高亮第二条', String(await sel()));
  await page.keyboard.press('ArrowDown');
  await page.waitForTimeout(120);
  ok((await sel()) === 'clear', '再 ↓ 高亮第三条', String(await sel()));
  await page.keyboard.press('ArrowUp');
  await page.waitForTimeout(120);
  ok((await sel()) === 'workflow', '↑ 回到第二条', String(await sel()));
  ok((await popup().locator('[data-completion-item][aria-selected="true"]').count()) === 1, '同时只有一条高亮');
}

// ── [4][5] Enter 取项：摘掉命令文本 + 真的触发动作 ──────────────────────
console.log('\n[4] Enter 取项（命令不留在正文里）');
await type('/mo');
await page.keyboard.press('Enter');
await page.waitForTimeout(350);
{
  const v = await ta().inputValue();
  ok(v === '', '正文里的 `/mo` 被摘掉', JSON.stringify(v));
  ok((await popup().count()) === 0, '取项后浮层关闭');
}
console.log('\n[5] /model 真的打开了模型浮层');
{
  const n = await page.locator('[data-model-popup]').count();
  ok(n === 1, '模型浮层出现（命令接上了动作）', `count=${n}`);
  // 关掉，别影响后面几组
  await page.keyboard.press('Escape');
  await page.waitForTimeout(200);
  if ((await page.locator('[data-model-popup]').count()) > 0) {
    await ta().click();
    await page.waitForTimeout(200);
  }
  ok((await page.locator('[data-model-popup]').count()) === 0, '模型浮层可正常关闭');
}

// ── [6] /clear 清空整段草稿 ────────────────────────────────────────────
console.log('\n[6] /clear 清空草稿');
await type('第一行草稿\n/clear');
{
  const ids = await popup().locator('[data-completion-item]').evaluateAll(els =>
    els.map(e => e.getAttribute('data-completion-item'))
  );
  ok(ids.length === 1 && ids[0] === 'clear', '多行里末行的 `/clear` 也能识别', ids.join(','));
  await page.keyboard.press('Enter');
  await page.waitForTimeout(300);
  const v = await ta().inputValue();
  ok(v === '', '整段草稿被清空', JSON.stringify(v));
}

// ── [7] Esc 只关浮层，不动正文 ─────────────────────────────────────────
console.log('\n[7] Esc 关浮层不改正文');
await type('/pl');
await page.keyboard.press('Escape');
await page.waitForTimeout(220);
{
  ok((await popup().count()) === 0, 'Esc 后浮层消失');
  const v = await ta().inputValue();
  ok(v === '/pl', '正文原样保留（否定断言配肯定断言）', JSON.stringify(v));
}

// ── [8] 群聊 @成员 ────────────────────────────────────────────────────
console.log('\n[8] 群聊 @成员候选');
await gotoReady(page, base + '/chat/g1');
await page.waitForTimeout(1100);
{
  await type('@');
  const n = await popup().count();
  ok(n === 1, '打 @ 弹出成员候选', `count=${n}`);
  const kind = await popup().first().getAttribute('data-completion-kind').catch(() => null);
  ok(kind === 'mention', '浮层类型标为 mention', String(kind));
  const ids = await popup().locator('[data-completion-item]').evaluateAll(els =>
    els.map(e => e.getAttribute('data-completion-item'))
  );
  ok(ids.length === 2, '两位群成员都在候选里', ids.join(','));
  await page.keyboard.press('ArrowDown');
  await page.waitForTimeout(120);
  await page.keyboard.press('Enter');
  await page.waitForTimeout(300);
  const v = await ta().inputValue();
  ok(/^@\S+ $/.test(v), '取项后正文是 `@名字 + 空格`', JSON.stringify(v));
  ok((await popup().count()) === 0, '取项后浮层关闭');
  // 过滤：`@her` 只该剩 Hermes
  await type('@her');
  const left = await popup().locator('[data-completion-item]').evaluateAll(els =>
    els.map(e => e.getAttribute('data-completion-item'))
  );
  ok(left.length === 1 && left[0] === 'hermes', '`@her` 只剩 Hermes', left.join(','));
}

// ── [9] 控制台 ────────────────────────────────────────────────────────
console.log('\n[9] 控制台');
ok(errors.length === 0, '没有 console.error / pageerror', errors.slice(0, 3).join(' | ') || '0');

await browser.close();
server.close();
console.log(`\n=== ${total - failures.length}/${total} 通过 ===`);
if (failures.length) {
  console.log('失败：' + failures.join(' / '));
  process.exit(1);
}
