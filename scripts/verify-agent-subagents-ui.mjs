/**
 * B6：Agent 子代理目录面板闸门（只读展示）。
 *
 * ## 守的是什么
 *
 * 服务端正确性由 `verify:agent-subagents` 钉住；这条只管用户侧三件事：
 *   1. 入口只在白名单 Agent（本机实测只有 qwen）上出现 —— 不摆假入口；
 *   2. ⋯ 菜单里的入口能被**真实鼠标坐标**命中，面板真打开并发一次请求；
 *   3. 目录按实测形状渲染；失败显示原因；坏行 / 数量不符要说出来，不静默吞。
 *
 * `force:true` 会掩盖 portal 浮层的遮挡，所以主路径必须做 elementFromPoint 自证。
 *
 * 运行：node scripts/verify-agent-subagents-ui.mjs（需先 npm run build）
 */
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { gotoReady } from './lib/goto-ready.mjs';
import { resolveChromePath } from './lib/chrome.mjs';

const ROOT = process.cwd();
const DIST = join(ROOT, 'dist');
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
};
const NOW = new Date().toISOString();
const CWD = 'C:\\proj\\main';

let total = 0;
const failures = [];
function ok(cond, label, detail = '') {
  total += 1;
  console.log(`  ${cond ? '✓' : '✗'} ${label}${detail ? ` — ${detail}` : ''}`);
  if (!cond) failures.push(label);
}
function eq(actual, expected, label) {
  ok(JSON.stringify(actual) === JSON.stringify(expected), label,
    `实际 ${JSON.stringify(actual)} / 期望 ${JSON.stringify(expected)}`);
}
const stripComments = s =>
  String(s ?? '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');

console.log('\n[A] 静态契约：入口与面板接线');
{
  const header = stripComments(await readFile(join(ROOT, 'src/components/ChatHeader.tsx'), 'utf8'));
  const panel = stripComments(await readFile(join(ROOT, 'src/components/AgentSubagentsPanel.tsx'), 'utf8'));
  const shared = stripComments(await readFile(join(ROOT, 'shared/agent-subagents.ts'), 'utf8'));
  ok(/data-chat-subagents/.test(header), 'A-1 ⋯ 菜单有稳定锚点 data-chat-subagents');
  ok(/agentSupportsSubagentCatalog\(agent\.id\)/.test(header), 'A-2 入口按 shared 白名单门控');
  ok(/data-subagents-panel/.test(panel), 'A-3 面板有稳定锚点');
  ok(/data-subagents-entry=/.test(panel), 'A-4 每条子代理都有锚点');
  ok(!/from\s+['"]node:/.test(shared), 'A-5 白名单与解析在 shared，前端可安全 import');
}

const QWEN_AGENT = {
  id: 'qwen',
  name: 'Qwen Code',
  vendor: '阿里',
  kind: 'cli',
  icon: 'qwen',
  color: '#615CED',
  description: 'x',
  capabilities: ['chat'],
  status: { availability: 'ready', version: '1.0.0-preview' },
};
const OTHER_AGENT = {
  id: 'hermes',
  name: 'Hermes',
  vendor: 'Nous',
  kind: 'acp',
  icon: 'hermes',
  color: '#888888',
  description: 'x',
  capabilities: ['chat'],
  status: { availability: 'ready', version: '1' },
};
const MODELS = [{ modelId: 'm1', name: 'Hy4', providerName: 'Tencent', billing: { multiplier: 1 } }];
/** 与 qwen agents list 实测原文一致（4 条 built-in）。 */
const ENTRIES = [
  { name: 'Explore', source: 'Built-in', model: 'Inherit' },
  { name: 'general-purpose', source: 'Built-in', model: 'Inherit' },
  { name: 'Plan', source: 'Built-in', model: 'Inherit' },
  { name: 'statusline-setup', source: 'Built-in', model: 'Inherit' },
];

function sessionRow(agentId) {
  return {
    id: 's1',
    title: '会话',
    agent_id: agentId,
    model: 'm1',
    kind: 'direct',
    cwd: CWD,
    sdk_session_id: null,
    extra_dirs: null,
    created_at: NOW,
    updated_at: NOW,
  };
}

const server = createServer(async (req, res) => {
  const p = decodeURIComponent((req.url || '/').split('?')[0]);
  let file = join(DIST, p === '/' ? 'index.html' : p);
  let body;
  try {
    body = await readFile(file);
  } catch {
    file = join(DIST, 'index.html');
    body = await readFile(file);
  }
  res.writeHead(200, {
    'Content-Type': MIME[join(file).endsWith('.html') ? '.html' : (file.slice(file.lastIndexOf('.')) || '.js')] || 'application/octet-stream',
  });
  res.end(body);
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({ executablePath: resolveChromePath(), headless: true });

async function open(scene, agent = QWEN_AGENT) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await ctx.addInitScript(() => {
    window.__OPC_PREFS__ = {};
  });
  const state = { catalogCalls: 0, defsCalls: 0, putBodies: [] };
  await ctx.route('**/api/**', async route => {
    const url = route.request().url();
    const json = o => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(o) });

    if (url.includes('/api/runs/active')) return json({ runs: [] });
    if (url.includes('/api/agents/probe') || /\/api\/agents(\?|$)/.test(url)) return json({ agents: [agent] });
    if (url.includes('/api/models')) return json({ models: MODELS });
    if (url.includes('/api/verify/commands')) return json({ cwd: null, projectTypes: [], commands: [], notes: [] });
    if (url.includes('/api/verify/results')) return json({ verifications: [] });
    if (url.includes('/api/files/evidence'))
      return json({ cwd: null, items: [], summary: { total: 0, landed: 0, notLanded: 0, other: 0, alarm: null } });
    if (url.includes('/api/preferences')) return json({});

    // B7：定义读写。PUT 回显服务端「接受」的定义（真服务端会再校验一次形状）
    if (/\/api\/agents\/[^/]+\/subagents\/defs$/.test(url)) {
      state.defsCalls += 1;
      if (route.request().method() === 'PUT') {
        let body = {};
        try { body = JSON.parse(route.request().postData() || '{}'); } catch { /* 下面断言会报 */ }
        state.putBodies.push(body);
        if (scene === 'save-fail') {
          return route.fulfill({
            status: 500,
            contentType: 'application/json',
            body: JSON.stringify({ error: '磁盘写入失败' }),
          });
        }
        const accepted = Array.isArray(body.defs) ? body.defs : [];
        return json({ ok: true, defs: accepted });
      }
      return json({
        ok: true,
        defs: scene === 'with-defs'
          ? [{ name: 'existing', description: 'Existing helper', prompt: 'Help with tasks' }]
          : [],
      });
    }
    if (/\/api\/agents\/[^/]+\/subagents$/.test(url)) {
      state.catalogCalls += 1;
      if (scene === 'fail') {
        return route.fulfill({
          status: 409,
          contentType: 'application/json',
          body: JSON.stringify({ error: '找不到可执行文件：qwen', code: 'agent-unavailable' }),
        });
      }
      return json({
        ok: true,
        agentId: agent.id,
        command: 'qwen agents list',
        entries: scene === 'dropped' ? [...ENTRIES, null] : ENTRIES,
        reportedCount: 4,
        dropped: scene === 'dropped' ? 1 : 0,
        rawLines: 6,
      });
    }
    if (/\/api\/sessions\/[^/]+$/.test(url)) {
      return json({
        session: sessionRow(agent.id),
        project: null,
        messages: [
          { id: 'a1', session_id: 's1', role: 'assistant', content: '已完成', blocks: [], created_at: NOW },
        ],
        dangling: null,
      });
    }
    if (/\/api\/sessions/.test(url)) return json({ sessions: [sessionRow(agent.id)] });
    return json({});
  });

  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(String(e.message)));
  await gotoReady(page, `${base}/chat/s1`);
  await page.waitForSelector('[data-msg-list]', { timeout: 15000 });
  return { ctx, page, errors, state };
}

/** 真实鼠标坐标点击 + elementFromPoint 自证命中。 */
async function clickReal(page, selector) {
  const loc = page.locator(selector).first();
  if ((await loc.count()) === 0) return false;
  const box = await loc.boundingBox();
  if (!box) return false;
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  const hit = await page.evaluate(
    ([x, y, sel]) => {
      const el = document.elementFromPoint(x, y);
      return Boolean(el && el.closest(sel));
    },
    [x, y, selector]
  );
  if (!hit) return false;
  await page.mouse.click(x, y);
  await page.waitForTimeout(250);
  return true;
}

async function openFromMenu(page) {
  const summary = page.locator('[data-chat-more] summary');
  if ((await summary.count()) === 0) return false;
  const box = await summary.first().boundingBox();
  if (!box) return false;
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await page.waitForTimeout(150);
  return clickReal(page, '[data-chat-subagents]');
}

console.log('\n[B] qwen：入口可点，面板真打开并渲染实测目录');
{
  const h = await open('full');
  ok(await openFromMenu(h.page), 'B-1 ⋯ → Agent 子代理 的菜单项能被真实鼠标命中');
  await h.page.waitForSelector('[data-subagents-list]', { timeout: 15000 });
  eq(h.state.catalogCalls, 1, 'B-2 打开面板真的读了一次目录');
  eq(await h.page.locator('[data-subagents-panel]').count(), 1, 'B-3 面板真的打开');
  eq(await h.page.locator('[data-subagents-entry]').count(), 4, 'B-4 四条子代理都渲染了');
  eq(await h.page.locator('[data-subagents-entry="Explore"]').count(), 1, 'B-5 实测名字原样显示');
  const countText = await h.page.locator('[data-subagents-count]').innerText();
  ok(countText.includes('4'), 'B-6 数量行显示 Agent 报的总数', countText);
  eq(await h.page.locator('[data-subagents-dropped]').count(), 0, 'B-7 干净样本没有「读不出来」提示');
  ok(h.errors.length === 0, 'B-8 无页面运行时错误', h.errors.join(' | '));
  await h.ctx.close();
}

console.log('\n[C] 白名单外：不摆假入口');
{
  const h = await open('full', OTHER_AGENT);
  const summary = h.page.locator('[data-chat-more] summary');
  const box = await summary.first().boundingBox();
  if (box) await h.page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await h.page.waitForTimeout(200);
  eq(await h.page.locator('[data-chat-subagents]').count(), 0, 'C-1 ACP 的 hermes 没有这个入口');
  eq(h.state.catalogCalls, 0, 'C-2 没发一次目录请求');
  ok(h.errors.length === 0, 'C-3 无页面运行时错误', h.errors.join(' | '));
  await h.ctx.close();
}

console.log('\n[D] 失败与坏行：说清楚，不静默吞');
{
  const h = await open('fail');
  await openFromMenu(h.page);
  await h.page.waitForSelector('[data-subagents-error]', { timeout: 15000 });
  const text = await h.page.locator('[data-subagents-error]').innerText();
  ok(text.includes('找不到可执行文件'), 'D-1 显示后端的人话原因', text);
  eq(await h.page.locator('[data-subagents-list]').count(), 0, 'D-2 失败时不画假列表');
  ok(h.errors.length === 0, 'D-3 无页面运行时错误', h.errors.join(' | '));
  await h.ctx.close();
}
{
  // null 条目会被反序列化成 null；面板只数 entries.length，不该把 null 当有效条目渲染
  const h = await open('dropped');
  await openFromMenu(h.page);
  await h.page.waitForSelector('[data-subagents-list]', { timeout: 15000 });
  eq(await h.page.locator('[data-subagents-entry]').count(), 4, 'D-4 坏条目不渲染（后端已计进 dropped）');
  eq(await h.page.locator('[data-subagents-dropped]').count(), 1, 'D-4b 界面明说「另有 1 条读不出来」');
  ok(h.errors.length === 0, 'D-5 坏行不会让页面崩', h.errors.join(' | '));
  await h.ctx.close();
}

console.log('\n[E] B7 自定义定义：加载已有、真实编辑、保存与失败回滚');
{
  const h = await open('with-defs');
  await openFromMenu(h.page);
  await h.page.waitForSelector('[data-subagents-custom-list]', { timeout: 15000, state: 'attached' });
  eq(h.state.defsCalls, 1, 'E-1 面板打开时读了一次定义');
  eq(await h.page.locator('[data-subagents-custom-row]').count(), 1, 'E-2 已有定义被渲染');
  const nameVal = await h.page.locator('[data-subagents-field-name="0"]').inputValue();
  eq(nameVal, 'existing', 'E-3 名字字段回填正确');

  // 点添加 → 填新定义 → 保存（真实鼠标坐标 + 自证命中）
  ok(await clickReal(h.page, '[data-subagents-add]'), 'E-4 添加按钮能被真实鼠标命中');
  eq(await h.page.locator('[data-subagents-custom-row]').count(), 2, 'E-5 添加后多一行草稿');
  await h.page.locator('[data-subagents-field-name="1"]').fill('my-helper');
  await h.page.locator('[data-subagents-field-desc="1"]').fill('Helps with work');
  await h.page.locator('[data-subagents-field-prompt="1"]').fill('You are a helper');
  ok(await clickReal(h.page, '[data-subagents-save]'), 'E-6 保存按钮能被真实鼠标命中');
  await h.page.waitForTimeout(300);
  eq(h.state.putBodies.length, 1, 'E-7 点保存真发了一次 PUT');
  const sent = h.state.putBodies[0]?.defs;
  eq(Array.isArray(sent), true, 'E-8 PUT 请求体带 defs 数组');
  eq(sent?.[1]?.name, 'my-helper', 'E-9 新增定义的名字被下发');
  eq(sent?.[1]?.prompt, 'You are a helper', 'E-10 提示词原文下发（不改写）');
  eq(await h.page.locator('[data-subagents-saved]').count(), 1, 'E-11 保存成功有可见反馈');
  ok(h.errors.length === 0, 'E-12 编辑过程无页面运行时错误', h.errors.join(' | '));
  await h.ctx.close();
}
{
  // 校验失败：非法名字不该发 PUT（前端预校验）
  const h = await open('full');
  await openFromMenu(h.page);
  await h.page.waitForSelector('[data-subagents-custom-list]', { timeout: 15000, state: 'attached' });
  await clickReal(h.page, '[data-subagents-add]');
  await h.page.locator('[data-subagents-field-name="0"]').fill('Bad Name');
  await h.page.locator('[data-subagents-field-desc="0"]').fill('x');
  await h.page.locator('[data-subagents-field-prompt="0"]').fill('x');
  await clickReal(h.page, '[data-subagents-save]');
  await h.page.waitForTimeout(200);
  eq(h.state.putBodies.length, 0, 'E-13 非法名字不发 PUT（前端预校验）');
  eq(await h.page.locator('[data-subagents-save-error]').count(), 1, 'E-14 显示校验错误');
  await h.ctx.close();
}
{
  // 与内置重名：前端拦，不发 PUT（覆盖原生定义）
  const h = await open('full');
  await openFromMenu(h.page);
  await h.page.waitForSelector('[data-subagents-list]', { timeout: 15000 });
  await h.page.waitForSelector('[data-subagents-custom-list]', { timeout: 15000, state: 'attached' });
  await clickReal(h.page, '[data-subagents-add]');
  // 用内置名里本来就是小写的那条（大写开头会被名字规则先挡，走不到碰撞检查）
  await h.page.locator('[data-subagents-field-name="0"]').fill('general-purpose');
  await h.page.locator('[data-subagents-field-desc="0"]').fill('x');
  await h.page.locator('[data-subagents-field-prompt="0"]').fill('x');
  await clickReal(h.page, '[data-subagents-save]');
  await h.page.waitForTimeout(300);
  eq(h.state.putBodies.length, 0, 'E-15 与内置重名不发 PUT');
  const hasErr = await h.page.locator('[data-subagents-save-error]').count();
  const col = hasErr ? await h.page.locator('[data-subagents-save-error]').innerText() : '';
  ok(col.includes('general-purpose'), 'E-16 错误里点名冲突的名字', col);
  await h.ctx.close();
}
{
  // 服务端 500：显示失败，草稿保留（用户能重试），不发第二次 PUT
  const h = await open('save-fail');
  await openFromMenu(h.page);
  await h.page.waitForSelector('[data-subagents-custom-list]', { timeout: 15000, state: 'attached' });
  await clickReal(h.page, '[data-subagents-add]');
  await h.page.locator('[data-subagents-field-name="0"]').fill('my-helper');
  await h.page.locator('[data-subagents-field-desc="0"]').fill('x');
  await h.page.locator('[data-subagents-field-prompt="0"]').fill('x');
  await clickReal(h.page, '[data-subagents-save]');
  await h.page.waitForSelector('[data-subagents-save-error]', { timeout: 15000 });
  const err = await h.page.locator('[data-subagents-save-error]').innerText();
  ok(err.includes('磁盘写入失败'), 'E-17 服务端失败原因如实显示', err);
  eq(
    await h.page.locator('[data-subagents-field-name="0"]').inputValue(),
    'my-helper',
    'E-18 保存失败后草稿保留（用户可重试，不丢输入）'
  );
  ok(h.errors.length === 0, 'E-19 保存失败无页面运行时错误', h.errors.join(' | '));
  await h.ctx.close();
}

await browser.close();
server.close();

console.log('');
if (failures.length) {
  console.log(`✗ ${failures.length} 项失败（共 ${total} 项）：\n`);
  failures.forEach((f, i) => console.log(`  ${i + 1}. ${f}`));
  process.exit(1);
}
console.log(`✓ ${total}/${total} 全部通过`);
