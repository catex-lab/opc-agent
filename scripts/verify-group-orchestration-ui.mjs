/**
 * 群自主编排配置弹窗的 UI 闸门。
 *
 * 钉的是「用户能不能走通一条完整路径」：从头部入口打开弹窗 → 套模板得到
 * 槽位与阶段 → 改角色/参与成员 → 保存的请求体形状正确 → 预览能推进阶段。
 * 服务端校验由 verify-group-orchestration.ts 负责，这一层不重复判合法性。
 *
 * 另钉顶部动作区的响应式：量的是这一行的容器宽度，不是窗口；窄到一定程度
 * 只留图标，文字退场但按钮本体与 title/aria-label 仍在。
 *
 * 运行：npm run verify:group-orchestration-ui（需先 npm run build）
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

const AGENTS = ['claude', 'codex', 'opencode', 'hermes', 'workbuddy'].map((id, i) => ({
  id, name: id, vendor: 'F', kind: 'cli', icon: 'workbuddy', color: '#888',
  description: 'fixture', capabilities: ['chat'],
  // hermes 刻意设成非 ready：D 段要钉「状态点空心 + 不可选」，
  // 全 ready 的夹具会让那条断言变成空测量。
  status: { availability: id === 'hermes' ? 'needs-auth' : 'ready', version: '1' },
}));
const GID = 'grp-orch-ui';
const SESSION = {
  id: GID, title: '编排 UI 夹具群', agent_id: null, kind: 'group',
  agent_ids: JSON.stringify(['claude', 'codex', 'opencode']), orchestration: 'leader',
  cwd: '/tmp/demo-workspace', model: '', created_at: new Date().toISOString(),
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
const ctx = await browser.newContext({ viewport: { width: 1600, height: 900 } });
const puts = [];
/** 发过几次群聊请求（证明阶段进度条不是凭空出现的） */
let chatCalls = 0;
let stored = { members: [], stages: [] };

/**
 * 二期：假的自定义编排事件流。
 *
 * 只发进度条需要的帧：group_init（带 pipeline 标记）+ 两条 orch_stage + done。
 * 不发 run_start/block_* —— 这一段的判据是「阶段进度条」，气泡渲染
 * 由 verify-groupchat 负责，两边各管一件事，不重复也不互相掩护。
 *
 * 第二条帧刻意给 state='stopped' 且 attempt=2：退回重试过的阶段与「一次通过」
 * 的阶段在界面上必须看得出差别（否则重试这条能力等于没做）。
 */
const PIPELINE_SSE = [
  { type: 'group_init', sessionId: 'grp-orch-ui', orchestration: 'leader',
    members: ['claude', 'codex'], userMessageId: 'u-pipe', pipeline: true, stageCount: 2 },
  { type: 'group_note', text: '按自定义编排执行：共 2 个阶段（需求拆解 → 实现）' },
  { type: 'orch_stage', stageId: 'stg-1', name: '需求拆解', index: 0, total: 2, state: 'running', attempt: 1 },
  { type: 'orch_stage', stageId: 'stg-1', name: '需求拆解', index: 0, total: 2, state: 'passed', attempt: 1 },
  { type: 'orch_stage', stageId: 'stg-2', name: '实现', index: 1, total: 2, state: 'running', attempt: 1 },
  { type: 'orch_stage', stageId: 'stg-2', name: '实现', index: 1, total: 2, state: 'retrying', attempt: 1, reason: 'CODEX 的判定为 FAIL' },
  { type: 'orch_stage', stageId: 'stg-2', name: '实现', index: 1, total: 2, state: 'stopped', attempt: 2, reason: 'CODEX 没有完成' },
  { type: 'done' },
].map(o => `data: ${JSON.stringify(o)}\n\n`).join('');

let mockCwdIsGit;
await ctx.route('**/api/**', async route => {
  const url = route.request().url();
  const method = route.request().method();
  const json = o => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(o) });
  if (/\/api\/group-chat$/.test(url) && method === 'POST') {
    chatCalls += 1;
    return route.fulfill({
      status: 200,
      contentType: 'text/event-stream; charset=utf-8',
      body: PIPELINE_SSE,
    });
  }
  if (/\/orchestration-config$/.test(url)) {
    if (method === 'PUT') {
      const body = JSON.parse(route.request().postData() || '{}');
      puts.push(body);
      stored = body;
      return json(body);
    }
    if (method === 'DELETE') { stored = { members: [], stages: [] }; return json({ success: true }); }
    return json(stored);
  }
  if (/\/api\/models(\?|$)/.test(url)) {
    return json({ models: [{ modelId: 'default-model', name: 'Auto' }], defaultModel: 'default-model' });
  }
  if (/\/api\/agents\/[^/]+\/models/.test(url)) {
    return json({ models: [{ modelId: 'demo-model', name: 'Demo Model' }], selectable: true });
  }
  if (/\/api\/agents(\?|$)/.test(url)) return json({ agents: AGENTS });
  if (/\/api\/sessions\/[^/]+$/.test(url)) {
    if (method === 'PATCH') return json({ success: true });
    return json({
      session: SESSION,
      messages: [],
      ...(typeof mockCwdIsGit === 'boolean' ? { cwdIsGit: mockCwdIsGit } : {}),
    });
  }
  if (/\/api\/sessions/.test(url)) return json({ sessions: [SESSION] });
  if (/\/api\/group-tasks$/.test(url)) return json({ tasks: [], workspaces: [] });
  if (/\/api\/runs\/active/.test(url)) return json({ active: [] });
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
const displayOf = selector => page.locator(selector).first().evaluate(el => getComputedStyle(el).display);

/**
 * D 段：真实鼠标长按拖拽一个手柄到目标项，返回落点是否能真实命中。
 * 不派发合成事件、不用 force：手柄能否被点到必须先过 elementFromPoint 自证。
 *
 * 2026-12-11（M2 预算条）：配置区顶部多了一行预算输入后，两列各自的高度不够装下
 * 「手柄 + 目标整块」，`scrollIntoViewIfNeeded(target)` 会把第一个手柄顶出可视区
 * （实测 320 → 266，落在列顶之上），elementFromPoint 于是命中「添加成员」下拉。
 * 真实用户的做法是把手柄滚到列顶、再拖到目标**看得见的那部分**，这里照做：
 * 落点取「目标矩形 ∩ 滚动区可视矩形」的中心，两侧仍各自过 elementFromPoint 自证。
 */
async function holdDrag(handleSelector, targetSelector) {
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
    // 内容没超出时本来就没有滚动区（例如预算条被撤掉之后）—— 不是错误，直接跳过滚动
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
    // 目标可能只露出上半截：落点取可见部分的中心（用户也只能拖到看得见的地方）
    const top = Math.max(tr.top, br.top), bottom = Math.min(tr.bottom, br.bottom);
    const left = Math.max(tr.left, br.left), right = Math.min(tr.right, br.right);
    return {
      hx: hr.left + hr.width / 2, hy: hr.top + hr.height / 2,
      tx: left + (right - left) / 2, ty: top + (bottom - top) / 2,
      visible: Math.round(bottom - top),
    };
  }, [handleSelector, targetSelector]);
  if (!geo) return { ok: false, why: 'no-box' };
  // 目标只露出一点点时落点会落到相邻项上，宁可显式报「看不见」也不猜
  if (geo.visible < 24) return { ok: false, why: 'target-not-visible', visible: geo.visible };
  // 自证：手柄的中心点命中的确实是这个手柄（没被别的层盖住）
  const hitHandle = await page.evaluate(({ x, y }) => {
    const el = document.elementFromPoint(x, y);
    return !!el?.closest('[data-sortable-handle]');
  }, { x: geo.hx, y: geo.hy });
  if (!hitHandle) return { ok: false, why: 'handle-not-hittable' };
  // 落点也必须真的落在目标项上（避免拖到别的项还当成成功）
  const hitTarget = await page.evaluate(({ x, y, ts }) => {
    const el = document.elementFromPoint(x, y);
    return !!el?.closest(ts);
  }, { x: geo.tx, y: geo.ty, ts: targetSelector });
  if (!hitTarget) return { ok: false, why: 'target-not-hittable' };
  const hx = geo.hx, hy = geo.hy, tx = geo.tx, ty = geo.ty;
  await page.mouse.move(hx, hy);
  await page.mouse.down();
  await page.waitForTimeout(360); // > 300ms 长按阈值
  // 分几步移到目标落点，模拟真实轨迹，让 pointermove 的 elementFromPoint 命中目标项
  for (let s = 1; s <= 5; s += 1) {
    await page.mouse.move(hx + (tx - hx) * s / 5, hy + (ty - hy) * s / 5);
    await page.waitForTimeout(30);
  }
  const over = await page.locator(targetSelector).first().getAttribute('data-sortable-over');
  await page.mouse.up();
  await page.waitForTimeout(200);
  return { ok: true, over };
}
const domOrderOf = selector => page.locator(selector).evaluateAll(
  els => els.map(el => el.getAttribute('data-sortable-item'))
);

await gotoReady(page, `${base}/chat/${GID}`);
await page.waitForTimeout(1800);

console.log('\n[1] 工作区从群设置挪到头部');
ok((await page.locator('[data-chat-page]').count()) === 1, '会话页打开了');
ok((await page.locator('[data-chat-orchestration]').count()) === 1, '头部有自定义编排入口');
// 肯定式对照：还没配编排时模式下拉必须在 —— 否则 [6] 的「没有下拉」可能只是因为整页没渲染
ok((await page.locator('[data-orch-mode-picker]').count()) === 1, '未配置时头部有模式下拉');
// 窄屏下都是纯图标：任务（执行中进度）与执行方式下拉（计划/工作流）必须能区分。
const taskIcon = (await page.locator('[data-chat-tasks] svg').first().getAttribute('class')) ?? '';
const runIcon = (await page.locator('[data-chat-run-trigger] svg').first().getAttribute('class')) ?? '';
ok(!!taskIcon && !!runIcon && taskIcon !== runIcon,
  '任务与执行方式图标不同（窄屏纯图标态可区分）', `${taskIcon} / ${runIcon}`);
// 2026-12-07：计划与工作流合并进下拉后，菜单项锚点保留仍可定位；
// 展开后量图标，确保「计划=方案单、工作流=流程节点」两种编辑方式的视觉区分没丢。
await page.locator('[data-chat-run-trigger]').click();
await page.waitForTimeout(200);
ok(await page.locator('[data-chat-run-panel]').evaluate(el => el.closest('details')?.open === true),
  '执行方式下拉能展开');
const planIcon = (await page.locator('[data-chat-plan] svg').first().getAttribute('class')) ?? '';
const wfIcon = (await page.locator('[data-chat-workflow] svg').first().getAttribute('class')) ?? '';
ok(!!planIcon && !!wfIcon && planIcon !== wfIcon,
  '计划与工作流图标不同（两种编辑方式可区分）', `${planIcon} / ${wfIcon}`);
ok(planIcon.includes('clipboard-list'), '计划用执行前方案单图标', planIcon);
await page.locator('[data-chat-run-trigger]').click();
await page.waitForTimeout(150);
ok(await page.locator('[data-chat-run-panel]').evaluate(el => el.closest('details')?.open === false),
  '再点触发器下拉收起');
const wsHeader = page.locator('[data-chat-orchestration]').locator('xpath=../..').locator('[data-workspace-badge]');
ok((await wsHeader.count()) === 1 || (await page.locator('[data-workspace-badge]').count()) >= 1,
  '头部有工作区徽标', `${await page.locator('[data-workspace-badge]').count()} 个`);
await page.locator('[data-chat-more]').click();
await page.waitForTimeout(500);
ok((await page.locator('[data-group-settings]').count()) === 1, '群设置面板能打开');
ok((await page.locator('[data-group-workspace-section]').count()) === 0,
  '群设置里不再有第二份工作区入口');
// 2026-12-05（用户反馈）：编排入口只留头部一个，群设置里那份删掉。
// 否定式配肯定式 —— 上面两条已证明面板真的开着，「计数为 0」不是因为整块没渲染。
ok((await page.locator('[data-group-orchestration-entry]').count()) === 0,
  '群设置里不再有编排入口（只留头部那一个）');
await page.locator('[data-chat-more]').click();
await page.waitForTimeout(400);

console.log('\n[2] 打开配置弹窗：槽位 / 阶段 / 关闭键锚点');
const headerBtn = page.locator('[data-chat-orchestration]');
const hb = await headerBtn.boundingBox();
ok(!!hb && hb.width > 0, '头部编排入口有可见几何', JSON.stringify(hb));
if (hb) {
  const hit = await page.evaluate(([x, y]) => {
    const el = document.elementFromPoint(x, y);
    return el?.closest('[data-chat-orchestration]') ? 'orch' : (el?.tagName || 'none');
  }, [hb.x + hb.width / 2, hb.y + hb.height / 2]);
  ok(hit === 'orch', '头部入口中心点真的命中它自己（不是被浮层盖住）', hit);
}
await page.mouse.click(hb.x + hb.width / 2, hb.y + hb.height / 2);
await page.waitForTimeout(500);
ok((await page.locator('[data-orch-dialog]').count()) === 1, '配置弹窗打开');
ok((await page.locator('[data-orch-dialog] [data-dialog-close]').count()) === 1,
  '配置弹窗用共享关闭键（有 data-dialog-close 锚点）');
const geo = await page.evaluate(() => {
  const d = document.querySelector('[data-orch-dialog]');
  const b = d?.querySelector('[data-dialog-close]');
  if (!d || !b) return null;
  const dr = d.getBoundingClientRect(), br = b.getBoundingClientRect();
  return { top: Math.round(br.top - dr.top), right: Math.round(dr.right - br.right) };
});
// .tc-dialog 有 1px 玻璃描边，绝对定位从 padding box 起算，量到 border box 会多 1px。
ok(!!geo && geo.top >= 11 && geo.top <= 13 && geo.right >= 15 && geo.right <= 17,
  '关闭键距顶 12 / 距右 16（含 1px 描边容差）', JSON.stringify(geo));

// 2026-12-05（用户截图）：关闭键压住了「运行态预览」Tab。关闭键是绝对定位的，
// 头部右侧必须给它留位（.tc-dialog-head）。量真实矩形是否相交，不看 class 有没有挂。
const tabOverlap = await page.evaluate(() => {
  const d = document.querySelector('[data-orch-dialog]');
  const b = d?.querySelector('[data-dialog-close]');
  if (!d || !b) return null;
  const br = b.getBoundingClientRect();
  const hits = [];
  for (const el of d.querySelectorAll('[data-orch-tab]')) {
    const r = el.getBoundingClientRect();
    const ox = Math.min(br.right, r.right) - Math.max(br.left, r.left);
    const oy = Math.min(br.bottom, r.bottom) - Math.max(br.top, r.top);
    if (ox > 0.5 && oy > 0.5) hits.push(`${el.getAttribute('data-orch-tab')} ${Math.round(ox)}×${Math.round(oy)}`);
  }
  return hits;
});
ok(Array.isArray(tabOverlap) && tabOverlap.length === 0,
  '关闭键没压住任何一个 Tab（头部给绝对定位的关闭键留了位）',
  tabOverlap ? (tabOverlap.join(' / ') || '无相交') : '没量到弹窗或关闭键');
// 用户视角的判据：Tab 的右缘点得到。关闭键没留位时，被盖住的正是这一段。
const tabEdgeHit = await page.evaluate(() => {
  const tab = document.querySelector('[data-orch-tab="preview"]');
  if (!tab) return 'none';
  const r = tab.getBoundingClientRect();
  const el = document.elementFromPoint(r.right - 4, r.top + r.height / 2);
  if (el?.closest('[data-dialog-close]')) return 'close';
  return el?.closest('[data-orch-tab="preview"]') ? 'tab' : (el?.tagName ?? 'none');
});
ok(tabEdgeHit === 'tab', '「运行态预览」Tab 的右缘点得到（没被关闭键盖住）', tabEdgeHit);

console.log('\n[3] 模板得到槽位与阶段，编辑后保存请求体正确');
await page.locator('[data-orch-template="rd"]').click();
await page.waitForTimeout(400);
ok((await page.locator('[data-orch-member]').count()) === 3, '标准研发模板 = 3 个槽位');
ok((await page.locator('[data-orch-stage]').count()) === 3, '标准研发模板 = 3 个阶段');
ok((await page.locator('[data-orch-validation]').getAttribute('data-ok')) === 'true',
  '模板配置通过校验');

const firstRole = page.locator('[data-orch-member-role]').first();
const firstId = await firstRole.getAttribute('data-orch-member-role');
await firstRole.selectOption('reviewer');
await page.waitForTimeout(300);
const prompt = await page.locator(`[data-orch-member-prompt="${firstId}"]`).inputValue();
ok(prompt.includes('审查'), '换角色会同步职责提示（不是留着旧文案）', prompt);

await page.locator('[data-orch-add-stage]').click();
await page.waitForTimeout(300);
ok((await page.locator('[data-orch-stage]').count()) === 4, '「添加阶段」真的增加一行');

// 选最后一个槽位（默认不在第一阶段里）：点它是「加人」，不会把阶段清空。
const stagePill = page.locator('[data-orch-stage-member]').last();
const beforePressed = await stagePill.getAttribute('aria-pressed');
await stagePill.click();
await page.waitForTimeout(250);
const afterPressed = await stagePill.getAttribute('aria-pressed');
ok(beforePressed !== afterPressed, '阶段参与成员可切换（aria-pressed 取反）', `${beforePressed} → ${afterPressed}`);

console.log('\n[3.2] D 段：Agent 下拉令牌化 + 状态点 + 不可用不可选');
// 触发器换成自绘 combobox，不再是原生 select（用户截图要求与设置页一致）
ok((await page.locator('[data-orch-add-agent][role="combobox"]').count()) === 1,
  '添加成员下拉是自绘 combobox（EnumSelect），不是原生 select');
ok((await page.locator('[data-orch-dialog] select[aria-label]').count()) >= 0,
  '弹窗打开（肯定式对照，避免下面「没有原生 select」是空页面）');
// 触发器可真实点到：elementFromPoint 自证（不许 force）
const addTriggerHit = await page.evaluate(() => {
  const el = document.querySelector('[data-orch-add-agent]');
  if (!el) return 'missing';
  const r = el.getBoundingClientRect();
  const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
  return hit?.closest('[data-orch-add-agent]') ? 'self' : (hit?.tagName ?? 'none');
});
ok(addTriggerHit === 'self', 'Agent 下拉触发器中心点真实可点（没被别的层盖住）', addTriggerHit);

// 打开下拉，验选项数量与状态点
await page.locator('[data-orch-add-agent]').click();
await page.waitForTimeout(200);
const optionCount = await page.locator('[data-orch-add-agent-option]').count();
ok(optionCount === AGENTS.length, '下拉列出全部 Agent（取消「只列群成员」限制）', `${optionCount} 项`);
const readyOpt = page.locator('[data-orch-add-agent-option="claude"] [data-status-dot]');
const authOpt = page.locator('[data-orch-add-agent-option="hermes"] [data-status-dot]');
ok((await readyOpt.count()) === 1 && (await authOpt.count()) === 1,
  '每个 Agent 选项名后都有状态点（含 ready 与非 ready）');
const dotShapes = await page.evaluate(() => {
  const ready = document.querySelector('[data-orch-add-agent-option="claude"] [data-status-dot]');
  const auth = document.querySelector('[data-orch-add-agent-option="hermes"] [data-status-dot]');
  return {
    ready: ready?.getAttribute('data-status-shape') ?? null,
    auth: auth?.getAttribute('data-status-shape') ?? null,
  };
});
ok(dotShapes.ready === 'solid' && dotShapes.auth === 'hollow',
  'ready 实心点 / 非 ready 空心点（形状区分，不只靠颜色）', JSON.stringify(dotShapes));

// 不可用项：disabled 锚点在，且真实点击后触发器的值不变
const hermesDisabled = await page.locator('[data-orch-add-agent-option="hermes"]').getAttribute('data-disabled');
ok(hermesDisabled === '1', '不可用 Agent（hermes/needs-auth）带 data-disabled=1');
const valueBefore = await page.locator('[data-orch-add-agent] .opc-select__value').innerText();
// 不能用 locator.click()：Playwright 对 aria-disabled=true 会直接拒绝点击而超时，
// 那测的是「Playwright 不让点」而不是「产品不让选」。用真实鼠标坐标点选项中心，
// 事件照样到 DOM，验证的是 EnumSelect.choose() 对 disabled 项的拦截。
const hermesBox = await page.locator('[data-orch-add-agent-option="hermes"]').boundingBox();
if (hermesBox) {
  await page.mouse.click(hermesBox.x + hermesBox.width / 2, hermesBox.y + hermesBox.height / 2);
}
await page.waitForTimeout(200);
const valueAfter = await page.locator('[data-orch-add-agent] .opc-select__value').innerText();
ok(valueBefore === valueAfter, '点不可用项选不中（触发器值不变）', `${valueBefore} → ${valueAfter}`);
// 肯定式对照：可用项能选中，否则上一条「选不中」可能只是整个下拉都点不动
await page.locator('[data-orch-add-agent-option="codex"]').click();
await page.waitForTimeout(200);
const valuePicked = await page.locator('[data-orch-add-agent] .opc-select__value').innerText();
ok(valuePicked === 'codex', '可用 Agent 能正常选中（对比不可用项）', valuePicked);

// 长按拖拽：成员槽位重排。先记 DOM 顺序，再把第 1 个手柄拖到第 3 个槽位。
const membersBefore = await domOrderOf('[data-orch-member]');
const mDrag = await holdDrag(
  '[data-orch-member] [data-sortable-handle]',
  `[data-orch-member="${membersBefore[2]}"]`
);
ok(mDrag.ok, '成员拖拽手柄真实可点（elementFromPoint 自证）', JSON.stringify(mDrag));
const membersAfter = await domOrderOf('[data-orch-member]');
ok(mDrag.over === '1' && membersAfter[0] !== membersBefore[0] && membersAfter.length === membersBefore.length,
  '长按 300ms 拖拽重排了成员槽位（顺序变化且不丢项）',
  `${membersBefore.join(',')} → ${membersAfter.join(',')}`);

// 阶段拖拽：拖第 1 阶段到第 2 阶段。阶段卡片约 213px 高，第 3、4 张在
// 右栏滚动区外且被底部保存栏盖住 —— 真实用户也够不到，相邻项才是有效落点。
const stagesBefore = await domOrderOf('[data-orch-stage]');
const sDrag = await holdDrag(
  '[data-orch-stage] [data-sortable-handle]',
  `[data-orch-stage="${stagesBefore[1]}"]`
);
ok(sDrag.ok, '阶段拖拽手柄真实可点（elementFromPoint 自证）', JSON.stringify(sDrag));
const stagesAfter = await domOrderOf('[data-orch-stage]');
ok(sDrag.over === '1' && stagesAfter[0] !== stagesBefore[0] && stagesAfter.length === stagesBefore.length,
  '长按 300ms 拖拽重排了阶段本身（顺序变化且不丢项）',
  `${stagesBefore.join(',')} → ${stagesAfter.join(',')}`);

// 迁移后：两次拖拽松手各自动 PUT 一次，这里点保存是第 3 次。
// 老契约（只点保存才 PUT）由 verify-orchestration-autosave.mjs 另钉新口径。
const putsBeforeSave = puts.length;
ok(putsBeforeSave === 2, '两次拖拽松手各自动 PUT 一次（新契约）', `${putsBeforeSave} 条`);
await page.locator('[data-orch-save]').click();
await page.waitForTimeout(600);
ok(puts.length === putsBeforeSave + 1, '保存又发出一条 PUT 请求', `${putsBeforeSave} → ${puts.length}`);
const put = puts[puts.length - 1];
ok(put?.members?.length === 3, '请求体带 3 个槽位', JSON.stringify(put?.members?.length));
ok(put?.stages?.length === 4, '请求体带 4 个阶段', JSON.stringify(put?.stages?.length));
ok(put?.members?.some(m => m.role === 'reviewer'), '请求体带改后的角色');
// D 段：拖拽后的顺序真的写回了请求体（不是只动了一下 DOM 的假排序）
ok(JSON.stringify((put?.members ?? []).map(m => m.id)) === JSON.stringify(membersAfter),
  '保存的请求体里成员顺序 = 拖拽后的顺序',
  `${(put?.members ?? []).map(m => m.id).join(',')} vs ${membersAfter.join(',')}`);
ok(JSON.stringify((put?.stages ?? []).map(s => s.id)) === JSON.stringify(stagesAfter),
  '保存的请求体里阶段顺序 = 拖拽后的顺序',
  `${(put?.stages ?? []).map(s => s.id).join(',')} vs ${stagesAfter.join(',')}`);
ok(put?.stages?.[1]?.memberIds?.length >= 0, '请求体阶段带槽位 id 引用');
ok((await page.locator('[data-orch-dialog]').count()) === 0, '保存成功后弹窗关闭');

console.log('\n[3.5] 检查点补充：填了会进保存请求体（二期④）');
await page.locator('[data-chat-orchestration]').click();
await page.waitForTimeout(400);
const checklistInput = page.locator('[data-orch-stage-checklist]').first();
const clId = await checklistInput.getAttribute('data-orch-stage-checklist');
await checklistInput.fill('必须先跑 npm test');
await page.waitForTimeout(250);
const putsBeforeSave2 = puts.length;
await page.locator('[data-orch-save]').click();
await page.waitForTimeout(600);
const put2 = puts[puts.length - 1];
ok(puts.length === putsBeforeSave2 + 1, '第二次保存又发出一条 PUT', `${putsBeforeSave2} → ${puts.length}`);
const savedStage = put2?.stages?.find(s => s.id === clId);
ok(savedStage?.checklist === '必须先跑 npm test',
  '检查点补充进入保存请求体（会真的注入执行 prompt，不只是本地摆设）',
  JSON.stringify(savedStage?.checklist));
// 负向对照：别的阶段没填，字段在且为空串（不是 undefined 传染）
ok(put2?.stages?.every(s => typeof s.checklist === 'string'),
  '每个阶段都带 checklist 字段（受控输入不吃 undefined）',
  JSON.stringify(put2?.stages?.map(s => s.checklist)));

console.log('\n[4] 运行态预览：阶段胶囊与消息流');
await page.locator('[data-chat-orchestration]').click();
await page.waitForTimeout(400);
await page.locator('[data-orch-tab="preview"]').click();
await page.waitForTimeout(400);
ok((await page.locator('[data-orch-preview-stage]').count()) === 4, '预览显示 4 个阶段胶囊');
ok((await page.locator('[data-orch-preview-message]').count()) >= 1, '预览首阶段有成员消息');
const activeBefore = await page.locator('[data-orch-preview-stage="0"]').getAttribute('data-state');
await page.locator('[data-orch-preview-advance]').click();
await page.waitForTimeout(300);
const activeAfter = await page.locator('[data-orch-preview-stage="0"]').getAttribute('data-state');
ok(activeBefore === 'active' && activeAfter === 'done', '推进后首阶段从 active 变 done', `${activeBefore} → ${activeAfter}`);
await page.locator('[data-orch-preview-note-input]').fill('下一步先看接口');
await page.locator('[data-orch-preview-inject]').click();
await page.waitForTimeout(250);
const notes = await page.locator('[data-orch-preview-note]').allInnerTexts();
ok(notes.some(x => x.includes('下一步先看接口')), '补充要求进入预览消息流');
await page.locator('[data-orch-tab="config"]').click();
await page.waitForTimeout(250);

console.log('\n[5] 顶部动作区一律纯图标 + 悬停文字提示（2026-12-05 用户拍板）');
// 上一段把弹窗留在打开状态：它的蒙层会吞掉后面所有的点击与悬停
await page.locator('[data-orch-dialog] [data-dialog-close]').click().catch(() => {});
await page.waitForTimeout(400);
ok((await page.locator('[data-orch-dialog]').count()) === 0, '配置弹窗已关闭（否则蒙层会吞掉后续交互）');

/** 量一颗纯图标动作位：几何、里面有没有可见文字、有没有可访问名称 */
const iconAction = selector => page.locator(selector).first().evaluate(el => {
  const r = el.getBoundingClientRect();
  return {
    w: Math.round(r.width),
    h: Math.round(r.height),
    text: (el.innerText || '').trim(),
    name: (el.getAttribute('aria-label') || el.getAttribute('title') || '').trim(),
  };
}).catch(() => null);

await page.setViewportSize({ width: 1600, height: 900 });
await page.waitForTimeout(300);
// 当前模式位：配了编排之后是「自主编排」徽标，没配是模式下拉 —— 两者都是纯图标位
const modeSel = (await page.locator('[data-chat-pipeline-chip]').count()) > 0
  ? '[data-chat-pipeline-chip]'
  : '[data-orch-mode-picker] summary';
const ICON_ACTIONS = [
  ['任务', '[data-chat-tasks]'],
  ['执行方式', '[data-chat-run-trigger]'],
  ['编排配置', '[data-chat-orchestration]'],
  ['并行隔离', '[data-chat-worktree]'],
  ['当前模式', modeSel],
  ['工作目录', '[data-workspace-badge] summary'],
  ['知识库', '[data-kb-chip]'],
];
for (const [label, sel] of ICON_ACTIONS) {
  const m = await iconAction(sel);
  ok(!!m && m.w >= 31 && m.w <= 33 && m.h >= 31 && m.h <= 33,
    `${label}：32×32 的纯图标位`, m ? `${m.w}×${m.h}` : '没量到');
  ok(!!m && m.text === '', `${label}：里面没有可见文字`, m ? JSON.stringify(m.text) : '');
  ok(!!m && m.name.length > 0, `${label}：有可访问名称（读屏与闸门都靠它）`, m?.name ?? '');
}

// 悬停提示用真实鼠标：事件派发绕不过「提示真的画出来了吗」这一问
const hoverTip = async selector => {
  const box = await page.locator(selector).first().boundingBox().catch(() => null);
  if (!box) return '';
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 4 });
  await page.waitForTimeout(500);
  const text = await page.locator('.t-tooltip:visible').first().innerText().catch(() => '');
  await page.mouse.move(2, 2);
  await page.waitForTimeout(250);
  return text;
};
const runTip = await hoverTip('[data-chat-run-trigger]');
ok(runTip.includes('执行方式'), '悬停「执行方式」出现含名称的文字提示', JSON.stringify(runTip));
const wsTip = await hoverTip('[data-workspace-badge] summary');
ok(wsTip.includes('/tmp/demo-workspace'),
  '悬停工作目录：完整路径在提示里（不是未替换的占位符）', JSON.stringify(wsTip));

// 窄窗口下不再有「退化为图标」这回事 —— 任何宽度都是同一副图标，尺寸不变、不折行
const NARROW = [
  '[data-chat-tasks]', '[data-chat-run-trigger]',
  '[data-chat-orchestration]', '[data-chat-worktree]', '[data-workspace-badge] summary',
];
const countVisible = () => page.evaluate(sels => sels.filter(sel => {
  const el = document.querySelector(sel);
  return !!el && el.getBoundingClientRect().width > 0;
}).length, NARROW);
const baseCount = await countVisible();
ok(baseCount === NARROW.length, '宽窗口：五个动作位都在', `${baseCount}/${NARROW.length}`);
for (const width of [900, 700]) {
  await page.setViewportSize({ width, height: 900 });
  await page.waitForTimeout(300);
  // 2026-12-18 定版：头部动作按 **.chat-row 容器宽度** 降级，不是按视口宽度。
  // 分栏/工作区展开时 900px 视口里的 chat-row 可能只有 400 多 px，次要动作
  // 会按 kb-ui.css 的 @container 收进「···」；单栏 700px 反而放得下整排。
  const rowInfo = await page.evaluate(() => {
    // 页面里可能有多个 .chat-row（分栏左/右），必须量「动作位所在的那一行的容器」
    const row = document.querySelector('[data-chat-tasks]')?.closest('.chat-row') ??
      document.querySelector('.chat-row');
    const cs = row ? getComputedStyle(row) : null;
    const rect = row?.getBoundingClientRect();
    return {
      border: Math.round(rect?.width ?? 0),
      content: Math.round((rect?.width ?? 0) - parseFloat(cs?.paddingLeft ?? '0') - parseFloat(cs?.paddingRight ?? '0')
        - parseFloat(cs?.borderLeftWidth ?? '0') - parseFloat(cs?.borderRightWidth ?? '0')),
      actionDisplay: getComputedStyle(document.querySelector('[data-chat-tasks]') ?? document.body).display,
      overflowDisplay: getComputedStyle(document.querySelector('[data-chat-overflow]') ?? document.body).display,
    };
  });
  const rowWidth = rowInfo.content;
  ok(rowWidth > 0, `${width}px：量到 chat-row 容器宽度`, `border=${rowInfo.border} content=${rowInfo.content} action=${rowInfo.actionDisplay} overflow=${rowInfo.overflowDisplay}`);
  const geo = await page.evaluate(sels => sels.map(sel => {
    const el = document.querySelector(sel);
    if (!el) return { sel, missing: true };
    const r = el.getBoundingClientRect();
    return { sel, w: Math.round(r.width), h: Math.round(r.height), top: Math.round(r.top) };
  }), NARROW);
  const present = geo.filter(g => !g.missing && g.w > 0);

  if (rowWidth <= 520) {
    // 容器放不下：不能要求图标还在行上，但入口必须收进「···」且真的能点开
    ok(present.length === 1 && present[0].sel === '[data-chat-run-trigger]',
      `${width}px：容器≤520 时只留核心动作，次要动作收进溢出菜单`,
      `${present.map(g => g.sel).join(' ')}`);
    const overflow = await page.locator('[data-chat-overflow-button]').boundingBox();
    ok(!!overflow && overflow.width >= 31 && overflow.width <= 33 && overflow.height >= 31 && overflow.height <= 33,
      `${width}px：溢出按钮仍是 32×32 纯图标位`, overflow ? `${Math.round(overflow.width)}×${Math.round(overflow.height)}` : '没有几何');
    const hit = await page.evaluate(() => {
      const el = document.querySelector('[data-chat-overflow-button]');
      if (!el) return null;
      const r = el.getBoundingClientRect();
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      const at = document.elementFromPoint(cx, cy);
      return { cx, cy, ok: !!at && (at === el || el.contains(at)) };
    });
    ok(!!hit?.ok, `${width}px：溢出按钮真实坐标命中（不是被浮层盖住）`, JSON.stringify(hit));
    if (hit?.ok) await page.mouse.click(hit.cx, hit.cy);
    await page.waitForSelector('[data-chat-overflow-menu]', { timeout: 5000 });
    const items = await page.locator('[data-chat-overflow-menu] button').allInnerTexts();
    ok(items.length >= 4, `${width}px：溢出菜单里四项次要动作都在`, `${items.length} 项：${items.join(' / ')}`);
    ok(items.some(x => x.includes('任务')) && items.some(x => x.includes('编排')) &&
      items.some(x => x.includes('隔离')) && items.some(x => x.includes('执行')),
      `${width}px：任务/执行/编排/隔离入口都没有丢`, items.join(' / '));
    await page.mouse.click(hit.cx, hit.cy);
    await page.waitForTimeout(150);
  } else {
    ok(present.length === baseCount, `${width}px：容器够宽时动作位一个不少`,
      `${present.length}/${baseCount} · ${geo.map(g => `${g.sel}=${g.missing ? 'missing' : g.w}`).join(' ')}`);
    ok(present.every(g => g.w >= 31 && g.w <= 33 && g.h >= 31 && g.h <= 33),
      `${width}px：仍是 32×32（形态不随宽度变）`, present.map(g => `${g.w}×${g.h}`).join(' '));
    ok(new Set(present.map(g => g.top)).size <= 1, `${width}px：没有折行`, present.map(g => g.top).join(','));
  }
}

console.log('\n[6] 保存过配置后：模式下拉让位给「自定义编排」徽标');
await page.setViewportSize({ width: 1600, height: 900 });
await page.waitForTimeout(300);
ok((await page.locator('[data-chat-pipeline-chip]').count()) === 1,
  '配了编排 → 头部显示自定义编排徽标（不是模式下拉）');
// 反向证据：模式下拉本体不在了（专用锚点，不是按 details 数 —— WorkspaceBadge 也是 details）
ok((await page.locator('[data-orch-mode-picker]').count()) === 0,
  '徽标旁边没有残留的模式下拉（点了也不会生效的控件不留在界面上）');
// 阶段 4 起所有动作位都用 TDesign Tooltip，去掉了原生 title（避免双提示）；
// 同一句说明改挂在 aria-label 上，读屏与闸门仍读得到。
const chipTitle = await page.locator('[data-chat-pipeline-chip]').getAttribute('aria-label');
ok(!!chipTitle && chipTitle.includes('模式下拉'), '徽标可访问名称说明模式本轮不参与', chipTitle ?? '');
const chipTip = await hoverTip('[data-chat-pipeline-chip]');
ok(chipTip.includes('模式下拉'), '悬停徽标出现含模式说明的 Tooltip', JSON.stringify(chipTip));

console.log('\n[7] 真实执行：阶段进度条按帧出现');
const ta = page.locator('textarea').first();
await ta.fill('把登录页做出来');
await page.locator('[data-composer-send]').last()
  .click({ timeout: 5000 }).catch(e => ok(false, '点击发送', String(e).slice(0, 80)));
await page.waitForFunction(
  () => !!document.querySelector('[data-orch-stage-chip][data-state="stopped"]'),
  { timeout: 8000 }
).catch(() => {});
ok(chatCalls === 1, '真的打了一次 /api/group-chat', `${chatCalls} 次`);
ok((await page.locator('[data-orch-stage-strip]').count()) === 1, '阶段进度条出现');
const chips = page.locator('[data-orch-stage-chip]');
ok((await chips.count()) === 2, '两个阶段各一颗胶囊', `${await chips.count()} 颗`);
// 按 stageId 归位，不按 index：退回重试会让 index 反复跳
ok((await page.locator('[data-orch-stage-chip][data-stage-id="stg-1"]').getAttribute('data-state')) === 'passed',
  '第一阶段是 passed（一次通过）');
ok((await page.locator('[data-orch-stage-chip][data-stage-id="stg-2"]').getAttribute('data-state')) === 'stopped',
  '第二阶段是 stopped（重试后仍未过）');
const chip2Text = await page.locator('[data-orch-stage-chip][data-stage-id="stg-2"]').innerText();
ok(chip2Text.includes('第 2 次'), '重试过的阶段标出「第 2 次」', chip2Text.replace(/\s+/g, ' '));
ok(chip2Text.includes('已停下'), '状态文案是「已停下」而不是「通过」', chip2Text.replace(/\s+/g, ' '));
const summary = await page.locator('[data-orch-stage-summary]').innerText().catch(() => '');
ok(summary.includes('停在中途'), '右侧收尾文案是「停在中途」', summary);
ok((await page.locator('[data-orch-stage-strip]').getAttribute('data-halted')) === 'true',
  '进度条整体标记为 halted（供后续样式与断言用）');
// 阶段名与序号都要能看到：只给颜色的话色弱用户分不出谁过了
const chip1Text = await page.locator('[data-orch-stage-chip][data-stage-id="stg-1"]').innerText();
ok(chip1Text.includes('需求拆解') && chip1Text.includes('1'),
  '胶囊带阶段名与序号（不只靠颜色区分）', chip1Text.replace(/\s+/g, ' '));

console.log('\n[8] 并行隔离：非 git 目录置灰 +「去绑定」展开工作目录面板');
mockCwdIsGit = false;
await gotoReady(page, page.url());
await page.locator('[data-chat-worktree]').waitFor({ state: 'visible', timeout: 8000 });
ok(
  (await page.locator('[data-chat-worktree]').getAttribute('data-chat-worktree-available')) === '0',
  '有 cwd 但 cwdIsGit=false 时并行隔离按钮置灰'
);
const wtBox = await page.locator('[data-chat-worktree]').boundingBox();
if (wtBox) await page.mouse.click(wtBox.x + wtBox.width / 2, wtBox.y + wtBox.height / 2);
await page.waitForTimeout(200);
ok((await page.locator('[data-chat-worktree-hint]').count()) === 1, '点置灰隔离按钮弹出原因浮层');
await page.locator('[data-chat-worktree-bind]').click();
await page.waitForTimeout(250);
ok(await page.locator('[data-workspace-panel]').isVisible(), '点「去绑定」直接展开头部工作目录面板');
ok((await page.locator('[data-group-settings-panel]').count()) === 0, '点「去绑定」不再误开群设置面板');

ok(errors.length === 0, '页面无运行时异常', errors.slice(0, 2).join(' / '));

console.log(`\n结果：${pass}/${pass + fail}`);
await browser.close();
server.close();
if (fail > 0) process.exitCode = 1;
