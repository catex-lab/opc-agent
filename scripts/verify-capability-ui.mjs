/**
 * C3：能力事件一等渲染闸门（2026-11-30）。
 *
 * ## 守的是什么
 *
 * C2 把 ACP 的 plan / commands / mode / contextUsage / subagent 翻成了
 * capability 块，并给了 note 胶囊兜底。C3 要证明它们**在消息流内一等可见**：
 *   - `[data-capability-block]` 胶囊真的挂载（不是只有落库）；
 *   - 胶囊有真实几何（不是零高的假节点）；
 *   - contextUsage 不画灰底胶囊，数字并入元信息行且**不出现 cost / 金额**；
 *   - 子代理有父子层级；checkpoint 有渲染位（真正的回滚在 C4）；
 *   - 否定断言：没有 capability 块时这些胶囊不存在（防止「整个删掉」也绿）。
 *
 * 运行：node scripts/verify-capability-ui.mjs（需先 npm run build）
 */
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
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
  // Codex app-server turn/plan/updated 的原生形状：steps + 驼峰 inProgress
  { id: 'cap-plan-steps', type: 'capability', kind: 'plan', data: { steps: [{ step: '读文件', status: 'inProgress' }, { step: '改文件', status: 'completed' }], explanation: '先读后改' } },
  { id: 'cap-cmd', type: 'capability', kind: 'commands', data: { commands: [{ name: '/review' }] } },
  { id: 'cap-mode', type: 'capability', kind: 'mode', data: { mode: 'plan' } },
  { id: 'cap-usage', type: 'capability', kind: 'contextUsage', data: { used: 12000, size: 200000 } },
  { id: 'cap-sub', type: 'capability', kind: 'subagent', data: { id: 'sub-1', parentToolId: 't0', status: 'completed', title: '子任务' } },
  { id: 'cap-cp', type: 'capability', kind: 'checkpoint', data: { id: 'cp-1', label: '改动前' } },
  // B1：原生旁流新增三类。它们与上面六类共用同一个块型与渲染入口。
  { id: 'cap-comp', type: 'capability', kind: 'compaction', data: { phase: 'compaction_update', trigger: 'threshold' } },
  { id: 'cap-term', type: 'capability', kind: 'terminal', data: { command: 'npm run build', output: 'build ok\n', exitCode: 0 }, state: 'done' },
  { id: 'cap-diff', type: 'capability', kind: 'diff', data: { file: 'src/a.ts', patch: '+ added\n- removed\n unchanged' } },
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
  await gotoReady(page, base + '/chat/s1');
  await page.waitForSelector('[data-message-id]', { timeout: 15000 });
  await page.waitForTimeout(300);
  return { ctx, page, errors };
}

console.log('\n[1] 能力事件在消息流内一等可见（2026-12-08 起不再是面板时间轴行）');
{
  const h = await open(true);
  // Phase 3 删掉四态过程面板后，能力事件的出口是消息流内的胶囊
  // （`[data-capability-block]`）与两条旁流轨迹（SubagentTrace / CheckpointStrip）。
  const KINDS = ['mode', 'subagent', 'checkpoint', 'compaction', 'terminal', 'diff'];
  for (const k of KINDS) {
    const n = await h.page.locator(`[data-capability-block="${k}"]`).count();
    ok(n >= 1, `1-1 ${k} 胶囊挂进消息流`, `count=${n}`);
  }
  ok((await h.page.locator('[data-capability-block="commands"]').count()) === 0,
    '1-1b commands 不画胶囊（命令字不再呈现，数据仍透传）');
  // plan 是夹具里**第一个**能力块：它同时承载旁流轨迹的挂载位与自己的胶囊
  //（Phase 2 曾把首个之后的胶囊整段吞掉，capability-ui 抓到后已修）。
  ok((await h.page.locator('[data-capability-block="plan"]').count()) >= 1,
    '1-2 plan 胶囊也在场（首个能力段不再吞掉自己的胶囊）');
  ok((await h.page.locator('[data-subagent-node]').count()) >= 1,
    '1-3 首个能力段位置挂上了旁流轨迹（子代理节点）');
  // contextUsage 按设计不再画调试胶囊：数字合并进气泡底部元信息行
  ok((await h.page.locator('[data-capability-block="contextUsage"]').count()) === 0,
    '1-3 contextUsage 不画灰底胶囊（并入元信息行）');
  // 2026-12-12：M5 头部也加了一条 data-ctx-percent 进度条（无文字），
  // 这里要的是**消息元信息行**里的百分比数字，必须按 .tc-ctx 收窄，
  // 否则 first() 命中头部空条 → textContent 为空 → 假红。
  const ctx = h.page.locator('.tc-ctx[data-ctx-percent]').first();
  ok((await ctx.count()) >= 1, '1-4 上下文占用并入元信息行（data-ctx-percent）');
  const ctxText = (await ctx.textContent().catch(() => '')) ?? '';
  ok(/%/.test(ctxText), '1-5 上下文占用给的是百分比（不是原始 token 数）', ctxText.slice(0, 40));
  ok(!/cost|费用|\$/.test(ctxText), '1-6 上下文占用不出现 cost / 金额');
  // 胶囊要真的可见：高度为 0 = 被 overflow/布局吃掉
  const pillH = await h.page
    .locator('[data-capability-block="mode"]')
    .first()
    .evaluate(el => Math.round(el.getBoundingClientRect().height));
  ok(pillH > 0, '1-7 胶囊有真实几何（不是零高的假节点）', `${pillH}px`);
  ok(h.errors.length === 0, '1-8 无页面运行时错误', h.errors.join(' | '));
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

console.log('\n[2b] 六类原生语义视图：按原生语义呈现，不是灰胶囊');
{
  const h = await open(true);
  const views = ['plan', 'mode', 'compaction', 'terminal', 'diff'];
  for (const kind of views) {
    const sel = `[data-capability-view="${kind}"]`;
    ok((await h.page.locator(sel).count()) >= 1, `2b-1 ${kind} 有专属语义视图`, sel);
    const height = await h.page.locator(sel).first()
      .evaluate(el => Math.round(el.getBoundingClientRect().height));
    ok(height > 0, `2b-2 ${kind} 视图有真实几何（不是零高假节点）`, `${height}px`);
  }
  ok((await h.page.locator('[data-capability-view="commands"]').count()) === 0,
    '2b-1b commands 专属视图不再呈现');
  ok((await h.page.locator('[data-slash-command]').count()) === 0,
    '2b-4 命令字不再出现在正文');
  ok((await h.page.locator('[data-plan-status]').count()) >= 2,
    '2b-3 plan 逐项列出（不是一行字）', `count=${await h.page.locator('[data-plan-status]').count()}`);
  const planTexts = await h.page.locator('[data-capability-view="plan"]').allTextContents();
  ok(
    planTexts.some(x => /读文件/.test(x) && /进行中/.test(x)),
    '2b-4b Codex steps 形状的计划也列出条目与状态（不再恒为「原生未给出条目」）',
    planTexts.join(' | ').slice(0, 90)
  );
  const modeText = (await h.page.locator('[data-capability-view="mode"]').first().textContent()) ?? '';
  ok(/模式\s*·\s*plan/.test(modeText), '2b-5 mode 常驻显示原生模式值', modeText.slice(0, 40));
  const compText = (await h.page.locator('[data-capability-view="compaction"]').first().textContent()) ?? '';
  ok(/自动压缩/.test(compText), '2b-6 compaction 说明触发原因（不露出内部枚举名）', compText.slice(0, 40));
  const termText = (await h.page.locator('[data-capability-view="terminal"]').first().textContent()) ?? '';
  ok(/退出码\s*0/.test(termText), '2b-7 terminal 显示退出码', termText.slice(0, 60));
  ok((await h.page.locator('[data-diff-line="add"]').count()) === 1
    && (await h.page.locator('[data-diff-line="del"]').count()) === 1,
    '2b-8 diff 按行区分新增/删除（不是一坨文本）');
  ok(h.errors.length === 0, '2b-9 新视图无页面运行时错误', h.errors.join(' | '));
  await h.ctx.close();
}

console.log('\n[3] 否定断言：没有 capability 块时不得出现这些行');
{
  const h = await open(false);
  let any = false;
  for (const k of ['plan', 'commands', 'mode', 'contextUsage', 'subagent', 'checkpoint', 'compaction', 'terminal', 'diff']) {
    if (await h.page.locator(`[data-capability-block="${k}"]`).count()) any = true;
  }
  ok(!any, '3-1 无 capability 块时九类胶囊都不存在（防止「整个删掉」也绿）');
  ok((await h.page.locator('[data-trace-summary]').count()) >= 1, '3-2 肯定对照：过程摘要行仍在（折叠态步骤行不挂载）');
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
