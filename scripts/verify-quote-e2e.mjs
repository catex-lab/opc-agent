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
 *   [2b] 多次引用：两条引用同时发送 → quotes 数组落库、模型输入两个 [引用] 块、
 *        重载后气泡两颗胶囊可分别精确回位
 *   [4] 重载页面后用户气泡渲染引用头，点击定位并持续高亮原文
 *   [3] 图片附件：上传内容寻址图片库 → messages.attachments 落库 → 重载后气泡缩略图
 *       （`<img src="/api/images/<hash>.png">` 真解码，正文不含 [附件] 段）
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
    await page.waitForTimeout(250);
    ok((await page.locator(`[data-message-id="${assistantId}"]`).getAttribute('data-quote-locate-tier')) === 'exact',
      '点击气泡引用头可精确命中原文（L1）');
    const hitMarks = page.locator(`[data-message-id="${assistantId}"] mark.tc-quote-mark`);
    ok(await hitMarks.count() >= 1, '命中句被高亮为 mark.tc-quote-mark');
    const hitText = ((await hitMarks.allTextContents()).join('')).replace(/\s+/g, ' ').trim();
    ok(hitText === QUOTE_TEXT, '高亮范围就是被引原句，不是整条消息', hitText);
    ok(await page.locator(`[data-message-id="${assistantId}"] [data-msg-header] mark.tc-quote-mark`).count() === 0,
      '消息头部未被高亮');
    ok(await page.locator('.tc-quote-hit').count() === 0, '旧的整条容器描边高亮类已退役');

    // ── [2b] 多次引用：两条引用同时发送 → quotes 数组落库 + 模型输入两个 [引用] 块 ──
    console.log('\n[2b] 多次引用：两条引用同时发送、落库与还原');
    // 注意：上一段流程里的「重新生成」已经把当时那条 REPLY_SECOND 助手消息顶掉换新 id，
    // 这里必须重新拉一次消息列表取**当前**那条 REPLY_SECOND 助手消息作为第二个引用来源。
    const freshRows = await waitForMessages(base, sid, rows =>
      rows.some(r => r.role === 'assistant' && String(r.content ?? '').includes(REPLY_SECOND)));
    const secondAssistant = freshRows.find(
      r => r.role === 'assistant' && String(r.content ?? '').includes(REPLY_SECOND)
    );
    ok(!!secondAssistant?.id, '第二条助手回复已落库（作为第二个引用来源）', secondAssistant?.id ?? '未找到');
    await page.evaluate(detail =>
      window.dispatchEvent(new CustomEvent('opc:composer-quote', { detail })),
      { text: REPLY_FIRST, source: QUOTE_SOURCE, messageId: assistantId });
    await page.evaluate(detail =>
      window.dispatchEvent(new CustomEvent('opc:composer-quote', { detail })),
      { text: REPLY_SECOND, source: QUOTE_SOURCE, messageId: secondAssistant?.id });
    await page.waitForTimeout(250);
    ok(await page.locator('[data-composer-quote]').count() === 2, '输入区保留两条引用胶囊（不互相覆盖）');
    await page.locator('[data-composer-input]').fill('请对照这两段');
    await page.locator('[data-composer-send]').click();
    const multiRows = await waitForMessages(base, sid, rows =>
      rows.some(r => r.role === 'user' && Array.isArray(r.quotes) && r.quotes.length === 2) &&
      rows.some(r => r.role === 'assistant'));
    const multiUser = multiRows.find(r => r.role === 'user' && Array.isArray(r.quotes) && r.quotes.length === 2);
    ok(!!multiUser, '带两条引用的用户消息已落库并可由 API 读回', multiUser?.id ?? '未找到');
    ok(multiUser?.content === '请对照这两段', '多条引用时落库正文同样干净');
    ok(multiUser?.quotes?.[0]?.text === REPLY_FIRST && multiUser?.quotes?.[1]?.text === REPLY_SECOND,
      'quotes 数组按添加顺序带两条原文', JSON.stringify(multiUser?.quotes));
    ok(multiUser?.quote?.text === REPLY_FIRST, 'quote 字段保留首条兼容');

    const multiChat = chatBodies[chatBodies.length - 1];
    ok(Array.isArray(multiChat?.quotes) && multiChat.quotes.length === 2 &&
      multiChat.quotes[0].text === REPLY_FIRST && multiChat.quotes[1].text === REPLY_SECOND,
      '浏览器发出的 /api/chat 带 quotes 数组');
    // 等这一轮的模型调用真的发生（waitForMessages 只保证 user 行落库，模型侧可能还在跑）
    let multiModelCall = null;
    {
      const deadline = Date.now() + 25000;
      while (Date.now() < deadline) {
        multiModelCall = [...mock.seen]
          .reverse()
          .find(s => s.url.includes('/v1/chat/completions') && (s.body ?? '').includes('请对照这两段'));
        if (multiModelCall) break;
        await new Promise(r => setTimeout(r, 300));
      }
    }
    ok(!!multiModelCall, '这一轮的模型调用带上了两条引用的输入');
    const multiModelText = multiModelCall
      ? JSON.stringify(JSON.parse(multiModelCall.body).messages ?? [])
      : '';
    const refBlockCount = (multiModelText.match(/\[引用 · /g) ?? []).length;
    ok(refBlockCount >= 2 && multiModelText.includes('> ' + REPLY_FIRST) &&
      multiModelText.includes('> ' + REPLY_SECOND) &&
      multiModelText.indexOf('[引用') < multiModelText.indexOf('请对照这两段'),
      '模型输入按顺序拼了两个 [引用] 块再接正文', `引用块数=${refBlockCount}`);

    // 真 SQLite 列证据：quotes 权威列 + quote 兼容列
    const dbMulti = new DatabaseSync(path.join(DATA, 'chat.db'));
    const rowMulti = dbMulti.prepare('SELECT quote, quotes FROM messages WHERE id = ?').get(multiUser?.id ?? '');
    dbMulti.close();
    let dbQuotesArr = null;
    try { dbQuotesArr = rowMulti?.quotes ? JSON.parse(rowMulti.quotes) : null; } catch { /* ignore */ }
    let dbQuoteFirst = null;
    try { dbQuoteFirst = rowMulti?.quote ? JSON.parse(rowMulti.quote) : null; } catch { /* ignore */ }
    ok(Array.isArray(dbQuotesArr) && dbQuotesArr.length === 2 && dbQuotesArr[1]?.text === REPLY_SECOND,
      'SQLite messages.quotes 列真的存了引用数组', String(rowMulti?.quotes ?? '').slice(0, 160));
    ok(dbQuoteFirst?.text === REPLY_FIRST, 'SQLite messages.quote 兼容列同步首条');

    // 等这一轮的助手回复也落库，再重载（否则重载后页面上还没有第二条助手消息可定位）
    await waitForMessages(base, sid, rows => {
      const idxUser = rows.findIndex(r => r.id === multiUser?.id);
      return idxUser >= 0 && rows.slice(idxUser + 1).some(r => r.role === 'assistant');
    });

    // 重载后气泡还原两颗引用胶囊，点第二颗精确定位第二条原文
    await page.reload();
    await page.waitForSelector('[data-msg-quote]', { timeout: 15000 });
    ok(await page.locator('[data-msg-quote]').count() === 3, '重载后历史气泡共 3 颗引用胶囊（1 + 2）');
    const multiChips = page.locator(`[data-message-id="${multiUser?.id}"] [data-msg-quote]`);
    ok(await multiChips.count() === 2, '这条用户气泡渲染两颗引用胶囊');
    ok((await multiChips.nth(1).getAttribute('data-msg-quote-message-id')) === secondAssistant?.id,
      '第二颗胶囊带第二条消息的 messageId');
    await multiChips.nth(1).click();
    await page.waitForTimeout(300);
    ok((await page.locator(`[data-message-id="${secondAssistant?.id}"]`).getAttribute('data-quote-locate-tier')) === 'exact',
      '点第二颗胶囊精确定位第二条原文（L1）');
    const secondMarks = page.locator(`[data-message-id="${secondAssistant?.id}"] mark.tc-quote-mark`);
    const secondMarkText = ((await secondMarks.allTextContents()).join('')).replace(/\s+/g, ' ').trim();
    ok(secondMarkText === REPLY_SECOND, '高亮范围就是第二条被引原句', secondMarkText);

    // ── [3] 图片附件：上传 → 结构化落库 → 重载后气泡缩略图 ──────────
    console.log('\n[3] 图片附件缩略图：上传 → 落库 → 重载还原');
    // 1×1 透明 PNG（手写字节，不依赖任何本地图片文件）
    const pngBytes = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64'
    );
    const uploadRes = await fetch(`${base}/api/attachments/image`, {
      method: 'POST',
      headers: { 'Content-Type': 'image/png' },
      body: pngBytes,
    });
    const uploadBody = await j(uploadRes);
    ok(uploadRes.status === 200 && /^[a-f0-9]{16,64}\.png$/.test(String(uploadBody.file ?? '')),
      '图片上传返回内容寻址文件名', `${uploadRes.status} ${JSON.stringify(uploadBody)}`);
    const servedRes = await fetch(`${base}/api/images/${uploadBody.file}`);
    const servedBuf = Buffer.from(await servedRes.arrayBuffer());
    ok(servedRes.status === 200 && servedBuf.equals(pngBytes),
      'GET /api/images/<file> 原样返回图片字节（服务端供图）',
      `${servedRes.status} ${servedBuf.length}B`);
    const notImage = await fetch(`${base}/api/attachments/image`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: 'not an image',
    });
    ok(notImage.status === 400 || notImage.status === 415,
      '非图片 Content-Type 被拒（400/415，不静默写盘）', String(notImage.status));
    const emptyImg = await fetch(`${base}/api/attachments/image`, {
      method: 'POST',
      headers: { 'Content-Type': 'image/png' },
      body: Buffer.alloc(0),
    });
    ok(emptyImg.status === 400, '空图片内容返回 400', String(emptyImg.status));

    const pngPath = path.join(TMP, 'shot-e2e.png');
    fs.writeFileSync(pngPath, pngBytes);
    const beforeImgSend = (await j(await fetch(`${base}/api/sessions/${sid}`))).messages?.length ?? 0;
    await page.locator('[data-attach-input="file"]').setInputFiles(pngPath);
    await page.waitForSelector('[data-attachment-kind="image"]', { timeout: 5000 });
    await page.locator('[data-composer-input]').fill('看这张图');
    await page.locator('[data-composer-send]').click();
    const imgRows = await waitForMessages(base, sid, rows =>
      rows.length >= beforeImgSend + 2 &&
      rows.some(r => r.role === 'user' && Array.isArray(r.attachments) && r.attachments.some(a => a.file)) &&
      rows[rows.length - 1]?.role === 'assistant');
    const imgUser = imgRows.find(
      r => r.role === 'user' && Array.isArray(r.attachments) && r.attachments.some(a => a.file)
    );
    ok(!!imgUser, '带图片的用户消息已落库并可由 API 读回', imgUser?.id ?? '未找到');
    const imgAtt = imgUser?.attachments?.find(a => a.file);
    ok(imgAtt?.kind === 'image' && imgAtt?.name === 'shot-e2e.png' && imgAtt?.file === uploadBody.file,
      '结构化附件带 kind/name/file，且 file 与上传的内容寻址名一致（同字节同哈希）',
      JSON.stringify(imgAtt ?? {}));
    ok(String(imgUser?.content ?? '').includes('[附件]') && String(imgUser?.content ?? '').includes('看这张图'),
      '正文仍保留 [附件] 段（落库协议不变）', String(imgUser?.content ?? '').slice(0, 120));

    const db2 = new DatabaseSync(path.join(DATA, 'chat.db'));
    const row2 = db2.prepare('SELECT content, attachments FROM messages WHERE id = ?').get(imgUser?.id ?? '');
    db2.close();
    let dbAtt = null;
    try { dbAtt = row2?.attachments ? JSON.parse(row2.attachments) : null; } catch { /* ignore */ }
    ok(Array.isArray(dbAtt) && dbAtt[0]?.file === uploadBody.file,
      'SQLite messages.attachments 列真的存了结构化附件',
      String(row2?.attachments ?? '').slice(0, 160));

    await page.reload();
    await page.waitForSelector('[data-msg-attachment-kind="image"]', { timeout: 15000 });
    const imgChip = page.locator('[data-msg-attachment-kind="image"]').last();
    const thumb = imgChip.locator('img');
    ok((await thumb.count()) === 1, '重载后图片附件胶囊里有缩略图 img');
    const thumbSrc = await thumb.getAttribute('src');
    ok(thumbSrc === `/api/images/${uploadBody.file}`,
      '缩略图指向服务端内容寻址图（刷新后不依赖本机临时文件）', String(thumbSrc));
    await page.waitForFunction(
      () => {
        const imgs = Array.from(document.querySelectorAll('[data-msg-attachment-kind="image"] img'));
        const el = imgs[imgs.length - 1];
        return !!el && el.complete && el.naturalWidth > 0;
      },
      null,
      { timeout: 8000 }
    ).catch(() => {});
    const decoded = await thumb.evaluate(el => el.complete && el.naturalWidth > 0);
    ok(decoded, '缩略图真的解码成功（naturalWidth > 0）');
    const lastBubbleText = (await page.locator('.tc-bubble-user').last().textContent()) ?? '';
    ok(lastBubbleText.includes('看这张图') && !lastBubbleText.includes('[附件]'),
      '气泡正文不含 [附件] 段（已还原成胶囊）', lastBubbleText.slice(0, 120));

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
