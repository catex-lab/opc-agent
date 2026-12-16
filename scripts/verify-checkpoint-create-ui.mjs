/**
 * C4 补口：UI「打检查点」闸门（2026-11-30）。
 *
 * ## 守的是什么
 *
 * `POST /api/sessions/:id/checkpoints` 一直存在，但前端没有任何入口 ——
 * 用户永远看不到「检查点」卡片，也就无从点「回到这一步」。
 * 本闸门必须在浏览器里证明：
 *   1. 绑定工作目录的单聊有按钮，按钮是真实鼠标可命中的；
 *   2. 点一下真的发了 checkpoints 请求，且请求带非空 label；
 *   3. 成功后消息区出现检查点卡片和回滚按钮；
 *   4. 群聊 / 没绑工作目录不显示按钮（不是摆一个点了没用的控件）；
 *   5. 服务端拒绝时把人话原因给用户，不假装成功、不画假卡片。
 *
 * 运行：node scripts/verify-checkpoint-create-ui.mjs（需先 npm run build）
 */
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { chromium } from 'playwright-core';
import { gotoReady } from './lib/goto-ready.mjs';
import { resolveChromePath } from './lib/chrome.mjs';

const ROOT = process.cwd();
const DIST = join(ROOT, 'dist');
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json',
};
const NOW = new Date().toISOString();
const CWD = mkdtempSync(join(tmpdir(), 'opc-checkpoint-ui-'));

let total = 0;
const failures = [];
function ok(cond, label, detail = '') {
  total++;
  const line = `  ${cond ? '✓' : '✗'} ${label}${detail ? ` — ${detail}` : ''}`;
  console.log(line);
  if (!cond) failures.push(label);
}
function eq(actual, expected, label) {
  ok(JSON.stringify(actual) === JSON.stringify(expected), label,
    `实际 ${JSON.stringify(actual)} / 期望 ${JSON.stringify(expected)}`);
}

const stripComments = s => String(s ?? '')
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/(^|[^:])\/\/.*$/gm, '$1');

console.log('\n[A] 静态契约：入口与后端端点都接上');
{
  const header = stripComments(await readFile(join(ROOT, 'src/components/ChatHeader.tsx'), 'utf8'));
  // 批次 3.2 起 App 逻辑在 src/hooks/useAppState.ts —— 读应用根层全域视图。
  const app = stripComments(
    (await readFile(join(ROOT, 'src/App.tsx'), 'utf8')) +
      '\n' +
      (await readFile(join(ROOT, 'src/hooks/useAppState.ts'), 'utf8'))
  );
  ok(/data-create-checkpoint/.test(header), 'A-1 头部有稳定锚点 data-create-checkpoint');
  ok(/onCreateCheckpoint/.test(header) && /onCreateCheckpoint/.test(app),
    'A-2 头部与 App 双向接线');
  ok(/\/api\/sessions\/\$\{[^}]+\}\/checkpoints/.test(app),
    'A-3 App 调的是既有 checkpoints 端点，不是新造一套');
}

const AGENTS = [{
  id: 'workbuddy', name: 'WorkBuddy', vendor: '腾讯', kind: 'sdk', sdkProvider: 'other',
  icon: 'workbuddy', color: '#0EC8A9', description: 'x', capabilities: ['chat'],
  status: { availability: 'ready', version: '2' },
}];
const MODELS = [{ modelId: 'm1', name: 'Hy4', providerName: 'Tencent', billing: { multiplier: 1 } }];
const SESSIONS = [
  { id: 's1', title: '带目录', agent_id: 'workbuddy', model: 'm1', kind: 'direct', cwd: CWD, created_at: NOW },
  { id: 's2', title: '无目录', agent_id: 'workbuddy', model: 'm1', kind: 'direct', cwd: null, created_at: NOW },
  { id: 'g1', title: '群聊', agent_id: null, model: null, kind: 'group', agent_ids: '["workbuddy"]', orchestration: 'relay', created_at: NOW },
];
const assistant = (id, sid) => ({
  id, session_id: sid, role: 'assistant', content: '已完成', blocks: [],
  isStreaming: false, created_at: NOW,
});
const CHECKPOINT_BLOCK = {
  id: 'cp-1', type: 'capability', kind: 'checkpoint',
  data: { id: 'cp-1', ref: 'refs/opc/checkpoints/s1/1', commit: 'abc123', label: '手动检查点', supported: true, createdAt: NOW },
};

let created = false;
let failNext = false;
const posts = [];

const server = createServer(async (req, res) => {
  const p = decodeURIComponent((req.url || '/').split('?')[0]);
  let file = join(DIST, p === '/' ? 'index.html' : p);
  let body;
  try { body = await readFile(file); } catch {
    file = join(DIST, 'index.html');
    body = await readFile(file);
  }
  res.writeHead(200, { 'Content-Type': MIME[extname(file)] || 'application/octet-stream' });
  res.end(body);
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({ executablePath: resolveChromePath(), headless: true });

async function open(sessionId) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await ctx.addInitScript(() => { window.__OPC_PREFS__ = {}; });
  await ctx.route('**/api/**', async route => {
    const req = route.request();
    const url = req.url();
    const json = o => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(o) });
    if (url.includes('/api/runs/active')) return json({ runs: [] });
    if (url.includes('/api/agents/probe') || /\/api\/agents(\?|$)/.test(url)) return json({ agents: AGENTS });
    if (url.includes('/api/models')) return json({ models: MODELS });
    if (url.includes('/api/verify/commands')) return json({ cwd: null, projectTypes: [], commands: [], notes: [] });
    if (url.includes('/api/verify/results')) return json({ verifications: [] });
    if (url.includes('/api/files/evidence')) return json({ cwd: null, items: [], summary: { total: 0, landed: 0, notLanded: 0, other: 0, alarm: null } });
    if (url.includes('/api/preferences')) return json({});
    if (/\/api\/sessions\/[^/]+\/checkpoints$/.test(url) && req.method() === 'POST') {
      let payload = null;
      try { payload = req.postDataJSON(); } catch { /* 空 body 也让它走到断言 */ }
      posts.push(payload);
      if (failNext) {
        return route.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ error: '不是 git 工作树，无法创建检查点' }) });
      }
      created = true;
      return json({ success: true, ref: CHECKPOINT_BLOCK.data.ref, commit: 'abc123', messageId: 'a1', blockId: 'cp-1' });
    }
    if (/\/api\/sessions\/[^/]+$/.test(url)) {
      const id = url.split('/api/sessions/')[1].split('?')[0];
      const msgs = [assistant('a1', id)].map(m =>
        id === 's1' && created ? { ...m, blocks: [CHECKPOINT_BLOCK] } : m);
      return json({
        session: SESSIONS.find(s => s.id === id) ?? SESSIONS[0],
        project: null, messages: msgs, dangling: null,
      });
    }
    if (/\/api\/sessions/.test(url)) return json({ sessions: SESSIONS });
    return json({});
  });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(String(e.message)));
  await gotoReady(page, `${base}/chat/${sessionId}`);
  await page.waitForSelector('[data-msg-list]', { timeout: 15000 });
  return { ctx, page, errors };
}

console.log('\n[B] 真实点击：带目录单聊能打检查点');
{
  created = false; failNext = false; posts.length = 0;
  const h = await open('s1');
  const btn = h.page.locator('[data-create-checkpoint]');
  eq(await btn.count(), 1, 'B-1 带目录单聊有按钮');
  const box = await btn.count() ? await btn.first().boundingBox() : null;
  ok(Boolean(box) && box.height > 0, 'B-2 按钮有真实几何');
  if (box) {
    const x = box.x + box.width / 2, y = box.y + box.height / 2;
    const hit = await h.page.evaluate(([px, py]) => {
      const el = document.elementFromPoint(px, py);
      return Boolean(el && el.closest('[data-create-checkpoint]'));
    }, [x, y]);
    ok(hit, 'B-3 按钮中心点能被真实鼠标命中（elementFromPoint 自证）');
    await h.page.mouse.click(x, y);
    await h.page.waitForTimeout(500);
    eq(posts.length, 1, 'B-4 真实点击只发一次 checkpoints 请求');
    ok(typeof posts[0]?.label === 'string' && posts[0].label.trim().length > 0,
      'B-5 请求带非空 label（不是空标题检查点）', JSON.stringify(posts[0]));
    const strip = h.page.locator('[data-checkpoint-strip]');
    eq(await strip.count(), 1, 'B-6 成功后消息区出现检查点卡片');
    eq(await h.page.locator('[data-checkpoint-rollback]').count(), 1, 'B-7 卡片带「回到这一步」按钮');
  } else {
    ok(false, 'B-3 按钮中心点能被真实鼠标命中（无几何，无法命中）');
    ok(false, 'B-4 真实点击只发一次 checkpoints 请求');
    ok(false, 'B-5 请求带非空 label');
    ok(false, 'B-6 成功后消息区出现检查点卡片');
    ok(false, 'B-7 卡片带「回到这一步」按钮');
  }
  ok(h.errors.length === 0, 'B-8 无页面运行时错误', h.errors.join(' | '));
  await h.ctx.close();
}

console.log('\n[C] 不摆假控件：群聊 / 无工作目录不显示');
{
  created = false; posts.length = 0;
  const h = await open('g1');
  eq(await h.page.locator('[data-create-checkpoint]').count(), 0, 'C-1 群聊不显示按钮');
  await h.ctx.close();
}
{
  created = false; posts.length = 0;
  const h = await open('s2');
  eq(await h.page.locator('[data-create-checkpoint]').count(), 0, 'C-2 没绑工作目录不显示按钮');
  await h.ctx.close();
}

console.log('\n[D] 服务端拒绝：说人话，不假成功');
{
  created = false; failNext = true; posts.length = 0;
  const h = await open('s1');
  // 按钮不存在时不许用未捕获异常收场（C8 教训）：红态也要出完整报告，
  // 断言总数在红/绿两态都必须是 17，否则「少报 = 部分红」会掩盖其它回归。
  const btnCount = await h.page.locator('[data-create-checkpoint]').count();
  if (btnCount > 0) {
    await h.page.locator('[data-create-checkpoint]').first().click();
    await h.page.waitForTimeout(500);
    eq(posts.length, 1, 'D-1 请求确实发出去了');
    const bodyText = await h.page.evaluate(() => document.body.innerText || '');
    ok(bodyText.includes('不是 git 工作树'), 'D-2 人话原因出现在界面上');
    eq(await h.page.locator('[data-checkpoint-strip]').count(), 0, 'D-3 失败后不画假检查点卡片');
  } else {
    ok(false, 'D-1 请求确实发出去了（按钮不存在，无法点击）');
    ok(false, 'D-2 人话原因出现在界面上（按钮不存在，无法触发失败路径）');
    ok(false, 'D-3 失败后不画假检查点卡片（按钮不存在，无法触发失败路径）');
  }
  ok(h.errors.length === 0, 'D-4 无页面运行时错误', h.errors.join(' | '));
  await h.ctx.close();
}
failNext = false;

await browser.close();
server.close();

console.log('');
if (failures.length) {
  console.log(`✗ ${failures.length} 项失败（共 ${total} 项）：\n`);
  failures.forEach((f, i) => console.log(`  ${i + 1}. ${f}`));
  process.exit(1);
}
console.log(`✓ ${total}/${total} 全部通过`);
