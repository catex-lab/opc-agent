/**
 * Phase 3：运行中「排队发送（Queue）」与「停止并发送（Steer）」闸门。
 *
 *   [1] 运行中按 Enter 不打断当前这一轮，而是进队列（气泡 + 计数）
 *   [2] 队列条目可单条移除，移除后计数跟着变
 *   [3] 本轮结束后队首自动发出（真发出去：拦到第二次 /api/chat）
 *   [4] 「停止并发送」立刻把队首发出去，且不会把第二条一起放出去
 *   [5] 空输入框按 ↑ 回填本会话最近一条 user 指令
 *   [6] 偏好切到 Ctrl+Enter 后，纯 Enter 只换行、不发送
 *   [7] 全程没有 console.error / pageerror
 *
 * ## 为什么不用假 loading
 *
 * 「运行中」是这一组的前提。用 `/api/chat` 的**延迟应答**造出来：
 * 请求挂着不返回，前端就一直处于 running；等到它返回，才会走到
 * 「本轮结束」。这样 [3] 验的是真的状态机跳变，不是往 DOM 里塞个标记。
 *
 * 运行：node scripts/verify-composer-queue.mjs（需先 npm run build）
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
];
const MODELS = [
  { modelId: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5', description: '均衡，日常首选' },
];
const SESSIONS = [
  {
    id: 's1', title: 'WorkBuddy', agent_id: 'workbuddy', model: 'claude-sonnet-4-5',
    kind: 'direct', agent_ids: null, orchestration: null, created_at: new Date().toISOString(),
  },
];
const LAST_USER = '上一条指令';
const MESSAGES = [
  { id: 'm1', session_id: 's1', role: 'user', content: LAST_USER, created_at: new Date(Date.now() - 6e4).toISOString() },
  { id: 'm2', session_id: 's1', role: 'assistant', content: '收到。', created_at: new Date().toISOString() },
];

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
    // M3 段用真流式响应：run_start 先到，loading 才一直是 true 且手上有 runId。
    // 延迟整包 fulfill 的做法里 run_start 和 done 同时到达，测不到「带着 runId 纠偏」。
    if (p === '/api/chat' && req.method === 'POST') {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw || '{}');
      chatCalls.push(String(body.message ?? ''));
      chatBodies.push(body);
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      res.write(`data: ${JSON.stringify({ type: 'run_start', runId: `run-srv-${chatCalls.length}`, sessionId: 's1' })}\n\n`);
      setTimeout(() => {
        res.write('data: {"type":"done"}\n\n');
        res.end();
      }, delayMs);
      return;
    }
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
const errors = [];

/** 每个阶段重新开一个 context，避免上一阶段残留的队列 / 运行态串味 */
async function newPage(initPrefs, opts = {}) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  if (initPrefs) {
    await ctx.addInitScript(p => {
      window.__OPC_PREFS__ = p;
    }, initPrefs);
  }
  await ctx.route('**/api/**', async route => {
    const url = route.request().url();
    const json = o => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(o) });
    if (url.includes('/api/chat')) {
      if (opts.serverStream) return route.continue();
      // 记的是「请求真的发出来了」，与它后来是否被 abort 无关
      let bodyJson = {};
      try {
        bodyJson = route.request().postDataJSON() ?? {};
      } catch {
        bodyJson = {};
      }
      chatCalls.push(String(bodyJson.message ?? ''));
      chatBodies.push(bodyJson);
      await new Promise(r => setTimeout(r, delayMs));
      try {
        return await route.fulfill({
          status: 200,
          contentType: 'text/event-stream',
          // run_start 要给前端一个真 runId：纠偏要把它带回服务端作废旧轮。
          body: `data: ${JSON.stringify({ type: 'run_start', runId: 'run-fix-' + chatCalls.length, sessionId: 's1' })}\n\n` +
                'data: {"type":"done"}\n',
        });
      } catch {
        // 停止时前端会 abort 这条流，fulfill 必然失败 —— 这是被测行为本身
        return undefined;
      }
    }
    if (url.includes('/api/steering')) {
      const body = route.request().postDataJSON() ?? {};
      steeringCalls.push(body);
      return json({ id: `steer-${steeringCalls.length}`, sessionId: body.sessionId });
    }
    if (url.includes('/api/runs/') && url.includes('/stop')) return json({ ok: true });
    if (url.includes('/api/agents/probe')) return json({ agents: AGENTS });
    if (/\/api\/agents(\?|$)/.test(url)) return json({ agents: AGENTS });
    if (/\/api\/models/.test(url)) return json({ models: MODELS, defaultModel: 'claude-sonnet-4-5' });
    if (/\/api\/sessions\/[^/?]+/.test(url)) {
      const id = url.match(/\/api\/sessions\/([^/?]+)/)?.[1];
      return json({ session: SESSIONS.find(s => s.id === id) ?? SESSIONS[0], messages: MESSAGES });
    }
    if (/\/api\/sessions/.test(url)) return json({ sessions: SESSIONS });
    return json({});
  });
  const page = await ctx.newPage();
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', e => errors.push(String(e)));
  await gotoReady(page, base + '/chat/s1');
  await page.waitForTimeout(900);
  return { ctx, page };
}

let chatCalls = [];
let chatBodies = [];
let steeringCalls = [];
let delayMs = 3000;

const ta = page => page.locator('[data-composer-input]');
const queueBar = page => page.locator('[data-composer-queue]');
const isRunning = async page => (await page.locator('[data-composer-stop]').count()) > 0;

// ── [1][2][3] 排队 → 移除 → 自动出队 ───────────────────────────────────
console.log('\n[1] 运行中按 Enter 进队列（不打断当前轮）');
chatCalls = [];
chatBodies = [];
steeringCalls = [];
delayMs = 3000;
{
  const { ctx, page } = await newPage();
  await ta(page).click();
  await ta(page).fill('第一条');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(500);
  ok(await isRunning(page), '发出后进入运行中（停止按钮在场）');
  ok(chatCalls.length === 1 && chatCalls[0] === '第一条', '第一次 /api/chat 带的是「第一条」', JSON.stringify(chatCalls));

  await ta(page).fill('排队的一条');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(400);
  ok((await queueBar(page).count()) === 1, '出现排队气泡');
  const count = (await page.locator('[data-queue-count]').innerText().catch(() => '')).trim();
  ok(count.includes('1'), '计数显示 1 条', count);
  ok((await ta(page).inputValue()) === '', '进队列后输入框被清空（不会重复发）');
  ok(chatCalls.length === 1, '没有打断当前这一轮（/api/chat 仍只有 1 次）', JSON.stringify(chatCalls));

  console.log('\n[2] 单条移除');
  await ta(page).fill('排队的一条');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(350);
  const before = (await page.locator('[data-queue-count]').innerText().catch(() => '')).trim();
  ok(before.includes('2'), '再排一条，计数变 2', before);
  await page.locator('[data-queue-remove="0"]').click();
  await page.waitForTimeout(300);
  const after = (await page.locator('[data-queue-count]').innerText().catch(() => '')).trim();
  ok(after.includes('1'), '移除一条后计数回到 1', after);
  ok((await page.locator('[data-queue-item]').count()) === 1, '列表只剩一条');

  console.log('\n[3] 本轮结束后队首自动发出');
  await page.waitForTimeout(3600);
  ok(chatCalls.length === 2, '自动补发了第二次 /api/chat', JSON.stringify(chatCalls));
  ok(chatCalls[1] === '排队的一条', '补发的正是队首内容', String(chatCalls[1]));
  ok((await queueBar(page).count()) === 0, '队列已空，气泡消失');
  await ctx.close();
}

// ── [4] 停止并发送 ────────────────────────────────────────────────────
console.log('\n[4] 停止并发送（Steer）');
chatCalls = [];
chatBodies = [];
steeringCalls = [];
delayMs = 8000;
{
  const { ctx, page } = await newPage();
  await ta(page).click();
  await ta(page).fill('正在跑的');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(500);
  ok(await isRunning(page), '进入运行中');
  await ta(page).fill('要插队的');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(350);
  ok((await page.locator('[data-queue-steer]').count()) === 1, '队列气泡上有「停止并发送」');
  ok(chatCalls.length === 1, '此时还没发第二条', JSON.stringify(chatCalls));

  await page.locator('[data-queue-steer]').click();
  await page.waitForTimeout(900);
  ok(chatCalls.length === 2, '点下去立刻发了队首', JSON.stringify(chatCalls));
  ok(chatCalls[1] === '要插队的', '发出去的正是队首内容', String(chatCalls[1]));
  // 反向探针：Stop 之后 loading 会先落回 false 再被顶起，
  // 没有那道时间窗的话这里会多出第三次请求。
  await page.waitForTimeout(2200);
  ok(chatCalls.length === 2, '队里没有第二条被连带发出', JSON.stringify(chatCalls));
  await ctx.close();
}

// ── [4b] 用户主动停止：队列留着不发 ──────────────────────────────────
console.log('\n[4b] 主动停止不会替用户把队列发出去');
chatCalls = [];
chatBodies = [];
steeringCalls = [];
delayMs = 8000;
{
  const { ctx, page } = await newPage();
  await ta(page).click();
  await ta(page).fill('在跑的');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(500);
  await ta(page).fill('排着的');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(400);
  ok(chatCalls.length === 1, '此时只有一条在跑', JSON.stringify(chatCalls));

  await page.locator('[data-composer-stop]').click();
  await page.waitForTimeout(2600);
  ok(chatCalls.length === 1, '停止之后队列没有被自动发出（「停」就是「我改主意了」）', JSON.stringify(chatCalls));
  ok((await queueBar(page).count()) === 1, '排队气泡还在，等用户自己决定');
  ok((await page.locator('[data-queue-steer]').count()) === 1, '气泡上留了手动发送入口');

  await page.locator('[data-queue-steer]').click();
  await page.waitForTimeout(900);
  ok(chatCalls.length === 2 && chatCalls[1] === '排着的', '点气泡上的发送才真的发出', JSON.stringify(chatCalls));
  await ctx.close();
}

// ── [4c] M3：立即发送 = 纠偏（与「停止」分开两颗按钮） ────────────────
console.log('\n[4c] M3 立即发送：打断当前轮并带回 runId');
chatCalls = [];
chatBodies = [];
steeringCalls = [];
delayMs = 8000;
{
  const { ctx, page } = await newPage(undefined, { serverStream: true });
  await ta(page).click();
  await ta(page).fill('正在跑的');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(900);
  ok(await isRunning(page), '进入运行中');
  ok((await page.locator('[data-composer-stop]').count()) === 1, '「停止」按钮仍在（不能被替换掉）');
  ok((await page.locator('[data-composer-steer]').count()) === 1, '运行态多出「立即发送」按钮');
  const stopLabel = await page.locator('[data-composer-stop]').getAttribute('aria-label');
  const steerLabel = await page.locator('[data-composer-steer]').getAttribute('aria-label');
  ok(!!stopLabel && !!steerLabel && stopLabel !== steerLabel,
    '两颗按钮可访问名称不同（不是一颗按钮换文案）', `${stopLabel} / ${steerLabel}`);

  await ta(page).fill('改成这样重做');
  await page.locator('[data-composer-steer]').click();
  await page.waitForTimeout(900);
  ok(chatCalls.length === 2, '立即发送真的发了第二轮', JSON.stringify(chatCalls));
  const last = chatBodies[chatBodies.length - 1] ?? {};
  ok(last.kind === 'correction', '请求体 kind=correction（不是普通提问）', String(last.kind));
  ok(typeof last.replaceRunId === 'string' && last.replaceRunId.length > 0,
    '请求体带回正在跑的 runId（服务端据此作废旧轮）', String(last.replaceRunId));
  ok((await ta(page).inputValue()) === '', '立即发送后输入框清空（不会重复发）');
  await ctx.close();
}

// ── [4d] M3：排队先落库，纠偏出队复用同一条消息 ──────────────────────
console.log('\n[4d] M3 排队指令先落库，纠偏出队复用 id');
chatCalls = [];
chatBodies = [];
steeringCalls = [];
delayMs = 8000;
{
  const { ctx, page } = await newPage();
  await ta(page).click();
  await ta(page).fill('第一条');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(500);
  await ta(page).fill('排队的纠正');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(600);
  ok(steeringCalls.length === 1 && steeringCalls[0].message === '排队的纠正',
    '排队时先 POST /api/steering 落库（刷新不会丢）', JSON.stringify(steeringCalls));
  ok(chatCalls.length === 1, '此刻还没发第二轮', JSON.stringify(chatCalls));
  await page.locator('[data-queue-steer]').click();
  await page.waitForTimeout(900);
  const last = chatBodies[chatBodies.length - 1] ?? {};
  ok(last.kind === 'correction', '气泡上的按钮发的是纠偏', String(last.kind));
  ok(last.steeringMessageId === 'steer-1', '复用排队时落库的那条消息 id', String(last.steeringMessageId));
  await ctx.close();
}

// ── [5] ↑ 回填历史指令 ────────────────────────────────────────────────
console.log('\n[5] 空输入框按 ↑ 回填上一条指令');
chatCalls = [];
chatBodies = [];
steeringCalls = [];
delayMs = 200;
{
  const { ctx, page } = await newPage();
  await ta(page).click();
  ok((await ta(page).inputValue()) === '', '输入框初始为空');
  await page.keyboard.press('ArrowUp');
  await page.waitForTimeout(300);
  const v = await ta(page).inputValue();
  ok(v === LAST_USER, '回填的是本会话最近一条 user 指令', JSON.stringify(v));
  // 否定式配肯定式：有内容时 ↑ 不该再覆盖
  await page.keyboard.press('ArrowUp');
  await page.waitForTimeout(200);
  ok((await ta(page).inputValue()) === LAST_USER, '已有内容时 ↑ 不覆盖用户输入');
  await ctx.close();
}

// ── [6] Ctrl+Enter 发送 ───────────────────────────────────────────────
console.log('\n[6] 偏好切到 Ctrl+Enter 后，纯 Enter 只换行');
chatCalls = [];
chatBodies = [];
steeringCalls = [];
delayMs = 200;
{
  const { ctx, page } = await newPage({ sendShortcut: 'mod-enter' });
  await ta(page).click();
  await ta(page).fill('先写一半');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(400);
  ok(chatCalls.length === 0, '纯 Enter 不发送', JSON.stringify(chatCalls));
  ok((await ta(page).inputValue()).includes('\n'), '纯 Enter 变成换行', JSON.stringify(await ta(page).inputValue()));
  await page.keyboard.down('Control');
  await page.keyboard.press('Enter');
  await page.keyboard.up('Control');
  await page.waitForTimeout(600);
  ok(chatCalls.length === 1, 'Ctrl+Enter 才发送', JSON.stringify(chatCalls));
  await ctx.close();
}

// ── [7] 控制台 ────────────────────────────────────────────────────────
console.log('\n[7] 控制台');
ok(errors.length === 0, '没有 console.error / pageerror', errors.slice(0, 3).join(' | ') || '0');

await browser.close();
server.close();
console.log(`\n=== ${total - failures.length}/${total} 通过 ===`);
if (failures.length) {
  console.log('失败：' + failures.join(' / '));
  process.exit(1);
}
