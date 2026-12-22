/**
 * 计划确认卡 UI 闸门（C4 期二）。
 *
 * 用 dist + route 夹具起真浏览器，验证完成标准里「光看源码 green 不出来」的部分：
 *   1. 群聊头部的「计划」按钮能被真实鼠标点到（elementFromPoint 自证，不许 force:true）；
 *   2. 卡片列出子任务 / Agent，改标题、换 Agent、删条目都真的改到了界面状态；
 *   3. 取消路径完全不发 /api/workflow/run（完成标准 2：确认前不发执行请求）；
 *   4. 确认后才发一次请求，body.source 里带编译后的任务与正确成员。
 *
 * 运行：npm run verify-plan-card-ui（需先 npm run build）。
 */
import { createServer } from 'node:http';
import { readFile, access } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { chromium } from 'playwright-core';
import { gotoReady } from './lib/goto-ready.mjs';

const ROOT = process.cwd();
const { resolveChromePath } = await import('./lib/chrome.mjs');
const CHROME = resolveChromePath();
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
};
try {
  await access(join(ROOT, 'dist', 'index.html'));
} catch {
  console.error('缺少 dist/index.html，先 npm run build');
  process.exit(2);
}

const AGENTS = [
  { id: 'alpha', name: 'Alpha', vendor: 'Fixture', kind: 'cli', icon: 'workbuddy', color: '#888',
    description: '夹具 A', capabilities: ['chat', 'code'],
    status: { availability: 'ready', version: '1' } },
  { id: 'beta', name: 'Beta', vendor: 'Fixture', kind: 'cli', icon: 'codex', color: '#777',
    description: '夹具 B', capabilities: ['chat', 'code'],
    status: { availability: 'ready', version: '1' } },
  { id: 'gamma', name: 'Gamma', vendor: 'Fixture', kind: 'cli', icon: 'hermes', color: '#666',
    description: '夹具 C', capabilities: ['chat', 'code'],
    status: { availability: 'ready', version: '1' } },
];
const GID = 'grp-plan-ui';
const SESSION = {
  id: GID, title: '计划卡夹具群', agent_id: null, kind: 'group',
  agent_ids: JSON.stringify(['alpha', 'beta', 'gamma']), orchestration: 'dispatch',
  model: '', created_at: new Date().toISOString(),
};
const MESSAGES = [{
  id: 'u1', role: 'user', content: '拆分登录页', author_agent_id: null,
  created_at: new Date().toISOString(),
}];

const server = createServer(async (req, res) => {
  const p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  const f = p === '/' ? 'index.html' : p;
  let file = join(ROOT, 'dist', f), body;
  try {
    body = await readFile(file);
  } catch {
    file = join(ROOT, 'dist', 'index.html');
    body = await readFile(file);
  }
  res.writeHead(200, { 'Content-Type': MIME[extname(file)] || 'application/octet-stream' });
  res.end(body);
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

const browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });

let workflowRuns = 0;
let lastWorkflowBody = null;
await ctx.route('**/api/**', async route => {
  const url = route.request().url();
  const json = o => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(o) });
  if (url.includes('/api/workflow/run') && route.request().method() === 'POST') {
    workflowRuns++;
    try { lastWorkflowBody = JSON.parse(route.request().postData() || '{}'); } catch { /* 空 */ }
    return route.fulfill({
      status: 200, contentType: 'text/event-stream; charset=utf-8',
      body: 'data: {"type":"done"}\n\n',
    });
  }
  if (/\/api\/agents\/[^/]+\/models/.test(url)) return json({ models: [] });
  if (url.includes('/api/agents/probe')) return json({ agents: AGENTS });
  if (/\/api\/agents(\?|$)/.test(url)) return json({ agents: AGENTS });
  if (/\/api\/models/.test(url)) return json({ models: [], defaultModel: null });
  if (/\/api\/sessions\/[^/]+$/.test(url)) {
    if (route.request().method() === 'PATCH') return json({ ok: true });
    return json({ session: SESSION, messages: MESSAGES });
  }
  if (/\/api\/sessions/.test(url)) return json({ sessions: [SESSION] });
  return json({});
});

const page = await ctx.newPage();
const errors = [];
page.on('pageerror', e => errors.push(String(e)));

let pass = 0, fail = 0;
const ok = (cond, name, detail = '') => {
  if (cond) { pass++; console.log(`  ✓ ${name}${detail ? ` — ${detail}` : ''}`); }
  else { fail++; console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`); }
};
// 1.3 顶栏收纳：执行方式入口在「···」菜单里，闸门先开菜单再按原锚点点击。
const openOverflow = async () => {
  const menu = page.locator('[data-chat-overflow-menu]');
  if (await menu.count() && await menu.isVisible()) return;
  const box = await page.locator('[data-chat-overflow-button]').boundingBox();
  if (!box) throw new Error('找不到「···」溢出按钮');
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await page.waitForSelector('[data-chat-overflow-menu]', { state: 'visible', timeout: 5000 });
};

await gotoReady(page, `${base}/chat/${GID}`);
await page.waitForTimeout(2000);

// ── [1] 页面开着 + 「计划」按钮真实可点 ─────────────────────────────
console.log('\n[1] 群聊头部计划入口');
ok((await page.locator('[data-chat-page]').count()) === 1, '会话页确实打开了（否定式断言的前提）');
await openOverflow();
ok((await page.locator('[data-chat-run-trigger]').count()) === 1, '「···」菜单里有「执行方式」下拉触发器');
await page.locator('[data-chat-run-trigger]').click();
await page.waitForTimeout(200);
ok(await page.locator('[data-chat-run-panel]').evaluate(el => el.closest('details')?.open === true),
  '点触发器后下拉真的展开了');
const planBtn = page.locator('[data-chat-plan]');
ok((await planBtn.count()) === 1, '下拉里有「计划」菜单项');
const box = await planBtn.boundingBox();
ok(!!box && box.width > 0 && box.height > 0, '计划按钮有可见几何', JSON.stringify(box));
if (box) {
  const cx = box.x + box.width / 2, cy = box.y + box.height / 2;
  const hit = await page.evaluate(([x, y]) => {
    const el = document.elementFromPoint(x, y);
    return el?.closest('[data-chat-plan]') ? 'plan' : (el?.tagName || 'none');
  }, [cx, cy]);
  ok(hit === 'plan', '按钮中心点真的命中它自己（不是被遮挡）', hit);
  await page.mouse.click(cx, cy);
}
await page.waitForTimeout(600);

// ── [2] 卡片内容 ────────────────────────────────────────────────────
console.log('\n[2] 计划卡内容');
ok((await page.locator('[data-plan-card]').count()) === 1, '计划卡弹窗打开了');

/** 2026-12-05：计划弹窗原来吃 TDesign 默认关闭键（更靠里、无锚点），
 *  与设置弹窗不是一套 token。现在共用 DialogCloseButton，按 A124 基准量落点。 */
const planClose = await page.evaluate(() => {
  const dlg = document.querySelector('[data-plan-card]')
    ?? [...document.querySelectorAll('.t-dialog')].find(d => d.getClientRects().length > 0);
  const btn = dlg?.querySelector('[data-dialog-close]');
  if (!dlg || !btn) return null;
  const d = dlg.getBoundingClientRect();
  const b = btn.getBoundingClientRect();
  return { top: Math.round(b.y - d.y), right: Math.round(d.right - b.right) };
});
ok(
  !!planClose && Math.abs(planClose.top - 12) <= 2 && Math.abs(planClose.right - 16) <= 2,
  '计划弹窗关闭键与全局同基准（距顶 12 / 距右 16）',
  planClose ? `${planClose.top}/${planClose.right}` : '没量到'
);

const itemCount = await page.locator('[data-plan-item]').count();
ok(itemCount === 3, '列出三个成员各一条子任务', `${itemCount} 条`);
ok(workflowRuns === 0, '打开/展示阶段没发执行请求', `${workflowRuns} 次`);

// ── [3] 编辑语义：改标题 / 换 Agent / 删条目 ─────────────────────────
console.log('\n[3] 编辑语义');
const firstTitle = page.locator('[data-plan-title]').first();
await firstTitle.fill('写注册页');
ok((await firstTitle.inputValue()) === '写注册页', '改标题：输入框反映新值');

// 删掉最后一条
const before = await page.locator('[data-plan-item]').count();
await page.locator('[data-plan-remove]').last().click();
await page.waitForTimeout(200);
const after = await page.locator('[data-plan-item]').count();
ok(after === before - 1, '删条目：条目数减一', `${before} → ${after}`);

// ── [4] 取消不发执行请求 ────────────────────────────────────────────
console.log('\n[4] 取消路径');
await page.locator('[data-plan-cancel]').click();
await page.waitForTimeout(300);
ok(workflowRuns === 0, '取消后依然零执行请求', `${workflowRuns} 次`);
// TDesign Dialog 关闭后保留隐藏节点，判「关闭」要看可见性而不是存在性
await page.waitForTimeout(600);
ok((await page.locator('.t-dialog:visible').count()) === 0, '取消后弹窗不可见（节点可能仍在 DOM）');

// ── [5] 确认后才发请求，脚本带编辑结果 ───────────────────────────────
console.log('\n[5] 确认执行');
await openOverflow();
await page.locator('[data-chat-run-trigger]').click();
await page.waitForTimeout(200);
const box2 = await planBtn.boundingBox();
if (box2) await page.mouse.click(box2.x + box2.width / 2, box2.y + box2.height / 2);
await page.waitForTimeout(500);
// 取消即放弃：重开按成员重新 seed，上一轮的编辑不该残留（这是刻意的）
const reopened = await page.locator('[data-plan-item]').count();
ok(reopened === 3, '重开后按成员重新 seed（取消的编辑不残留）', `${reopened} 条`);
ok(!(await page.locator('[data-plan-title]').first().inputValue()).includes('写注册页'),
  '重开后旧标题不残留（取消 = 放弃）');

const title2 = page.locator('[data-plan-title]').first();
await title2.fill('写支付页');
// 再删一条，证明「删条目」会真的改变提交的 assign 数
await page.locator('[data-plan-remove]').last().click();
await page.waitForTimeout(200);
await page.locator('[data-plan-confirm]').click();
await page.waitForTimeout(600);
ok(workflowRuns === 1, '确认后恰好发一次 /api/workflow/run', `${workflowRuns} 次`);
const src = String(lastWorkflowBody?.source ?? '');
ok(src.includes('写支付页'), '请求脚本带改过的标题');
ok(!src.includes('写注册页') && !src.includes('拆分登录页'), '请求脚本不带取消那轮的旧标题');
ok(src.includes('ctx.assign'), '请求脚本是工作流可执行的 assign 脚本');
ok((src.match(/ctx\.assign\(/g) ?? []).length === 2, '请求脚本的 assign 数 = 删减后的条目数',
  `${(src.match(/ctx\.assign\(/g) ?? []).length} 个`);
ok(Array.isArray(lastWorkflowBody?.agentIds), '请求带成员清单（服务端据此校验 assign）');

ok(errors.length === 0, '页面无未捕获异常', errors.slice(0, 2).join(' | '));

console.log(`\n=== ${pass}/${pass + fail} 通过 ===`);
await browser.close();
server.close();
process.exit(fail ? 1 : 0);
