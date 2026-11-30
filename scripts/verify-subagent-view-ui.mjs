/**
 * C5 子代理投影 UI 闸门（需先 npm run build）。
 *
 * ## 守的是什么
 *
 * 子代理行必须真的出现在聊天页、真的有父子层级、真的显示输入与输出，
 * 且能被用户真实点到（elementFromPoint 自证，不许 force:true）。
 * 否定断言配肯定断言：没有子代理块时不得凭空出现节点，但工具行仍在。
 *
 * 运行：node scripts/verify-subagent-view-ui.mjs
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
const SUB_BLOCKS = [
  { id: 'cap-root', type: 'capability', kind: 'subagent', data: { id: 'sub-1', parentToolId: 't0', title: '审查改动', status: 'completed', input: '{"prompt":"读文件并审查"}', output: '审查完毕' } },
  { id: 'cap-child', type: 'capability', kind: 'subagent', data: { id: 'sub-2', parentToolId: 'sub-1', title: 'Bash', status: 'completed', input: '{"command":"ls"}', output: 'a.txt' } },
];

let total = 0;
const failures = [];
function ok(cond, label, detail = '') {
  total++;
  if (cond) console.log(`  ✓ ${label}${detail ? ` — ${detail}` : ''}`);
  else { failures.push(label); console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`); }
}

function makeSession(withSubs) {
  const blocks = [
    { id: 't0', type: 'tool', toolId: 't0', name: 'Task', input: { description: '审查改动' }, status: 'completed', startedAt: T0, endedAt: T0 + 500 },
    ...(withSubs ? SUB_BLOCKS : []),
  ];
  const session = {
    id: 's1', title: '子代理投影测试', agent_id: 'a1', model: 'm1', kind: 'chat',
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

async function open(withSubs) {
  const { session, messages } = makeSession(withSubs);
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

console.log('\n[1] 父子层级与输入输出真渲染');
{
  const h = await open(true);
  const nodes = h.page.locator('[data-subagent-node]');
  ok((await nodes.count()) === 3, '1-1 三行节点（主任务 + 子代理 + 孙工具）', `count=${await nodes.count()}`);
  const depths = await nodes.evaluateAll(els => els.map(el => el.getAttribute('data-subagent-depth')));
  ok(JSON.stringify(depths) === JSON.stringify(['0', '1', '2']), '1-2 深度 0/1/2 与父子关系一致', depths.join(','));
  const ids = await nodes.evaluateAll(els => els.map(el => el.getAttribute('data-subagent-node')));
  ok(ids.includes('sub-1') && ids.includes('sub-2'), '1-3 节点 id 来自原生事件', ids.join(','));

  const inputs = await h.page.locator('[data-subagent-input]').allTextContents();
  const outputs = await h.page.locator('[data-subagent-output]').allTextContents();
  ok(inputs.some(s => /读文件并审查/.test(s ?? '')), '1-4 子代理输入可见', inputs.join(' | ').slice(0, 100));
  ok(outputs.some(s => /审查完毕/.test(s ?? '')), '1-5 子代理输出可见', outputs.join(' | ').slice(0, 100));
  ok(outputs.some(s => /a\.txt/.test(s ?? '')), '1-6 子工具输出可见（不是只显示父任务）');

  // 真实鼠标命中：禁止 force:true / 事件派发
  const child = h.page.locator('[data-subagent-node="sub-2"]').first();
  const box = await child.boundingBox();
  if (box) {
    const x = box.x + box.width / 2, y = box.y + box.height / 2;
    const hit = await h.page.evaluate(([px, py]) => {
      const el = document.elementFromPoint(px, py);
      return Boolean(el && el.closest('[data-subagent-node="sub-2"]'));
    }, [x, y]);
    ok(hit, '1-7 子代理行中心点可被真实鼠标命中（elementFromPoint 自证）');
    await h.page.mouse.click(x, y);
    ok(true, '1-8 真实点击无异常');
  } else ok(false, '1-7 子代理行有真实几何');
  ok(h.errors.length === 0, '1-9 无页面运行时错误', h.errors.join(' | '));
  await h.ctx.close();
}

console.log('\n[2] 否定断言：没有子代理块时不得凭空造节点');
{
  const h = await open(false);
  ok((await h.page.locator('[data-subagent-node]').count()) === 0, '2-1 无子代理块时节点为 0（防止整段删掉也绿）');
  ok((await h.page.locator('[data-subagent-trace]').count()) === 0, '2-2 空壳容器也不渲染');
  ok((await h.page.locator('[data-panel-row-kind="tool"]').count()) >= 1, '2-3 肯定对照：工具行仍在');
  await h.ctx.close();
}

await browser.close();
server.close();
if (failures.length) {
  console.error(`\n[subagent-view-ui] ✗ ${failures.length}/${total} 失败`);
  for (const f of failures) console.error('  - ' + f);
  process.exit(1);
}
console.log(`\n[subagent-view-ui] ✓ ${total}/${total} 全绿`);
