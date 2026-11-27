/**
 * 通讯录右键菜单闸门：Agent 行置顶 + 群聊行改群名/置顶/删除。
 *
 * 为什么单独写而不是塞进 verify-qq-ui：
 *   [1] qq-ui 的夹具只给 1 个群、且 title 为空，测不出「改群名」回显；
 *   [2] 通讯录群聊行以前完全没有右键菜单 —— 需要一条专门的闸门钉住
 *       「右键有反应」这件事，不能靠会话列表那边的右键绿来推断。
 *
 * 判据纪律：
 *   - 真鼠标右键（click({button:'right'})），不派发合成事件；
 *   - 肯定式断言（菜单项真的在）配否定式（旧实现没有该项会红）；
 *   - 每条动作都看**落点**：置顶看会话列表顺序、改名看行文本、
 *     删除看行消失 —— 不看「接口被调用了」。
 *
 * 全离线：静态 dist + route 夹具。运行前需 npm run build。
 */
import { createServer } from 'node:http';
import { readFile, mkdir } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { chromium } from 'playwright-core';

const ROOT = process.cwd();
const DIST = join(ROOT, 'dist');
const OUT = join(ROOT, '.render-check');
import { resolveChromePath } from './lib/chrome.mjs';
const CHROME = resolveChromePath();

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
};

const AGENTS = [
  { id: 'workbuddy', name: 'WorkBuddy', vendor: '腾讯', kind: 'sdk', icon: 'workbuddy', color: '#0EC8A9', description: '助手', capabilities: ['chat'], status: { availability: 'ready' }, permissionSupport: { enforced: ['default'] } },
  { id: 'claude', name: 'Claude Code', vendor: 'Anthropic', kind: 'cli', icon: 'claude', color: '#D97757', description: '助手', capabilities: ['chat'], status: { availability: 'ready' }, permissionSupport: { enforced: ['default'] } },
];

/* sessions 用服务端的 snake_case，前端映射层会转成 camelCase。
   c1 是 workbuddy 的单聊（给 Agent 行置顶用），g1/g2 是两个群。 */
/* 故意把 g2 排在 g1 **前面**：这样「不排序」时 g2 本来就在前，
   置顶 g1 后必须靠排序才能换到第一 —— 两条断言各自都能当反向探针，
   不会出现「去掉排序后前提红、置顶断言却假绿」的半吊子闸门。 */
const SESSIONS = [
  { id: 'c1', title: 'WorkBuddy', agent_id: 'workbuddy', model: null, kind: 'direct', agent_ids: null, orchestration: null, pinned: 0, created_at: new Date(Date.now() - 36e5).toISOString() },
  { id: 'g2', title: '另一群', agent_id: null, model: null, kind: 'group', agent_ids: JSON.stringify(['workbuddy']), orchestration: 'dispatch', pinned: 0, created_at: new Date().toISOString() },
  { id: 'g1', title: '三剑客', agent_id: null, model: null, kind: 'group', agent_ids: JSON.stringify(['workbuddy', 'claude']), orchestration: 'dispatch', pinned: 0, created_at: new Date(Date.now() - 18e5).toISOString() },
];
const MESSAGES = [
  { id: 'm1', session_id: 'c1', role: 'user', content: 'hi', created_at: new Date().toISOString() },
  // g2 的消息比 g1 更新：未置顶时 g2 应排在 g1 前面。这样「置顶后 g1 变第一」
  // 才不是空断言 —— 没有这条，g1 本来就在前，旧实现也会假绿。
  { id: 'm2', session_id: 'g2', role: 'user', content: 'newest', created_at: new Date(Date.now() + 60e3).toISOString() },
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

// 可变的会话快照：PATCH 改 pinned/title、DELETE 移除，模拟真服务端落库
let liveSessions = SESSIONS.map(s => ({ ...s }));
const patchCalls = [];
const deleteCalls = [];

const server = createServer(async (req, res) => {
  try {
    let p = decodeURIComponent(req.url.split('?')[0]);
    if (p === '/') p = '/index.html';
    let file = join(DIST, p);
    let body;
    try { body = await readFile(file); }
    catch { file = join(DIST, 'index.html'); body = await readFile(file); }
    res.writeHead(200, { 'Content-Type': MIME[extname(file)] || 'application/octet-stream' });
    res.end(body);
  } catch (e) { res.writeHead(500).end(String(e)); }
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
await mkdir(OUT, { recursive: true });

const browser = await chromium.launch({ executablePath: CHROME, headless: true });
try {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
  await ctx.route('**/api/**', async route => {
    const req = route.request();
    const url = req.url();
    const json = o => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(o) });
    if (url.includes('/api/chat')) return route.fulfill({ status: 200, contentType: 'text/event-stream', body: 'data: {"type":"done"}\n' });
    if (url.includes('/api/permission-response')) return json({ ok: true });
    if (/\/api\/agents\/probe/.test(url)) return json({ agents: AGENTS });
    if (/\/api\/agents(\?|$)/.test(url)) return json({ agents: AGENTS });
    if (/\/api\/models/.test(url)) return json({ models: [] });
    // PATCH /api/sessions/:id —— 置顶 / 改群名
    if (req.method() === 'PATCH' && /\/api\/sessions\/[^/]+$/.test(url)) {
      const id = url.split('/api/sessions/')[1].split('?')[0];
      const body = JSON.parse(req.postData() || '{}');
      patchCalls.push({ id, ...body });
      liveSessions = liveSessions.map(s => s.id === id ? { ...s, ...body } : s);
      return json({ success: true });
    }
    // DELETE /api/sessions/:id —— 删除群聊
    if (req.method() === 'DELETE' && /\/api\/sessions\/[^/]+$/.test(url)) {
      const id = url.split('/api/sessions/')[1].split('?')[0];
      deleteCalls.push(id);
      liveSessions = liveSessions.filter(s => s.id !== id);
      return json({ success: true, restorable: true, trashId: `trash-${id}` });
    }
    if (/\/api\/sessions\/[^/]+$/.test(url)) {
      const id = url.split('/api/sessions/')[1].split('?')[0];
      return json({ session: liveSessions.find(s => s.id === id) ?? liveSessions[0], messages: MESSAGES.filter(m => m.session_id === id) });
    }
    if (/\/api\/sessions/.test(url)) return json({ sessions: liveSessions });
    return json({});
  });

  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  await page.goto(base + '/', { waitUntil: 'networkidle' });
  await page.waitForTimeout(1000);

  // 进通讯录
  await page.locator('nav button[aria-label="通讯录"]').click();
  await page.waitForTimeout(600);
  ok((await page.locator('[data-agent-row="workbuddy"]').count()) >= 1, '通讯录 AGENT Tab 打开，workbuddy 行在');

  // ── [1] Agent 行右键 → 置顶 ──
  console.log('\n[1] Agent 行右键置顶');
  const agentRow = page.locator('[data-agent-row="workbuddy"]').first();
  await agentRow.click({ button: 'right' });
  await page.waitForTimeout(300);
  const pinItem = page.getByRole('menuitem', { name: '置顶会话' });
  ok((await pinItem.count()) === 1, '★ Agent 行右键菜单有「置顶会话」');
  await pinItem.click();
  await page.waitForTimeout(400);
  ok(patchCalls.some(c => c.id === 'c1' && c.pinned === true),
    '★ Agent 置顶打到它对应的单聊会话 c1（不是别的）', JSON.stringify(patchCalls.slice(-1)));

  // 再右键应变成「取消置顶」—— 证明菜单跟随状态，不是写死文案
  await agentRow.click({ button: 'right' });
  await page.waitForTimeout(300);
  ok((await page.getByRole('menuitem', { name: '取消置顶' }).count()) === 1,
    '★ 已置顶后菜单变「取消置顶」');
  await page.keyboard.press('Escape');

  // ── [2] 群聊 Tab 右键 → 三项菜单 ──
  console.log('\n[2] 群聊行右键三项');
  await page.locator('[role="tab"]').filter({ hasText: '群聊' }).click();
  await page.waitForTimeout(500);
  const gRow = page.locator('[data-group-row="g1"]');
  ok((await gRow.count()) === 1, '群聊 Tab 列出 g1');
  const orderBefore = await page.locator('[data-group-row]').evaluateAll(
    els => els.map(e => e.getAttribute('data-group-row'))
  );
  ok(orderBefore[0] === 'g2',
    '前提：未置顶时 g2 排在最前（否则下面「置顶后 g1 第一」是空断言）', orderBefore.join(' → '));
  await gRow.click({ button: 'right' });
  await page.waitForTimeout(300);
  ok((await page.getByRole('menuitem', { name: '修改群名' }).count()) === 1, '★ 右键菜单有「修改群名」');
  ok((await page.getByRole('menuitem', { name: '置顶群聊' }).count()) === 1, '★ 右键菜单有「置顶群聊」');
  ok((await page.getByRole('menuitem', { name: '删除群聊' }).count()) === 1, '★ 右键菜单有「删除群聊」');

  // ── [3] 改群名 → 行文本更新 + PATCH title ──
  console.log('\n[3] 改群名');
  await gRow.click({ button: 'right' });
  await page.waitForTimeout(250);
  await page.getByRole('menuitem', { name: '修改群名' }).click();
  await page.waitForTimeout(300);
  ok((await page.locator('[data-remark-dialog]').count()) === 1, '弹出改名弹窗');
  const hint = await page.locator('[data-remark-dialog] p').first().innerText();
  ok(!hint.includes('只在本机'), '★ 弹窗不再说「只在本机」（群名是全局的）', hint);
  await page.locator('[data-remark-input]').fill('新群名A');
  await page.locator('[data-remark-save]').click();
  await page.waitForTimeout(400);
  ok(patchCalls.some(c => c.id === 'g1' && c.title === '新群名A'),
    '★ 群名 PATCH 到 g1', JSON.stringify(patchCalls.slice(-1)));
  ok((await gRow.innerText()).includes('新群名A'), '★ 行文本立刻显示新群名');

  // ── [4] 置顶群聊 ──
  console.log('\n[4] 置顶群聊');
  await gRow.click({ button: 'right' });
  await page.waitForTimeout(250);
  await page.getByRole('menuitem', { name: '置顶群聊' }).click();
  await page.waitForTimeout(400);
  ok(patchCalls.some(c => c.id === 'g1' && c.pinned === true), '★ 群聊置顶打到 g1');
  // 置顶必须真的改变**通讯录群聊目录**的顺序，不能只在会话栏生效。
  // 夹具里 g2 比 g1 更新（created_at 更晚），未置顶时 g2 在前；
  // g1 置顶后必须排到 g2 前面 —— 这条在旧实现（只过滤不排序）会红。
  const groupOrder = await page.locator('[data-group-row]').evaluateAll(
    els => els.map(e => e.getAttribute('data-group-row'))
  );
  ok(groupOrder[0] === 'g1',
    '★ 置顶后 g1 在通讯录群聊目录排到最前', groupOrder.join(' → '));

  // ── [5] 删除群聊 → 确认框 → 行消失 ──
  console.log('\n[5] 删除群聊');
  await gRow.click({ button: 'right' });
  await page.waitForTimeout(250);
  await page.getByRole('menuitem', { name: '删除群聊' }).click();
  await page.waitForTimeout(300);
  ok((await page.locator('[role="dialog"]').filter({ hasText: '删除群聊' }).count()) === 1,
    '★ 弹出删除确认框');
  ok((await gRow.count()) === 1, '确认前群聊行还在（不是点了就删）');
  await page.locator('[data-confirm-dialog] button').last().click();
  await page.waitForTimeout(500);
  ok(deleteCalls.includes('g1'), '★ DELETE 打到 g1', deleteCalls.join(','));
  ok((await gRow.count()) === 0, '★ 确认后该群聊行从通讯录消失');
  ok((await page.locator('[data-group-row="g2"]').count()) === 1, '另一个群 g2 不受影响（肯定式）');

  ok(errors.length === 0, '没有未捕获异常', errors.slice(0, 2).join(' | '));
} finally {
  await browser.close().catch(() => {});
  await new Promise(r => server.close(r));
}

console.log(`\n=== ${total - failures.length}/${total} 通过 ===`);
if (failures.length) {
  console.log('✗ 失败项：');
  for (const f of failures) console.log(`  · ${f}`);
  process.exit(1);
}
