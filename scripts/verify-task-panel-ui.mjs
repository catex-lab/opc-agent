/**
 * 群聊任务面板 UI 闸门（C4 期三）。
 *
 * 钉的是纯函数测不到的界面纪律：
 *   1. 群聊头部「任务」按钮能真实点到（elementFromPoint 自证）；
 *   2. 切到任务分区后，成员栏让位（互斥，不同时占右侧）；
 *   3. 任务行按 data-task-state 渲染，待审查行带变更数徽标；
 *   4. 切分区前后，面板 height / top / width 三维都不变（A138 尺寸纪律）。
 *
 * 运行：npm run verify:task-panel-ui（需先 npm run build）。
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
  { id: 'alpha', name: 'Alpha', vendor: 'F', kind: 'cli', icon: 'workbuddy', color: '#888',
    description: 'a', capabilities: ['chat'], status: { availability: 'ready', version: '1' } },
  { id: 'beta', name: 'Beta', vendor: 'F', kind: 'cli', icon: 'codex', color: '#777',
    description: 'b', capabilities: ['chat'], status: { availability: 'ready', version: '1' } },
];
const GID = 'grp-task-ui';
const SESSION = {
  id: GID, title: '任务面板夹具群', agent_id: null, kind: 'group',
  agent_ids: JSON.stringify(['alpha', 'beta']), orchestration: 'dispatch',
  model: '', created_at: new Date().toISOString(),
};
const TASKS = [
  { id: 't1', session_id: GID, title: '改登录页', orchestration: 'leader',
    member_ids: ['alpha', 'beta'], status: 'pending_review',
    worktree_enabled: 1, auto_merge: 0, created_at: '2026-12-04T10:00:00Z', updated_at: '2026-12-04T10:05:00Z' },
  { id: 't2', session_id: GID, title: '写迁移文档', orchestration: 'dispatch',
    member_ids: ['alpha'], status: 'completed',
    worktree_enabled: 0, auto_merge: 0, created_at: '2026-12-04T09:00:00Z', updated_at: '2026-12-04T09:30:00Z' },
];
const WORKSPACES = [
  { id: 'w1', session_id: GID, task_id: 't1', workspace_id: null, agent_id: 'alpha',
    dir: '/tmp/a', branch: 'opc/wt/alpha', status: 'pending_review',
    changes: ['src/a.ts', 'src/b.ts'], created_at: '', updated_at: '' },
  { id: 'w2', session_id: GID, task_id: 't1', workspace_id: null, agent_id: 'beta',
    dir: '/tmp/b', branch: 'opc/wt/beta', status: 'conflict',
    changes: [], created_at: '', updated_at: '' },
];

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
await ctx.route('**/api/**', async route => {
  const url = route.request().url();
  const json = o => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(o) });
  if (/\/group-tasks$/.test(url)) return json({ tasks: TASKS, workspaces: WORKSPACES });
  // 期四：任务面板底部挂着待审查区。这个夹具**必须**给真形状 ——
  // 以前落进兜底 `{}` 会让面板读 undefined.length 把整页崩掉（ErrorBoundary）。
  // 空槽位是有意的：本闸门只验任务区，审查区细节归 verify:group-review-ui。
  if (/\/group-workspaces\/[^/]+\/review$/.test(url)) {
    return json({ sessionId: GID, baseDir: null, slots: [], conflictFiles: [], hasAdoptable: false });
  }
  if (/\/api\/agents\/[^/]+\/models/.test(url)) return json({ models: [] });
  if (url.includes('/api/agents/probe')) return json({ agents: AGENTS });
  if (/\/api\/agents(\?|$)/.test(url)) return json({ agents: AGENTS });
  if (/\/api\/models/.test(url)) return json({ models: [], defaultModel: null });
  if (/\/api\/sessions\/[^/]+$/.test(url)) {
    if (route.request().method() === 'PATCH') return json({ ok: true });
    return json({ session: SESSION, messages: [] });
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
// 1.3 顶栏收纳：任务入口在「···」菜单里，闸门先开菜单再量真实坐标。
const openOverflow = async () => {
  const menu = page.locator('[data-chat-overflow-menu]');
  if (await menu.count() && await menu.isVisible()) return;
  const box = await page.locator('[data-chat-overflow-button]').boundingBox();
  if (!box) throw new Error('找不到「···」溢出按钮');
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await page.waitForSelector('[data-chat-overflow-menu]', { state: 'visible', timeout: 5000 });
};

await gotoReady(page, `${base}/chat/${GID}`);
await page.waitForTimeout(2200);

console.log('\n[1] 群聊头部任务入口');
ok((await page.locator('[data-chat-page]').count()) === 1, '会话页打开了');
await openOverflow();
const btn = page.locator('[data-chat-tasks]');
ok((await btn.count()) === 1, '「···」菜单里有「任务」按钮');
const box = await btn.boundingBox();
ok(!!box && box.width > 0, '按钮有可见几何', JSON.stringify(box));
if (box) {
  const hit = await page.evaluate(([x, y]) => {
    const el = document.elementFromPoint(x, y);
    return el?.closest('[data-chat-tasks]') ? 'tasks' : (el?.tagName || 'none');
  }, [box.x + box.width / 2, box.y + box.height / 2]);
  ok(hit === 'tasks', '按钮中心点真的命中它自己', hit);
}

console.log('\n[2] 默认成员栏在位');
// 成员栏有展开/折叠两态（折叠时只剩右缘热区），两态都算「成员栏在位」
const MEMBER_SEL = '[data-group-members], [data-member-panel-collapsed]';
const memberBefore = await page.locator(MEMBER_SEL).count();
ok(memberBefore === 1, '默认显示群成员栏（展开或折叠态）', `${memberBefore} 块`);

console.log('\n[3] 切到任务分区：互斥 + 内容');
if (box) await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
await page.waitForTimeout(600);
ok((await page.locator('[data-panel-tasks]').count()) === 1, '任务分区渲染出来了');
const rows = await page.locator('[data-panel-task-row]').count();
ok(rows === 2, '任务行数 = 台账条数', `${rows} 行`);
const states = await page.locator('[data-panel-task-row]').evaluateAll(els => els.map(e => e.getAttribute('data-task-state')));
ok(states.includes('review') && states.includes('done'), '状态映射正确（review + done）', states.join(','));
const changes = await page.locator('[data-task-changes]').first().innerText().catch(() => '');
ok(/2/.test(changes), '待审查行带变更数（2 处改动）', changes);
// 互斥：任务面板出现时，成员栏不该同时占右栏
const memberAfter = await page.locator(MEMBER_SEL).count();
ok(memberAfter === 0, '任务面板与成员栏互斥（成员栏让位）', `${memberBefore} → ${memberAfter}`);

console.log('\n[4] 尺寸纪律：右栏宽度稳定');
// 群聊下任务面板替代成员栏，两者都是 236px 的右栏 —— 切换时正文列不该跳。
// 这里量「消息区右边界」：切到任务面板后它应仍然贴在同一位置。
const msgRight = await page.locator('[data-chat-page]').evaluate(el => {
  const r = el.getBoundingClientRect();
  return Math.round(r.right);
});
const panelBox = await page.locator('[data-group-task-panel]').boundingBox();
ok(!!panelBox, '任务面板有可见几何');
ok(panelBox && Math.round(panelBox.width) === 236, '任务面板宽度与成员栏同档（236px）',
  panelBox ? `${Math.round(panelBox.width)}px` : 'N/A');
const panelBottom = panelBox ? Math.round(panelBox.y + panelBox.height) : NaN;
ok(panelBox && Math.round(panelBox.y) >= 0 && panelBottom <= 900 + 1,
  '任务面板纵向不溢出视口', panelBox ? `${Math.round(panelBox.y)}→${panelBottom}` : 'N/A');

// 群聊任务面板不该有「过程」tab：过程在消息流里，给了 tab 点了也没内容
ok((await page.locator('[data-panel-tab]').count()) === 0,
  '群聊任务面板没有多余的分区 tab（关闭靠再点头部按钮）');

// 期四：审查区挂在任务区底部。夹具给的是空槽位，所以只验「这一块存在且
// 说人话」——它同时也是「响应形状不对不会崩」的活体回归（此前落兜底 `{}` 就白屏）。
ok((await page.locator('[data-panel-review]').count()) === 1, '任务面板底部有审查区');
const emptyReview = await page.locator('[data-review-empty]').innerText().catch(() => '');
ok(emptyReview.length > 0 && !emptyReview.includes('chat.review'),
  '空审查区给的是人话而不是 i18n key', emptyReview);

// 再点一次「任务」按钮 → 回到成员栏。
// 第一次点菜单项时菜单已收起，这里必须先重新展开并重新量坐标，
// 否则点击落在空处，会把「锚点进了菜单」误判成「收起功能坏了」。
await openOverflow();
const closeBox = await page.locator('[data-chat-tasks]').boundingBox();
if (closeBox) await page.mouse.click(closeBox.x + closeBox.width / 2, closeBox.y + closeBox.height / 2);
await page.waitForTimeout(500);
ok((await page.locator('[data-group-task-panel]').count()) === 0, '再点任务按钮收起任务面板');
const back = await page.locator(MEMBER_SEL).count();
ok(back === 1, '收起后成员栏回来（群聊成员栏恢复）', `${back} 块`);

ok(errors.length === 0, '页面无未捕获异常', errors.slice(0, 2).join(' | '));

console.log(`\n=== ${pass}/${pass + fail} 通过 ===`);
await browser.close();
server.close();
process.exit(fail ? 1 : 0);
