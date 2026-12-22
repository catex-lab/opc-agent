/**
 * 群聊待审查变更的 UI 闸门（C4 期四）。
 *
 * ## 钉的是什么
 * 纯函数层（verify:group-review）证不了「界面有没有给人可错的路」：
 *   1. 冲突文件必须在顶部点名，且冲突成员的「采纳」**真的不可点**（读 disabled，
 *      不是看颜色）；点了也不该发请求 —— 服务端会拒，但界面不该先骗一次；
 *   2. 「丢弃」必须二次确认：**取消时零请求**，确认时才带 confirm:true
 *      （完成标准 3 的界面一半，服务端一半在路由里）；
 *   3. 决策结果要落一条 note 回群聊（`[data-note]`），否则用户关掉面板就再也
 *      找不到「谁被合并了」；
 *   4. 改动文件显示的是**路径**，不是 `?? src/a.ts` 这种 porcelain 原始行
 *      （期四实现里 porcelainPath 一度写了却没用，UI 上就会漏出 `?? `）。
 *
 * ## 夹具为什么把「形状」照抄服务端
 * 路由层用 `snake_case` 落库、前端契约用 `camelCase`。夹具里写错一个字段名，
 * 面板会静默 0 行 —— 那种红会让人去查产品缺陷，其实是夹具在骗人。
 *
 * 运行：npm run verify:group-review-ui（需先 npm run build）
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

const GID = 'grp-review-ui';
const SESSION = {
  id: GID, title: '审查面板夹具群', agent_id: null, kind: 'group',
  agent_ids: JSON.stringify(['alpha', 'beta']), orchestration: 'dispatch',
  model: '', created_at: new Date().toISOString(),
};

const TASKS = [
  { id: 't1', session_id: GID, title: '改登录页', orchestration: 'leader',
    member_ids: ['alpha', 'beta'], status: 'pending_review',
    worktree_enabled: 1, auto_merge: 0, created_at: '2026-12-04T10:00:00Z', updated_at: '2026-12-04T10:05:00Z' },
];
const WORKSPACES = [
  { id: 'w1', session_id: GID, task_id: 't1', workspace_id: null, agent_id: 'alpha',
    dir: '/tmp/a', branch: 'opc/wt/alpha', status: 'pending_review',
    changes: [' M src/a.ts', '?? src/b.ts'], created_at: '', updated_at: '' },
  { id: 'w2', session_id: GID, task_id: 't1', workspace_id: null, agent_id: 'beta',
    dir: '/tmp/b', branch: 'opc/wt/beta', status: 'pending_review',
    changes: ['?? src/shared.ts'], created_at: '', updated_at: '' },
];

/** 快照照服务端 buildReviewSnapshot 的真实形状写 */
const REVIEW = {
  sessionId: GID,
  baseDir: '/tmp/main',
  slots: [
    { agentId: 'alpha', status: 'pending_review', branch: 'opc/wt/alpha', dir: '/tmp/a',
      files: ['src/a.ts', 'src/b.ts'], changeCount: 2, adoptable: true },
    { agentId: 'beta', status: 'pending_review', branch: 'opc/wt/beta', dir: '/tmp/b',
      files: ['src/shared.ts'], changeCount: 1, adoptable: false,
      blockedReason: '与其他成员改了同一文件，不能单独采纳' },
  ],
  conflictFiles: ['src/shared.ts'],
  hasAdoptable: true,
};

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

/** 记录决策请求体：这是「取消不发请求」「确认带 confirm」的唯一硬证据 */
const decideCalls = [];

await ctx.route('**/api/**', async route => {
  const url = route.request().url();
  const json = o => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(o) });
  if (/\/group-workspaces\/[^/]+\/decide$/.test(url)) {
    const body = JSON.parse(route.request().postData() || '{}');
    decideCalls.push(body);
    const note = body.action === 'adopt'
      ? '已采纳 alpha 的改动：2 个文件进入主区'
      : body.action === 'discard'
        ? '已丢弃 alpha 的待审查改动（检出保留在 /tmp/a，未删除磁盘文件）'
        : '保留 alpha 的改动：分支 opc/wt/alpha，检出在 /tmp/a';
    return json({ ok: true, action: body.action, agentId: body.agentId, note });
  }
  if (/\/group-workspaces\/[^/]+\/review$/.test(url)) return json(REVIEW);
  if (/\/group-tasks$/.test(url)) return json({ tasks: TASKS, workspaces: WORKSPACES });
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

console.log('\n[1] 打开任务分区（审查区在它底部）');
ok((await page.locator('[data-chat-page]').count()) === 1, '会话页打开了');
await openOverflow();
const btn = page.locator('[data-chat-tasks]');
const box = await btn.boundingBox();
ok(!!box && box.width > 0, '「任务」按钮有可见几何', JSON.stringify(box));
if (box) {
  const hit = await page.evaluate(([x, y]) => {
    const el = document.elementFromPoint(x, y);
    return el?.closest('[data-chat-tasks]') ? 'tasks' : (el?.tagName || 'none');
  }, [box.x + box.width / 2, box.y + box.height / 2]);
  ok(hit === 'tasks', '按钮中心点真的命中它自己（不是被浮层盖住）', hit);
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await page.waitForTimeout(700);
}
ok((await page.locator('[data-panel-review]').count()) === 1, '审查区渲染出来了');

/** 2026-12-05：「待审查 N」原来是不可点的 span，用户点它以为能打开审查区。
 *  现在必须是真按钮，且鼠标中心命中自己；不做事件派发/force:true。 */
const jump = page.locator('[data-review-jump]');
ok((await jump.count()) === 1, '待审查徽标渲染为可点击入口');
const jumpBox = await jump.boundingBox();
ok(!!jumpBox && jumpBox.width > 0, '待审查入口有可见几何', JSON.stringify(jumpBox));
if (jumpBox) {
  const hit = await page.evaluate(([x, y]) => {
    const el = document.elementFromPoint(x, y);
    return el?.closest('[data-review-jump]') ? 'jump' : (el?.tagName || 'none');
  }, [jumpBox.x + jumpBox.width / 2, jumpBox.y + jumpBox.height / 2]);
  ok(hit === 'jump', '待审查入口中心点真的命中它自己（没有被浮层盖住）', hit);
  await page.mouse.click(jumpBox.x + jumpBox.width / 2, jumpBox.y + jumpBox.height / 2);
  const inView = await page.evaluate(() => {
    const r = document.querySelector('[data-panel-review]')?.getBoundingClientRect();
    return !!r && r.top < window.innerHeight && r.bottom > 0;
  });
  ok(inView, '点击后审查区在可视范围内（滚动跳转生效）');
}

const slotCount = await page.locator('[data-review-slot]').count();
ok(slotCount === 2, '槽位行数 = 快照槽位数', `${slotCount} 行`);

console.log('\n[2] 冲突：点名 + 采纳不可点');
const banner = await page.locator('[data-review-conflict]').innerText().catch(() => '');
ok(banner.includes('src/shared.ts'), '冲突横幅点名了共享文件', banner);
ok(/1/.test(banner), '冲突横幅带数量', banner);

const betaAdopt = page.locator('[data-review-adopt="beta"]');
ok((await betaAdopt.count()) === 1, '冲突成员也有「采纳」按钮（位置不跳）');
const betaDisabled = await betaAdopt.evaluate(el => el.disabled === true || el.getAttribute('disabled') !== null);
ok(betaDisabled, '冲突成员的「采纳」真的不可点（读 disabled，不看颜色）');
const betaBlocked = await page.locator('[data-review-slot="beta"] [data-review-blocked]').innerText().catch(() => '');
ok(betaBlocked.includes('同一文件'), '冲突成员写明受阻原因', betaBlocked);

const alphaAdopt = page.locator('[data-review-adopt="alpha"]');
const alphaDisabled = await alphaAdopt.evaluate(el => el.disabled === true || el.getAttribute('disabled') !== null);
ok(!alphaDisabled, '无冲突成员的「采纳」可点（否定式配肯定式）');

console.log('\n[3] 改动文件显示路径而不是 porcelain 原始行');
const filesText = await page.locator('[data-review-slot="alpha"] [data-review-files]').innerText();
ok(filesText.includes('src/a.ts') && filesText.includes('src/b.ts'), '文件清单显示真实路径', filesText.replace(/\n/g, ' | '));
ok(!/\?\?|^\s*M\s/m.test(filesText), '文件清单没有漏出 ?? / M 状态前缀', filesText.replace(/\n/g, ' | '));

console.log('\n[4] 丢弃：取消零请求，确认才发');
const before = decideCalls.length;
await page.locator('[data-review-discard="alpha"]').click();
await page.waitForTimeout(500);
const dialogVisible = await page.locator('.t-dialog:visible').count();
ok(dialogVisible === 1, '点「丢弃」弹出二次确认');
const dialogText = await page.locator('.t-dialog:visible').innerText().catch(() => '');
ok(dialogText.includes('alpha'), '确认框点名了要丢弃谁', dialogText.replace(/\n/g, ' ').slice(0, 80));

await page.locator('[data-review-discard-cancel]').click();
await page.waitForTimeout(500);
ok(decideCalls.length === before, '取消后没有发出任何决策请求（零请求）', `${before} → ${decideCalls.length}`);
ok((await page.locator('.t-dialog:visible').count()) === 0, '取消后确认框关闭');

await page.locator('[data-review-discard="alpha"]').click();
await page.waitForTimeout(400);
await page.locator('[data-review-discard-confirm]').click();
await page.waitForTimeout(700);
const discardCall = decideCalls[decideCalls.length - 1];
ok(decideCalls.length === before + 1, '确认后正好发出一条决策请求');
ok(discardCall?.action === 'discard', '请求动作是 discard', JSON.stringify(discardCall));
ok(discardCall?.confirm === true, '请求带 confirm:true（服务端那一半的前提）', JSON.stringify(discardCall));
// 二期：请求的定位字段是 slotKey（编排路径下是槽位 id）。夹具里槽位与
// Agent 同名，所以这里仍然期望 'alpha' —— 但它验的是「点哪一行就发哪一行」。
ok(discardCall?.slotKey === 'alpha', '请求点名 alpha（按槽位键）', JSON.stringify(discardCall));
ok(discardCall?.agentId === undefined, '请求不再带 agentId（定位只留一个字段，不双写）', JSON.stringify(discardCall));

console.log('\n[5] 采纳：请求形状 + 结果回群聊');
const beforeAdopt = decideCalls.length;
await page.locator('[data-review-adopt="alpha"]').click();
await page.waitForTimeout(900);
const adoptCall = decideCalls[decideCalls.length - 1];
ok(decideCalls.length === beforeAdopt + 1, '采纳发出了一条请求');
ok(adoptCall?.action === 'adopt' && adoptCall?.slotKey === 'alpha', '请求形状正确', JSON.stringify(adoptCall));

const notes = await page.locator('[data-note]').evaluateAll(els => els.map(e => e.textContent || ''));
ok(
  notes.some(t => t.includes('已采纳') && t.includes('alpha')),
  '决策结果落了一条群 note（关掉面板也找得到）',
  notes.slice(-2).join(' | ')
);

ok(errors.length === 0, '页面无未捕获异常', errors.slice(0, 2).join(' | '));

console.log(`\n=== ${pass}/${pass + fail} 通过 ===`);
await browser.close();
server.close();
process.exit(fail ? 1 : 0);
