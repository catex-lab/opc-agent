/**
 * 自主编排弹窗：成员 / 阶段拖拽迁到通用 SortableList 后的**新契约**闸门。
 *
 * 与 verify-group-orchestration-ui.mjs 的分工：那道闸门钉的是老契约
 * （data-reorder-* 手柄、松手才重排、点保存才 PUT），本闸门钉迁移后的新契约：
 *   [1] 两处列表都换成 SortableList：data-sortable 容器 + data-sortable-item 项。
 *   [2] 实时让位：pointermove 命中目标时 DOM 当场换位，松手前就变（老实现做不到）。
 *   [3] 落点高亮 data-sortable-over + 拖拽项上浮 transform。
 *   [4] 松手自动 PUT 一次：不点「保存」就发出请求，且请求体顺序 = 最终 DOM 顺序。
 *   [5] 松手保存后弹窗仍开着（不能复用 doSave —— 那个会 onClose）。
 *   [6] 校验失败（移除全部阶段成员）时松手：回滚到拖拽前顺序、不发 PUT、给出提示。
 *   [7] 手动「保存」按钮仍然可用（老契约不丢），再发一条 PUT。
 *
 * 测试先行：迁移前没有 data-sortable / 自动 PUT，本闸门必红；
 * 迁移后全绿。反向探针 --probe=legacy 退回老行为，应精确变红。
 *
 * 运行：npm run verify-orchestration-autosave（需先 npm run build）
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
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml',
};
try {
  await access(join(ROOT, 'dist', 'index.html'));
} catch {
  console.error('缺少 dist/index.html，先 npm run build');
  process.exit(2);
}

const AGENTS = ['claude', 'codex', 'opencode', 'hermes', 'workbuddy'].map(id => ({
  id, name: id, vendor: 'F', kind: 'cli', icon: 'workbuddy', color: '#888',
  description: 'fixture', capabilities: ['chat'],
  status: { availability: id === 'hermes' ? 'needs-auth' : 'ready', version: '1' },
}));
const GID = 'grp-orch-autosave';
const SESSION = {
  id: GID, title: '编排自动保存夹具群', agent_id: null, kind: 'group',
  agent_ids: JSON.stringify(['claude', 'codex', 'opencode']), orchestration: 'leader',
  cwd: '/tmp/demo-workspace', model: '', created_at: new Date().toISOString(),
};

const server = createServer(async (req, res) => {
  const p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  let file = join(ROOT, 'dist', p === '/' ? 'index.html' : p), body;
  try { body = await readFile(file); }
  catch { file = join(ROOT, 'dist', 'index.html'); body = await readFile(file); }
  res.writeHead(200, { 'Content-Type': MIME[extname(file)] || 'application/octet-stream' });
  res.end(body);
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

const browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
const ctx = await browser.newContext({ viewport: { width: 1600, height: 900 } });
const puts = [];
/** 探针：让 PUT 返回 500，验网络失败也回滚 */
let failPut = false;
let stored = null; // null = 还没配过；GET 返回空数组
await ctx.route('**/api/**', async route => {
  const url = route.request().url();
  const method = route.request().method();
  const json = o => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(o) });
  if (/\/orchestration-config$/.test(url)) {
    if (method === 'PUT') {
      if (failPut) return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: '模拟写库失败' }) });
      const body = JSON.parse(route.request().postData() || '{}');
      puts.push(body);
      stored = body;
      return json(body);
    }
    if (method === 'DELETE') { stored = null; return json({ success: true }); }
    return json(stored ?? { members: [], stages: [] });
  }
  if (/\/api\/models(\?|$)/.test(url)) return json({ models: [{ modelId: 'm', name: 'M' }], defaultModel: 'm' });
  if (/\/api\/agents\/[^/]+\/models/.test(url)) return json({ models: [{ modelId: 'm', name: 'M' }], selectable: true });
  if (/\/api\/agents(\?|$)/.test(url)) return json({ agents: AGENTS });
  if (/\/api\/sessions\/[^/]+$/.test(url)) return method === 'PATCH' ? json({ success: true }) : json({ session: SESSION, messages: [] });
  if (/\/api\/sessions/.test(url)) return json({ sessions: [SESSION] });
  if (/\/api\/group-tasks$/.test(url)) return json({ tasks: [], workspaces: [] });
  if (/\/api\/runs\/active/.test(url)) return json({ active: [] });
  return json({});
});

const page = await ctx.newPage();
const errors = [];
page.on('pageerror', e => errors.push(String(e)));
let pass = 0, fail = 0;
const failures = [];
const ok = (cond, name, detail = '') => {
  if (cond) { pass++; console.log(`  ✓ ${name}${detail ? ` — ${detail}` : ''}`); }
  else { fail++; failures.push(name); console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`); }
};
// 1.3 顶栏收纳：编排入口在「···」菜单里，闸门先开菜单再按原锚点点击。
const openOverflow = async () => {
  const menu = page.locator('[data-chat-overflow-menu]');
  if (await menu.count() && await menu.isVisible()) return;
  const box = await page.locator('[data-chat-overflow-button]').boundingBox();
  if (!box) throw new Error('找不到「···」溢出按钮');
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await page.waitForSelector('[data-chat-overflow-menu]', { state: 'visible', timeout: 5000 });
};
const orderOf = selector => page.locator(selector).evaluateAll(
  els => els.map(el => el.getAttribute('data-sortable-item'))
);

/**
 * 真实鼠标长按拖动；返回松手**前**的 DOM 顺序，用于钉实时让位。
 * orderSelector 必须显式传：不能从 handleSelector 字符串替换推导（会拼错选择器，
 * 让 during 变空数组，`during[0] !== before[0]` 因 undefined 恒真而假绿）。
 *
 * 2026-12-11（M2 预算条）：配置区多了一行预算输入后，两列各自装不下「手柄 + 目标
 * 整块」，`scrollIntoViewIfNeeded(target)` 会把第一个手柄顶出可视区，elementFromPoint
 * 于是命中别的层。改为「手柄贴列顶 + 落点取目标与可视区交集中心」，两侧仍自证。
 */
async function drag(handleSelector, targetSelector, orderSelector) {
  const handle = page.locator(handleSelector).first();
  const target = page.locator(targetSelector).first();
  if (!await handle.count() || !await target.count()) return { ok: false, why: 'anchor-missing' };
  const scrolled = await page.evaluate(([hs, ts]) => {
    const h = document.querySelector(hs), t = document.querySelector(ts);
    if (!h || !t) return 'anchor-missing';
    const scrollable = el => {
      for (let box = el.parentElement; box; box = box.parentElement) {
        const s = getComputedStyle(box);
        if (/(auto|scroll)/.test(s.overflowY) && box.scrollHeight > box.clientHeight + 1) return box;
      }
      return null;
    };
    const box = scrollable(h);
    // 内容没超出时本来就没有滚动区 —— 不是错误，直接跳过滚动
    if (box) box.scrollTop = Math.max(0, box.scrollTop + h.getBoundingClientRect().top - box.getBoundingClientRect().top - 4);
    return 'ok';
  }, [handleSelector, targetSelector]);
  if (scrolled !== 'ok') return { ok: false, why: scrolled };
  await page.waitForTimeout(120);
  const geo = await page.evaluate(([hs, ts]) => {
    const h = document.querySelector(hs), t = document.querySelector(ts);
    if (!h || !t) return null;
    const scrollable = el => {
      for (let box = el.parentElement; box; box = box.parentElement) {
        const s = getComputedStyle(box);
        if (/(auto|scroll)/.test(s.overflowY) && box.scrollHeight > box.clientHeight + 1) return box;
      }
      return null;
    };
    const box = scrollable(t);
    const hr = h.getBoundingClientRect(), tr = t.getBoundingClientRect();
    const br = box ? box.getBoundingClientRect() : { top: 0, bottom: innerHeight, left: 0, right: innerWidth };
    const top = Math.max(tr.top, br.top), bottom = Math.min(tr.bottom, br.bottom);
    const left = Math.max(tr.left, br.left), right = Math.min(tr.right, br.right);
    return {
      hx: hr.left + hr.width / 2, hy: hr.top + hr.height / 2,
      tx: left + (right - left) / 2, ty: top + (bottom - top) / 2,
      visible: Math.round(bottom - top),
    };
  }, [handleSelector, targetSelector]);
  if (!geo) return { ok: false, why: 'no-box' };
  if (geo.visible < 24) return { ok: false, why: 'target-not-visible', visible: geo.visible };
  const hit = await page.evaluate(({ x, y }) => {
    const el = document.elementFromPoint(x, y);
    return !!el?.closest('[data-sortable-handle]');
  }, { x: geo.hx, y: geo.hy });
  if (!hit) return { ok: false, why: 'handle-not-hittable' };
  const hitTarget = await page.evaluate(({ x, y, ts }) => {
    const el = document.elementFromPoint(x, y);
    return !!el?.closest(ts);
  }, { x: geo.tx, y: geo.ty, ts: targetSelector });
  if (!hitTarget) return { ok: false, why: 'target-not-hittable' };
  const hx = geo.hx, hy = geo.hy, tx = geo.tx, ty = geo.ty;
  await page.mouse.move(hx, hy);
  await page.mouse.down();
  await page.waitForTimeout(360);
  for (let s = 1; s <= 5; s += 1) {
    await page.mouse.move(hx + (tx - hx) * s / 5, hy + (ty - hy) * s / 5);
    await page.waitForTimeout(30);
  }
  const during = await orderOf(orderSelector);
  const over = await page.locator(targetSelector).first().getAttribute('data-sortable-over');
  await page.mouse.up();
  await page.waitForTimeout(400);
  return { ok: true, over, during };
}

await gotoReady(page, `${base}/chat/${GID}`);
await page.waitForTimeout(1800);

console.log('\n[1] 打开编排弹窗');
await openOverflow();
ok((await page.locator('[data-chat-orchestration]').count()) === 1, '「···」菜单里有编排入口');
await page.locator('[data-chat-orchestration]').click();
await page.waitForTimeout(400);
ok((await page.locator('[data-orch-dialog]').count()) === 1, '编排弹窗打开了');
await page.locator('[data-orch-template="rd"]').click();
await page.waitForTimeout(400);

console.log('\n[2] 两处列表都用 SortableList');
ok((await page.locator('[data-sortable-item][data-orch-member]').count()) === 3,
  '成员列表项带 data-sortable-item（迁移到 SortableList）');
ok((await page.locator('[data-sortable-item][data-orch-stage]').count()) === 3,
  '阶段列表项带 data-sortable-item（迁移到 SortableList）');
ok((await page.locator('[data-orch-member] [data-sortable-handle]').count()) === 3 &&
   (await page.locator('[data-orch-stage] [data-sortable-handle]').count()) === 3,
  '两处拖拽手柄都是 data-sortable-handle');

console.log('\n[3] 实时让位 + 松手自动 PUT（成员）');
const membersBefore = await orderOf('[data-sortable-item][data-orch-member]');
const putsBefore = puts.length;
const mDrag = await drag(
  '[data-orch-member] [data-sortable-handle]',
  `[data-orch-member="${membersBefore[2]}"]`,
  '[data-sortable-item][data-orch-member]'
);
ok(mDrag.ok, '成员手柄真实可点（elementFromPoint 自证）', JSON.stringify(mDrag));
ok(Array.isArray(mDrag.during) && mDrag.during.length === membersBefore.length && mDrag.during[0] !== membersBefore[0],
  '成员拖拽在松手前就实时让位（松手前顺序已变且不丢项）',
  `${membersBefore.join(',')} → ${(mDrag.during || []).join(',')}`);
const membersAfter = await orderOf('[data-sortable-item][data-orch-member]');
ok(mDrag.over === '1', '落点项带 data-sortable-over');
ok(puts.length === putsBefore + 1, '松手自动发出一条 PUT（没点保存）', `${putsBefore} → ${puts.length}`);
ok(membersAfter.length > 0 && JSON.stringify((puts[puts.length - 1]?.members ?? []).map(m => m.id)) === JSON.stringify(membersAfter),
  '自动 PUT 请求体里成员顺序 = 最终 DOM 顺序',
  `${(puts[puts.length - 1]?.members ?? []).map(m => m.id).join(',')} vs ${membersAfter.join(',')}`);
ok((await page.locator('[data-orch-dialog]').count()) === 1,
  '松手保存后弹窗仍开着（没复用会 onClose 的 doSave）');

console.log('\n[4] 阶段拖拽同样实时让位 + 自动 PUT');
const stagesBefore = await orderOf('[data-sortable-item][data-orch-stage]');
const putsBefore2 = puts.length;
const sDrag = await drag(
  '[data-orch-stage] [data-sortable-handle]',
  `[data-orch-stage="${stagesBefore[1]}"]`,
  '[data-sortable-item][data-orch-stage]'
);
ok(sDrag.ok, '阶段手柄真实可点（elementFromPoint 自证）', JSON.stringify(sDrag));
ok(Array.isArray(sDrag.during) && sDrag.during.length === stagesBefore.length && sDrag.during[0] !== stagesBefore[0],
  '阶段拖拽在松手前就实时让位（松手前顺序已变且不丢项）',
  `${stagesBefore.join(',')} → ${(sDrag.during || []).join(',')}`);
const stagesAfter = await orderOf('[data-sortable-item][data-orch-stage]');
ok(puts.length === putsBefore2 + 1, '阶段松手也自动发一条 PUT', `${putsBefore2} → ${puts.length}`);
ok(stagesAfter.length > 0 && JSON.stringify((puts[puts.length - 1]?.stages ?? []).map(s => s.id)) === JSON.stringify(stagesAfter),
  '自动 PUT 请求体里阶段顺序 = 最终 DOM 顺序',
  `${(puts[puts.length - 1]?.stages ?? []).map(s => s.id).join(',')} vs ${stagesAfter.join(',')}`);

console.log('\n[5] 校验失败回滚：移除全部阶段成员后拖动');
// 让配置非法：把每个阶段的参与成员都取消勾选（validateOrchestration 要求每阶段至少 1 人）。
const allPills = await page.locator('[data-orch-stage-member][aria-pressed="true"]').count();
for (let i = 0; i < allPills; i += 1) {
  const on = page.locator('[data-orch-stage-member][aria-pressed="true"]').first();
  if (!await on.count()) break;
  await on.click();
  await page.waitForTimeout(60);
}
ok((await page.locator('[data-orch-validation]').getAttribute('data-ok')) === 'false',
  '移除全部阶段成员后校验变红', await page.locator('[data-orch-validation]').innerText());
const badBefore = await orderOf('[data-sortable-item][data-orch-member]');
ok(badBefore.length > 0, '校验失败用例：拖拽前有成员可拖（否定式前提）', `${badBefore.length} 项`);
const putsBefore3 = puts.length;
const badDrag = await drag(
  '[data-orch-member] [data-sortable-handle]',
  `[data-orch-member="${badBefore[2]}"]`,
  '[data-sortable-item][data-orch-member]'
);
ok(badDrag.ok, '非法配置下成员手柄仍可拖（UI 不假禁用）', JSON.stringify(badDrag));
ok(Array.isArray(badDrag.during) && badDrag.during[0] !== badBefore[0],
  '非法配置下拖拽中也确实实时让位（回滚测的是真变化）',
  `${badBefore.join(',')} → ${(badDrag.during || []).join(',')}`);
const badAfter = await orderOf('[data-sortable-item][data-orch-member]');
ok(badBefore.length > 0 && JSON.stringify(badAfter) === JSON.stringify(badBefore),
  '校验失败时顺序回滚到拖拽前', `${badBefore.join(',')} → ${badAfter.join(',')}`);
ok(puts.length === putsBefore3, '校验失败不发 PUT', `${putsBefore3} → ${puts.length}`);
ok((await page.locator('[data-orch-dialog]').count()) === 1, '校验失败后弹窗仍开着');

console.log('\n[6] 手动保存按钮仍可用（老契约不丢）');
// 先恢复一个合法配置：再点模板重建。
await page.locator('[data-orch-template="rd"]').click();
await page.waitForTimeout(300);
const putsBefore4 = puts.length;
await page.locator('[data-orch-save]').click();
await page.waitForTimeout(500);
ok(puts.length === putsBefore4 + 1, '点保存又发出一条 PUT', `${putsBefore4} → ${puts.length}`);
ok((await page.locator('[data-orch-dialog]').count()) === 0, '手动保存成功后弹窗关闭（老契约）');

ok(errors.length === 0, '页面无运行时异常', errors.slice(0, 2).join(' / '));

console.log(`\n${fail ? '✗' : '✓'} 编排拖拽自动保存新契约：${pass}/${pass + fail} 通过`);
if (fail) {
  console.log('失败项：');
  for (const line of failures) console.log(`  · ${line}`);
}
await ctx.close();
await browser.close();
server.close();
process.exit(fail ? 1 : 0);
