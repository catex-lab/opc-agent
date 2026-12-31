/**
 * 真引用（2026-12-31）真实服务端 e2e。
 *
 * 离线浏览器闸门（verify:quote-context）能验输入区三态与发送体，但看不见路由落库、
 * 模型侧 framing 与重载后气泡点回原文这三件只在真服务端 + 真 DB 上才成立的事。
 *
 * 本闸门起隔离 OPC_DATA_DIR 的真服务端 + 假上游 OpenAI SSE，走完整链路：
 *   [1] 非法 quote → 400 invalid_quote，不静默丢弃、不产生消息
 *   [2] 正常发送带结构化 quote → 正文干净、messages.quote 真落库
 *   [3] 只有发给模型时才拼 [引用 · 来源] 框架
 *   [4] 重载页面后用户气泡渲染引用头，点击定位并持续高亮原文
 *
 * 运行：node scripts/verify-quote-e2e.mjs（需先 npm run build）
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { chromium } from 'playwright-core';
import { gotoReady } from './lib/goto-ready.mjs';
import { resolveChromePath } from './lib/chrome.mjs';

const ROOT = process.cwd();
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'opc-quote-e2e-'));
const DATA = path.join(TMP, 'data');
const DIST = path.join(ROOT, 'dist');
const REPLY_FIRST = '助手的第一段回答，这里是被引用的原文内容';
const REPLY_SECOND = '假上游已收到带引用的输入';
const QUOTE_TEXT = REPLY_FIRST;
const QUOTE_SOURCE = '假厂 · 助手回复';
const ASK_FIRST = '第一句普通提问';
const ASK_QUOTED = '请解释这段引用';
const CHROME = resolveChromePath();

let total = 0;
const failures = [];
function ok(cond, label, detail) {
  total++;
  if (cond) console.log(`  ✓ ${label}${detail ? ` — ${detail}` : ''}`);
  else {
    console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`);
    failures.push(label);
  }
}

const j = async res => {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    return { _raw: text.slice(0, 300) };
  }
};
const post = (url, body) =>
  fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
  });
}

function startMock() {
  const seen = [];
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => (body += c));
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, body });
      const u = new URL(req.url, 'http://mock');
      if (req.method === 'GET' && u.pathname === '/v1/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ data: [{ id: 'mock-chat-1' }] }));
      }
      if (req.method === 'POST' && u.pathname === '/v1/chat/completions') {
        const reply = seen.filter(s => s.url.includes('/v1/chat/completions')).length === 1
          ? REPLY_FIRST
          : REPLY_SECOND;
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: reply } }] })}\n\n`);
        res.write('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n');
        res.write('data: [DONE]\n\n');
        return res.end();
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: `no route for ${req.method} ${u.pathname}` } }));
    });
  });
  return new Promise(resolve => {
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      resolve({ srv, port, origin: `http://127.0.0.1:${port}`, base: `http://127.0.0.1:${port}/v1`, seen });
    });
  });
}

async function waitReady(base, child, timeoutMs = 90000) {
  const deadline = Date.now() + timeoutMs;
  let log = '';
  child.stdout?.on('data', d => (log += String(d)));
  child.stderr?.on('data', d => (log += String(d)));
  while (Date.now() < deadline) {
    if (child.exitCode != null) return { ready: false, log };
    try {
      const res = await fetch(`${base}/api/preferences`);
      if (res.ok) return { ready: true, log };
    } catch {
      /* 还没起来 */
    }
    await new Promise(r => setTimeout(r, 300));
  }
  return { ready: false, log };
}

function startServer(port) {
  // 直接 spawn 真 node（非 shell:true），pid 就是 listen 的进程，kill() 直接生效
  const child = spawn(process.execPath, [path.join(ROOT, 'node_modules/tsx/dist/cli.mjs'), 'server/index.ts'], {
    cwd: ROOT,
    windowsHide: true,
    env: {
      ...process.env,
      PORT: String(port),
      OPC_DATA_DIR: DATA,
      NODE_OPTIONS: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return waitReady(`http://127.0.0.1:${port}`, child).then(({ ready, log }) => ({ child, ready, log }));
}

async function stopServer(child, base) {
  if (!child || child.exitCode != null) return;
  try { child.kill('SIGTERM'); } catch { /* 已经退了 */ }
  await new Promise(resolve => {
    if (child.exitCode != null) return resolve();
    let done = false;
    const finish = () => { if (!done) { done = true; clearInterval(iv); clearTimeout(to); resolve(); } };
    const iv = setInterval(() => { if (child.exitCode != null) finish(); }, 50);
    const to = setTimeout(finish, 15000);
    child.once('exit', finish);
    child.once('close', finish);
  });
  if (base) {
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      try {
        await fetch(`${base}/api/preferences`, { signal: AbortSignal.timeout(1000) });
        await new Promise(r => setTimeout(r, 200));
      } catch {
        return;
      }
    }
  }
}

async function waitForMessages(base, sid, predicate, timeoutMs = 25000) {
  const deadline = Date.now() + timeoutMs;
  let rows = [];
  while (Date.now() < deadline) {
    const data = await j(await fetch(`${base}/api/sessions/${sid}`));
    rows = data.messages ?? [];
    if (predicate(rows)) return rows;
    await new Promise(r => setTimeout(r, 300));
  }
  return rows;
}

let child = null;
let mock = null;
let browser = null;
let base = '';

try {
  if (!fs.existsSync(path.join(DIST, 'index.html'))) {
    console.log('✗ 没有 dist/index.html —— 先跑 npm run build');
    process.exit(1);
  }
  if (!CHROME) {
    console.log('✗ 找不到 Chromium');
    process.exit(1);
  }
  fs.mkdirSync(DATA, { recursive: true });
  mock = await startMock();
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  console.log(`\n真引用 e2e（服务端 :${port}，假上游 :${mock.port}）`);

  const started = await startServer(port);
  child = started.child;
  if (!started.ready) {
    ok(false, '真服务端启动并就绪', started.log.slice(-500));
    process.exitCode = 1;
  } else {
    ok(true, '真服务端启动并就绪');

    const created = await j(await post(`${base}/api/agents/custom`, {
      name: '引用假厂',
      baseUrl: mock.base,
      dialect: 'openai',
      models: ['mock-chat-1'],
      apiKey: 'sk-quote-e2e',
    }));
    const agentId = created?.agent?.id ?? '';
    ok(agentId.startsWith('custom-'), '创建假上游 Agent 成功', agentId);

    const sessionRes = await j(await post(`${base}/api/sessions`, { title: '真引用 e2e', agentId }));
    const sid = sessionRes?.session?.id ?? sessionRes?.id ?? '';
    ok(!!sid, '建会话成功', sid);

    // ── [1] 非法 quote 400，不静默丢弃 ─────────────────────────
    console.log('\n[1] 请求校验');
    const badQuote = await post(`${base}/api/chat`, {
      sessionId: sid, agentId, model: 'mock-chat-1',
      message: '非法引用', quote: { text: 123 },
    });
    const badBody = await j(badQuote);
    ok(badQuote.status === 400 && badBody.code === 'invalid_quote',
      '非法 quote 返回 400 invalid_quote', `${badQuote.status} ${JSON.stringify(badBody)}`);
    const emptyQuote = await post(`${base}/api/chat`, {
      sessionId: sid, agentId, model: 'mock-chat-1',
      message: '空引用', quote: { text: '   ' },
    });
    ok(emptyQuote.status === 400, '空白 quote.text 返回 400', String(emptyQuote.status));
    const tooLong = await post(`${base}/api/chat`, {
      sessionId: sid, agentId, model: 'mock-chat-1',
      message: '超长引用', quote: { text: 'x'.repeat(8001) },
    });
    ok(tooLong.status === 400, '超长 quote.text 返回 400', String(tooLong.status));

    // ── [2] 真浏览器走完整链路 ─────────────────────────────────
    console.log('\n[2] 真浏览器发送 → 真服务端落库 → 重载点击定位');
    browser = await chromium.launch({ executablePath: CHROME, headless: true });
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await ctx.newPage();
    const errors = [];
    const chatBodies = [];
    page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
    page.on('pageerror', e => errors.push(String(e)));
    page.on('request', req => {
      if (req.url().includes('/api/chat') && req.method() === 'POST') {
        try { chatBodies.push(JSON.parse(req.postData() ?? '{}')); } catch { /* ignore */ }
      }
    });

    await gotoReady(page, `${base}/chat/${sid}`);
    await page.waitForSelector('[data-composer-input]', { timeout: 15000 });
    ok(true, '页面在真服务端上打开');

    await page.locator('[data-composer-input]').fill(ASK_FIRST);
    await page.locator('[data-composer-send]').click();
    const firstDone = await waitForMessages(base, sid, rows =>
      rows.some(r => r.role === 'assistant' && String(r.content ?? '').includes(REPLY_FIRST)));
    const assistant = firstDone.find(r => r.role === 'assistant' && String(r.content ?? '').includes(REPLY_FIRST));
    ok(!!assistant?.id, '第一条普通消息得到助手回复', assistant?.id ?? '未找到');
    const assistantId = assistant?.id ?? '';

    await page.evaluate(detail =>
      window.dispatchEvent(new CustomEvent('opc:composer-quote', { detail })),
      { text: QUOTE_TEXT, source: QUOTE_SOURCE, messageId: assistantId });
    await page.waitForSelector('[data-composer-quote]', { timeout: 5000 });
    await page.locator('[data-composer-input]').fill(ASK_QUOTED);
    await page.locator('[data-composer-send]').click();

    // 等整轮结束（助手回复已落库），否则会抢在模型调用之前断言假上游输入
    const quotedRows = await waitForMessages(base, sid, rows =>
      rows.some(r => r.role === 'user' && r.quote) &&
      rows.some(r => r.role === 'assistant' && String(r.content ?? '').includes(REPLY_SECOND)));
    const quotedUser = quotedRows.find(r => r.role === 'user' && r.quote);
    ok(!!quotedUser, '带引用的用户消息已落库并可由 API 读回', quotedUser?.id ?? '未找到');
    ok(quotedUser?.content === ASK_QUOTED, '落库正文保持干净，不含 [引用] 拼装文本',
      String(quotedUser?.content).slice(0, 120));
    ok(quotedUser?.quote?.text === QUOTE_TEXT && quotedUser?.quote?.messageId === assistantId &&
      quotedUser?.quote?.source === QUOTE_SOURCE, '落库 quote 带完整原文、来源与 messageId',
      JSON.stringify(quotedUser?.quote));

    const lastChat = chatBodies[chatBodies.length - 1];
    ok(lastChat?.quote?.text === QUOTE_TEXT && lastChat?.message === ASK_QUOTED,
      '浏览器发出的 /api/chat 用结构化 quote，正文干净', JSON.stringify(lastChat?.quote ?? {}));

    // 模型输入侧 framing：假上游收到的请求里应含 [引用 · ...] 与 > 前缀
    const modelCalls = mock.seen.filter(s => s.url.includes('/v1/chat/completions'));
    const lastModelBody = modelCalls.length ? JSON.parse(modelCalls[modelCalls.length - 1].body) : {};
    const modelText = JSON.stringify(lastModelBody.messages ?? []);
    const at = modelText.indexOf('[引用');
    ok(modelText.includes('[引用 · ') && modelText.includes('> ' + QUOTE_TEXT) &&
      modelText.includes(ASK_QUOTED), '只有发给模型时才拼 [引用] 框架并带上原文',
      at >= 0 ? modelText.slice(at, at + 220) : `未见 [引用，calls=${modelCalls.length} tail=${modelText.slice(-220)}`);

    // 真 SQLite 列证据（不是 API 变换后的假象）
    const db = new DatabaseSync(path.join(DATA, 'chat.db'));
    const row = db.prepare('SELECT content, quote FROM messages WHERE id = ?').get(quotedUser?.id ?? '');
    db.close();
    let dbQuote = null;
    try { dbQuote = row?.quote ? JSON.parse(row.quote) : null; } catch { /* ignore */ }
    ok(row?.content === ASK_QUOTED && dbQuote?.text === QUOTE_TEXT && dbQuote?.messageId === assistantId,
      'SQLite messages.quote 列真的存了结构化引用', String(row?.quote ?? '').slice(0, 160));

    // 重新生成：前端只重发干净正文，服务端要从已落库用户消息恢复引用
    const callsBeforeRegen = mock.seen.filter(s => s.url.includes('/v1/chat/completions')).length;
    const regenAssistant = [...quotedRows].reverse().find(r => r.role === 'assistant');
    await post(`${base}/api/chat`, {
      sessionId: sid, agentId, model: 'mock-chat-1',
      message: ASK_QUOTED, regenerate: true, replaceMessageId: regenAssistant?.id,
    }).then(r => r.text());
    const callsAfterRegen = mock.seen.filter(s => s.url.includes('/v1/chat/completions'));
    const regenModelText = callsAfterRegen.length > callsBeforeRegen
      ? JSON.stringify(JSON.parse(callsAfterRegen[callsAfterRegen.length - 1].body).messages ?? [])
      : '';
    ok(regenModelText.includes('[引用 · ') && regenModelText.includes('> ' + QUOTE_TEXT),
      '重新生成时从已落库用户消息恢复引用框架',
      regenModelText.slice(regenModelText.indexOf('[引用'), regenModelText.indexOf('[引用') + 120));

    // 重载后气泡回显 + 点击定位高亮原文
    await page.reload();
    await page.waitForSelector('[data-msg-quote]', { timeout: 15000 });
    const bubbleQuote = page.locator('[data-msg-quote]').last();
    ok(!!assistantId && (await bubbleQuote.getAttribute('data-msg-quote-message-id')) === assistantId,
      '重载后气泡引用头带原 messageId');
    const bubbleText = (await bubbleQuote.textContent()) ?? '';
    ok(bubbleText.includes(QUOTE_SOURCE) && bubbleText.includes(QUOTE_TEXT),
      '重载后气泡显示引用出处与原文');
    await bubbleQuote.click();
    await page.waitForTimeout(150);
    ok(await page.locator(`[data-message-id="${assistantId}"].tc-quote-hit`).count() === 1,
      '点击气泡引用头可定位并持续高亮原文');

    ok(errors.length === 0, '没有 console.error / pageerror', errors.slice(0, 3).join(' | ') || '0');
    await ctx.close();
  }
} finally {
  if (browser) await browser.close().catch(() => {});
  if (child) await stopServer(child, base);
  if (mock) mock.srv.close();
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
}

console.log(`\n=== ${total - failures.length}/${total} 通过 ===`);
if (failures.length) {
  console.log('失败：' + failures.join(' / '));
  process.exit(1);
}
