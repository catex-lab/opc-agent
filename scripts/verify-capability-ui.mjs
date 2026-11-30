/**
 * C3：能力事件一等渲染闸门（2026-11-30）。
 *
 * ## 守的是什么
 *
 * C2 把 ACP 的 plan / commands / mode / contextUsage / subagent 翻成了
 * capability 块，并给了 note 胶囊兜底。C3 要证明它们**进了时间轴**：
 *   - `data-panel-row-kind` 五类行真的挂载（不是只有 C2 胶囊）；
 *   - 行能被真实鼠标命中（elementFromPoint 自证，禁 force:true）；
 *   - contextUsage 详情只说 used/size，**不出现 cost / 金额**；
 *   - 子代理有父子层级；checkpoint 有渲染位（真正的回滚在 C4）；
 *   - 否定断言：没有 capability 块时这些行不存在（防止「整个删掉」也绿）。
 *
 * 运行：node scripts/verify-capability-ui.mjs（需先 npm run build）
 */
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { chromium } from 'playwright-core';
import { resolveChromePath } from './lib/chrome.mjs';

const ROOT = process.cwd();
const DIST = join(ROOT, 'dist');
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json',
};
const NOW = new Date().toISOString();
const T0 = 1_700_000_000_000;
const AGENTS = [{
  id: 'a1', name: 'Hermes', vendor: '本地', kind: 'acp', icon: 'hermes',
  color: '#0EC8A9', description: 'x', capabilities: ['chat'],
  status: { availability: 'ready', version: '1' },
}];
const MODELS = [{ modelId: 'm1', name: 'Hy4' }];

let total = 0;
const failures = [];
function ok(cond, label, detail = '') {
  total++;
  if (cond) console.log(`  ✓ ${label}${detail ? ` — ${detail}` : ''}`);
  else { failures.push(label); console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`); }
}

const CAP_BLOCKS = [
  { id: 'cap-plan', type: 'capability', kind: 'plan', data: { phase: 'plan', entries: [{ content: '读文件' }, { content: '改文件' }] } },
  { id: 'cap-cmd', type: 'capability', kind: 'commands', data: { commands: [{ name: '/review' }] } },
  { id: 'cap-mode', type: 'capability', kind: 'mode', data: { mode: 'plan' } },
  { id: 'cap-usage', type: 'capability', kind: 'contextUsage', data: { used: 12000, size: 200000 } },
  { id: 'cap-sub', type: 'capability', kind: 'subagent', data: { id: 'sub-1', parentToolId: 't0', status: 'completed', title: '子任务' } },
  { id: 'cap-cp', type: 'capability', kind: 'checkpoint', data: { id: 'cp-1', label: '改动前' } },
];

function makeSession(withCaps) {
  const blocks = [
    { id: 't0', type: 'tool', toolId: 't0', name: 'bash', input: { command: 'ls' }, status: 'completed', startedAt: T0, endedAt: T0 + 500 },
    ...(withCaps ? CAP_BLOCKS : []),
  ];
  const session = {
    id: 's1', title: '能力渲染测试', agent_id: 'a1', model: 'm1', kind: 'chat',
    project_id: null, cwd: '', created_at: NOW, updated_at: NOW, dangling: null,
  };
  const messages = [
    { id: 'u1', role: 'user', content: '跑一轮', created_at: NOW },
    { id: 'a1', role: 'assistant', content: '', blocks, isStreaming: false, created_at: NOW },
  ];
  return { session, messages };
}

const server = createServer(async (req, res) => {
  let p = decodeURIComponent(req.url.split('?')[0]);
  if (p === '/') p = '/index.html';
  let file = join(DIST, p);
  let body;
  try { body = await readFile(file); } catch { file = join(DIST, 'index.html'); body = await readFile(file); }
  res.writeHead(200, { 'Content-Type': MIME[extname(file)] || 'application/octet-stream' });
  res.end(body);
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({ executablePath: resolveChromePath(), headless: true });

async function open(withCaps) {
  const { session, messages } = makeSession(withCaps);
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await ctx.addInitScript(() => { window.__OPC_PREFS__ = { processPanel: { mode: 'right', lastMode: 'right' } }; });
  await ctx.route('**/api/**', route => {
    const url = route.request().url();
    const json = o => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(o) });
    if (url.includes('/api/runs/active')) return json({ runs: [] });
    if (url.includes('/api/agents/probe') || /\/api\/agents(\?|$)/.test(url)) return json({ agents: AGENTS });
    if (/\/api\/models/.test(url)) return json({ models: MODELS });
    if (url.includes('/api/verify/commands')) return json({ cwd: null, projectTypes: [], commands: [], notes: [] });
    if (url.includes('/api/verify/results')) return json({ verifications: [] });
    if (url.includes('/api/files/evidence')) return json({ cwd: null, items: [], summary: { total: 0, landed: 0, notLanded: 0, other: 0, alarm: null } });
    if (/\/api\/sessions\/[^/]+$/.test(url)) return json({ session, project: null, messages, dangling: null });
    if (/\/api\/sessions/.test(url)) return json({ sessions: [session] });
    return json({});
  });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(String(e.message)));
  await page.goto(base + '/chat/s1', { waitUntil: 'networkidle' });
  await page.waitForSelector('[data-process-panel]', { timeout: 15000 });
  await page.waitForTimeout(300);
  return { ctx, page, errors };
}

console.log('\n[1] 能力事件进时间轴（不是只有 C2 胶囊）');
{
  const h = await open(true);
  const KINDS = ['plan', 'commands', 'mode', 'contextUsage', 'subagent', 'checkpoint'];
  const found = {};
  for (const k of KINDS) {
    found[k] = await h.page.locator(`[data-panel-row-kind="${k}"]`).count();
    ok(found[k] >= 1, `1-1 ${k} 行挂进时间轴`, `count=${found[k]}`);
  }
  // 条形宽度 > 0：只有节点没几何 = 假绿
  let widthsOk = true;
  for (const k of KINDS) {
    const bar = h.page.locator(`[data-panel-row-kind="${k}"] [data-panel-bar]`).first();
    const w = await bar.count() ? await bar.evaluate(el => el.getBoundingClientRect().width) : 0;
    if (!(w > 0)) widthsOk = false;
  }
  ok(widthsOk, '1-2 六类行条形宽度 > 0（没被 overflow 裁掉）');

  // 真实鼠标点击一行 → 详情出现；elementFromPoint 自证命中
  const row = h.page.locator('[data-panel-row-kind="contextUsage"]').first();
  if (await row.count()) {
    const box = await row.boundingBox();
    if (box) {
      const x = box.x + box.width / 2, y = box.y + box.height / 2;
      const hit = await h.page.evaluate(([px, py]) => {
        const el = document.elementFromPoint(px, py);
        return Boolean(el && el.closest('[data-panel-row-kind="contextUsage"]'));
      }, [x, y]);
      ok(hit, '1-3 行中心点能被真实鼠标命中（elementFromPoint 自证）');
      await h.page.mouse.click(x, y);
      await h.page.waitForTimeout(120);
      const detail = await h.page.locator('[data-panel-detail]').first().textContent().catch(() => '');
      ok(/12000/.test(detail ?? '') && /200000/.test(detail ?? ''), '1-4 详情显示 used/size', (detail ?? '').slice(0, 80));
      ok(!/cost|费用|\$/.test(detail ?? ''), '1-5 上下文占用详情不出现 cost / 金额');
    } else ok(false, '1-3 行有真实几何（boundingBox）');
  }
  ok(h.errors.length === 0, '1-6 无页面运行时错误', h.errors.join(' | '));
  await h.ctx.close();
}

console.log('\n[2] 子代理层级与 checkpoint 渲染位');
{
  const h = await open(true);
  const sub = h.page.locator('[data-subagent-node]');
  ok((await sub.count()) >= 2, '2-1 子代理有父子两层节点', `count=${await sub.count()}`);
  const depths = await sub.evaluateAll(els => els.map(el => el.getAttribute('data-subagent-depth')));
  ok(depths.includes('0') && depths.includes('1'), '2-2 节点带层级标记（父 0 / 子 1）', depths.join(','));
  ok((await h.page.locator('[data-checkpoint-strip]').count()) >= 1, '2-3 checkpoint 有渲染位');
  const cpText = await h.page.locator('[data-checkpoint-strip]').first().textContent().catch(() => '');
  ok(/改动前/.test(cpText ?? ''), '2-4 checkpoint 显示标签', (cpText ?? '').slice(0, 60));
  await h.ctx.close();
}

console.log('\n[3] 否定断言：没有 capability 块时不得出现这些行');
{
  const h = await open(false);
  let any = false;
  for (const k of ['plan', 'commands', 'mode', 'contextUsage', 'subagent', 'checkpoint']) {
    if (await h.page.locator(`[data-panel-row-kind="${k}"]`).count()) any = true;
  }
  ok(!any, '3-1 无 capability 块时六类行都不存在（防止「整个删掉」也绿）');
  ok((await h.page.locator('[data-panel-row-kind="tool"]').count()) >= 1, '3-2 肯定对照：tool 行仍在');
  await h.ctx.close();
}

await browser.close();
server.close();
if (failures.length) {
  console.error(`\n[capability-ui] ✗ ${failures.length}/${total} 失败`);
  for (const f of failures) console.error('  - ' + f);
  process.exit(1);
}
console.log(`\n[capability-ui] ✓ ${total}/${total} 全绿`);
