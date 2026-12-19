/**
 * 流式正文展示节拍 —— **浏览器行为闸门**（2026-12-19）。
 *
 * 为什么不是纯函数断言：`verify:smooth-text` 已经证明了节拍器数学性质，
 * 但用户看到的是「页面上一帧一帧长出来的字」。本闸门用真实构建产物 + 假 SSE
 * 服务端，按帧采样 `[data-answer-markdown]` 的 `data-revealed`，直接量：
 *
 *   [1] 整段到达（一次性 block_open 全文）：必须**逐帧展开**（不是一帧弹出），
 *       且有限时长内（≤ MAX_SNAPSHOT_MS + 余量）收敛到全文。
 *   [2] 空块 + 稍后整段补丁（block_patch 全文）：同样逐帧展开
 *       —— 守 `fresh` 判定（旧实现按「块 id 见过」判，这种通道会整段闪现）。
 *   [3] 慢速增量（每 120ms 两个字）：单调递增、不倒退、最终等于全文。
 *   [4] 同一批突发 640 字（80 条 delta 同一 tick 到达）：不出现「单帧跳几百字」。
 *   [5] 停止：点停止后 300ms 内揭示停住，之后不再长字。
 *   [6] 历史消息：打开即全文（data-revealed == 全文长度，streaming=0），不重播。
 *   [7] 字素安全：代码块里的 emoji 代理对 / 组合字符不被切成半截。
 *
 * 运行：node scripts/verify-stream-pacing.mjs
 * 反向探针：`--probe=no-snap-spread`（把大块展开时长退回 340ms 旧逻辑）必须变红。
 */
import { createServer } from 'node:http';
import { readFile, mkdir } from 'node:fs/promises';
import { join, extname } from 'node:path';
import { chromium } from 'playwright-core';
import { resolveChromePath } from './lib/chrome.mjs';

const ROOT = process.cwd();
const DIST = join(ROOT, 'dist');
const OUT = join(ROOT, '.render-check', 'stream-pacing');
const CHROME = resolveChromePath();
const PROBE = (process.argv.find(a => a.startsWith('--probe=')) || '').slice('--probe='.length);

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

/* ── 夹具文本 ─────────────────────────────────────────────────────────── */
const SNAP_TEXT =
  '这是一段一次性到达的整段正文。' +
  '流式展示应当在有限时长内自然展开，而不是在同一帧里整块弹出。'.repeat(6) +
  '\n\n```js\nconst emoji = "😀🚀";\nconsole.log(emoji);\n```\n\n' +
  '- 第一项 e\u0301 组合字符\n- 第二项 𝕏 数学符号\n' +
  '结尾段落。'.repeat(20);

const SLOW_CHUNKS = Array.from({ length: 12 }, (_, i) => `第${i + 1}段。`);
const BURST_CHUNKS = Array.from({ length: 80 }, (_, i) => `批${String(i).padStart(2, '0')}段。`);
const BURST_TEXT = '开头。' + BURST_CHUNKS.join('');
const STOP_CHUNKS = Array.from({ length: 120 }, (_, i) => `停${i}。`);

const AGENTS = [
  {
    id: 'a1', name: 'AgentA', vendor: 'v', kind: 'sdk', icon: 'workbuddy', color: '#0EC8A9',
    description: 'x', capabilities: ['chat'], status: { availability: 'ready', version: '1' },
  },
];
const MODELS = [{ modelId: 'm1', name: 'Auto', providerName: 'P', multiplier: '0.00x', tag: '免费' }];
const SESSIONS = [
  { id: 's-snap', title: '整段', agent_id: 'a1', model: 'm1', kind: 'chat', project_id: null, cwd: '', created_at: new Date().toISOString() },
  { id: 's-patch', title: '空块补丁', agent_id: 'a1', model: 'm1', kind: 'chat', project_id: null, cwd: '', created_at: new Date().toISOString() },
  { id: 's-slow', title: '慢流', agent_id: 'a1', model: 'm1', kind: 'chat', project_id: null, cwd: '', created_at: new Date().toISOString() },
  { id: 's-burst', title: '突发', agent_id: 'a1', model: 'm1', kind: 'chat', project_id: null, cwd: '', created_at: new Date().toISOString() },
  { id: 's-stop', title: '停止', agent_id: 'a1', model: 'm1', kind: 'chat', project_id: null, cwd: '', created_at: new Date().toISOString() },
  { id: 's-hist', title: '历史', agent_id: 'a1', model: 'm1', kind: 'chat', project_id: null, cwd: '', created_at: new Date().toISOString() },
];

const seen = { chat: [], stops: [], modes: [] };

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
      const sid = p.sessionId || '(none)';
      seen.chat.push({ sid, at: Date.now() });
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      const send = o => { try { res.write(`data: ${JSON.stringify(o)}\n\n`); } catch { /* closed */ } };
      const runId = `run-${sid}-${seen.chat.length}`;
      const mid = `msg-${sid}-${seen.chat.length}`;
      let seq = 1;
      const ev = o => send({ ...o, runId, seq: seq++ });
      ev({ type: 'run_start', sessionId: sid, messageId: mid, agentId: 'a1', model: 'm1' });
      const close = () => {
        ev({ type: 'block_close', blockId: 'b1', state: 'done' });
        ev({ type: 'run_end', status: 'ok', durationMs: 50 });
        try { res.end(); } catch { /* closed */ }
      };

      if (sid === 's-snap') {
        // 一次性通道：250ms 后 block_open 直接带 900+ 字全文
        const t = setTimeout(() => {
          ev({ type: 'block_open', block: { id: 'b1', type: 'text', text: SNAP_TEXT, state: 'streaming' } });
          close();
        }, 250);
        req.on('close', () => clearTimeout(t));
        return;
      }
      if (sid === 's-patch') {
        // 先开空块，250ms 后 block_patch 一次补上全文
        ev({ type: 'block_open', block: { id: 'b1', type: 'text', text: '', state: 'streaming' } });
        const t = setTimeout(() => {
          ev({ type: 'block_patch', blockId: 'b1', patch: { text: SNAP_TEXT } });
          close();
        }, 250);
        req.on('close', () => clearTimeout(t));
        return;
      }
      if (sid === 's-slow') {
        ev({ type: 'block_open', block: { id: 'b1', type: 'text', text: '开头。', state: 'streaming' } });
        let i = 0;
        const t = setInterval(() => {
          if (i >= SLOW_CHUNKS.length) { clearInterval(t); close(); return; }
          ev({ type: 'block_delta', blockId: 'b1', channel: 'text', delta: SLOW_CHUNKS[i++] });
        }, 120);
        req.on('close', () => clearInterval(t));
        return;
      }
      if (sid === 's-burst') {
        ev({ type: 'block_open', block: { id: 'b1', type: 'text', text: '开头。', state: 'streaming' } });
        const t = setTimeout(() => {
          // 同一 tick 连写 80 条 delta（模拟一批到达 / 网络包合并）
          for (const c of BURST_CHUNKS) ev({ type: 'block_delta', blockId: 'b1', channel: 'text', delta: c });
          close();
        }, 200);
        req.on('close', () => clearTimeout(t));
        return;
      }
      if (sid === 's-stop') {
        ev({ type: 'block_open', block: { id: 'b1', type: 'text', text: '开头。', state: 'streaming' } });
        let i = 0;
        const t = setInterval(() => {
          if (res.writableEnded) return clearInterval(t);
          if (i < STOP_CHUNKS.length) ev({ type: 'block_delta', blockId: 'b1', channel: 'text', delta: STOP_CHUNKS[i++] });
        }, 100);
        req.on('close', () => clearInterval(t));
        return;
      }
      close();
      return;
    }
    const m = path.match(/^\/api\/runs\/([^/]+)\/stop$/);
    if (m) {
      seen.stops.push(m[1]);
      return json({ stopped: true });
    }
    if (path === '/api/runs/active') return json({ runs: [] });
    if (path === '/api/agents/custom') return json({ agents: [] });
    if (path === '/api/agent-credentials') return json({ credentials: [] });
    if (path.startsWith('/api/agents')) return json({ agents: AGENTS });
    if (path.startsWith('/api/memory')) return json({ core: '', user: '', skills: [], budget: { used: 0, limit: 800 } });
    if (path.startsWith('/api/permission-rules')) return json({ rules: [] });
    if (path.startsWith('/api/models')) return json({ models: MODELS });
    if (path.startsWith('/api/user-profile')) return json({ nickname: '', avatar: '' });
    if (path.startsWith('/api/projects')) return json({ projects: [] });
    if (path.startsWith('/api/check-login')) return json({ isLoggedIn: false, envConfigured: false, cliConfigured: false, envVars: {} });
    const one = path.match(/^\/api\/sessions\/([^/]+)$/);
    if (one) {
      const sid = one[1];
      const msgs = sid === 's-hist'
        ? [{
            id: 'm-hist', session_id: sid, role: 'assistant', content: SNAP_TEXT,
            blocks: [{ id: 'b-hist', type: 'text', text: SNAP_TEXT, state: 'done' }],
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

/** 每帧采样最后一个正文容器的 data-revealed / streaming */
const SAMPLER = () => {
  window.__samples = [];
  window.__t0 = performance.now();
  window.__elIds = new WeakMap();
  window.__elSeq = 0;
  const tick = () => {
    const els = document.querySelectorAll('[data-answer-markdown]');
    const el = els[els.length - 1];
    if (el) {
      let id = window.__elIds.get(el);
      if (!id) { id = ++window.__elSeq; window.__elIds.set(el, id); }
      const v = Number(el.getAttribute('data-revealed') || '-1');
      const s = el.getAttribute('data-answer-streaming') || '?';
      const arr = window.__samples;
      const last = arr[arr.length - 1];
      if (!last || last.v !== v || last.s !== s || last.e !== id) {
        arr.push({ t: Math.round(performance.now() - window.__t0), v, s, e: id });
      }
    }
    window.__raf = requestAnimationFrame(tick);
  };
  window.__raf = requestAnimationFrame(tick);
};

async function openSession(sid) {
  const page = await ctx.newPage();
  await page.goto(`${base}/chat/${sid}`, { waitUntil: 'domcontentloaded' });
  await page.locator('[data-composer-input]').first().waitFor({ timeout: 25000 });
  await page.waitForTimeout(600);
  return page;
}

async function sendAndCollect(page, text, waitMs) {
  await page.evaluate(SAMPLER);
  await page.locator('[data-composer-input]').first().fill(text);
  await page.locator('[data-composer-send], [data-composer-stop]').last().click({ timeout: 8000 });
  await page.waitForTimeout(waitMs);
  return page.evaluate(() => window.__samples.slice());
}

function summarize(samples) {
  const vals = samples.map(s => s.v).filter(v => v >= 0);
  const firstPos = samples.find(s => s.v > 0);
  const last = samples[samples.length - 1];
  let maxStep = 0;
  for (let i = 1; i < vals.length; i++) maxStep = Math.max(maxStep, vals[i] - vals[i - 1]);
  return { vals, firstPos, last, maxStep, distinct: new Set(vals).size };
}

/* ══════════ [1] 整段到达：逐帧展开 ══════════ */
console.log('\n[1] 整段到达（block_open 带全文）逐帧展开，不一帧弹出');
{
  const page = await openSession('s-snap');
  const samples = await sendAndCollect(page, '整段测试', 3000);
  const sum = summarize(samples);
  ok(sum.vals.length > 0, '页面渲染出了正文（data-revealed 有值）', `${sum.vals.length} 个采样`);
  ok(sum.distinct >= 8, '揭示长度经过多个中间值（不是 0→全文 一帧）', `distinct=${sum.distinct} maxStep=${sum.maxStep}`);
  ok(sum.maxStep < 300, '单帧最大推进 < 300 字（整段 900+ 字不会整块弹出）', String(sum.maxStep));
  const span = sum.last && sum.firstPos ? sum.last.t - sum.firstPos.t : 0;
  ok(span >= 400, '展开时长 ≥ 400ms（自然展开，不是瞬补）', `${span}ms`);
  ok(span <= 1800, '展开时长 ≤ 1800ms（有限时长，不慢放）', `${span}ms`);
  ok(sum.last && sum.last.v === SNAP_TEXT.length, '最终收敛到全文', `${sum.last?.v}/${SNAP_TEXT.length}`);
  await page.screenshot({ path: join(OUT, 'snapshot.png') }).catch(() => {});
  await page.close();
}

/* ══════════ [2] 空块 + 整段补丁：fresh 判定 ══════════ */
console.log('\n[2] 空 text 块 + 稍后 block_patch 全文：同样逐帧展开（fresh 不丢）');
{
  const page = await openSession('s-patch');
  const samples = await sendAndCollect(page, '补丁测试', 3000);
  const sum = summarize(samples);
  ok(sum.vals.length > 0, '页面渲染出了正文');
  ok(sum.distinct >= 8, '揭示长度经过多个中间值', `distinct=${sum.distinct} maxStep=${sum.maxStep}`);
  ok(sum.maxStep < 300, '单帧最大推进 < 300 字', String(sum.maxStep));
  ok(sum.last && sum.last.v === SNAP_TEXT.length, '最终收敛到全文', `${sum.last?.v}/${SNAP_TEXT.length}`);
  await page.close();
}

/* ══════════ [3] 慢速增量 ══════════ */
console.log('\n[3] 慢速增量（每 120ms 两个字）：单调、不倒退、最终到全文');
{
  const page = await openSession('s-slow');
  const samples = await sendAndCollect(page, '慢流测试', 3200);
  const sum = summarize(samples);
  const full = '开头。' + SLOW_CHUNKS.join('');
  let backwards = 0;
  for (let i = 1; i < sum.vals.length; i++) if (sum.vals[i] < sum.vals[i - 1]) backwards++;
  ok(sum.vals.length > 0, '页面渲染出了正文');
  ok(backwards === 0, '揭示长度从不倒退', String(backwards));
  ok(sum.distinct >= 10, '随增量多次推进', `distinct=${sum.distinct}`);
  ok(sum.last && sum.last.v === full.length, '最终等于全文', `${sum.last?.v}/${full.length}`);
  await page.close();
}

/* ══════════ [4] 同 tick 突发 640 字 ══════════ */
console.log('\n[4] 同 tick 突发 640 字：不出现单帧跳几百字');
{
  const page = await openSession('s-burst');
  const samples = await sendAndCollect(page, '突发测试', 3000);
  const sum = summarize(samples);
  if (process.env.DEBUG_PACING) console.log('  samples:', JSON.stringify(samples.slice(0, 8)));
  let backwards = 0;
  for (let i = 1; i < sum.vals.length; i++) if (sum.vals[i] < sum.vals[i - 1]) backwards++;
  ok(sum.vals.length > 0, '页面渲染出了正文');
  ok(backwards === 0, '揭示长度从不倒退（收尾首帧 p 不得为负）', String(backwards));
  ok(sum.maxStep < 300, '单帧最大推进 < 300 字（旧逻辑会一帧跳 520 字）', String(sum.maxStep));
  ok(sum.distinct >= 6, '经过多个中间值', `distinct=${sum.distinct}`);
  ok(sum.last && sum.last.v === BURST_TEXT.length, '最终等于全文', `${sum.last?.v}/${BURST_TEXT.length}`);
  await page.close();
}

/* ══════════ [5] 停止后不再吐字 ══════════ */
console.log('\n[5] 停止：点停止后揭示停住，不再长字');
{
  const page = await openSession('s-stop');
  await page.evaluate(SAMPLER);
  await page.locator('[data-composer-input]').first().fill('停止测试');
  await page.locator('[data-composer-send]').last().click({ timeout: 8000 });
  await page.waitForTimeout(1400);
  await page.locator('[data-composer-stop]').last().click({ timeout: 4000 });
  await page.waitForTimeout(400);
  const atStop = await page.evaluate(() => {
    const els = document.querySelectorAll('[data-answer-markdown]');
    const el = els[els.length - 1];
    return el ? Number(el.getAttribute('data-revealed')) : -1;
  });
  await page.waitForTimeout(1200);
  const after = await page.evaluate(() => {
    const els = document.querySelectorAll('[data-answer-markdown]');
    const el = els[els.length - 1];
    return el ? Number(el.getAttribute('data-revealed')) : -1;
  });
  ok(seen.stops.length >= 1, '停止请求发到了服务端（/api/runs/:id/stop）', `stops=${seen.stops.length}`);
  ok(atStop > 0, '停止前已有正文', String(atStop));
  ok(after === atStop, '停止 400ms 后揭示长度不再变化（不再继续吐字）', `${atStop} → ${after}`);
  await page.close();
}

/* ══════════ [6] 历史消息直接展示 ══════════ */
console.log('\n[6] 历史消息打开即全文，不重播');
{
  const page = await openSession('s-hist');
  await page.evaluate(SAMPLER);
  await page.waitForTimeout(800);
  const samples = await page.evaluate(() => window.__samples.slice());
  const sum = summarize(samples);
  ok(sum.vals.length > 0, '历史正文渲染出来了');
  ok(sum.vals[0] === SNAP_TEXT.length, '首帧即全文（没有从 0 开始重播）', `${sum.vals[0]}/${SNAP_TEXT.length}`);
  ok(samples.every(s => s.s === '0'), 'data-answer-streaming 始终为 0', JSON.stringify([...new Set(samples.map(s => s.s))]));
  await page.close();
}

/* ══════════ [7] 字素安全：不切半个代理对 / 组合字符 ══════════ */
console.log('\n[7] 字素安全：采样到的每个揭示长度都不切在代理对 / 组合字符中间');
{
  const page = await openSession('s-snap');
  const samples = await sendAndCollect(page, '字素测试', 3000);
  const sum = summarize(samples);
  let bad = 0;
  const badAt = [];
  for (const v of sum.vals) {
    if (v <= 0 || v >= SNAP_TEXT.length) continue;
    const prev = SNAP_TEXT.charCodeAt(v - 1);
    const cur = SNAP_TEXT.charCodeAt(v);
    // 切在高代理之后、低代理之前 = 半个 emoji
    if (prev >= 0xd800 && prev <= 0xdbff && cur >= 0xdc00 && cur <= 0xdfff) { bad++; badAt.push(v); }
    // 切在组合重音符之前 = 组合字符单独成帧
    if (cur >= 0x0300 && cur <= 0x036f) { bad++; badAt.push(v); }
  }
  ok(sum.vals.length > 0, '页面渲染出了正文');
  ok(bad === 0, '没有任何一帧切在代理对 / 组合字符中间', bad ? `bad=${bad} at ${badAt.slice(0, 5)}` : '0');
  ok(sum.last && sum.last.v === SNAP_TEXT.length, '最终收敛到全文（emoji 文本没被截短）', `${sum.last?.v}/${SNAP_TEXT.length}`);
  await page.close();
}

if (PROBE === 'no-snap-spread') {
  // 反向探针：这里什么都不改，只提示调用方应已把源码改坏再构建 —— 见脚本头注释
  console.log('\n（反向探针模式：若上面 [1]/[4] 仍全绿，说明探针无效）');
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
