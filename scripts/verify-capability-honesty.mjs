/**
 * C8：诚实闸门（2026-11-30）。
 *
 * ## 守的是什么
 *
 * 「能力没有」不可怕，可怕的是界面看起来像有：
 *   - 只读模型清单把「添加模型」藏掉了，却没告诉用户去哪里改 —— 死路；
 *   - 审批请求缺 `risk` 时不显示任何徽标，等于把「没过门禁」说成「没事」；
 *     InlinePermissionCard 旧逻辑还按工具名猜「危险操作」，是编出来的结论；
 *   - 群聊刻意隐藏重新生成 / 分支，但不解释，用户只当功能坏了。
 *
 * 三处都要**用户看得见**，所以除静态契约外必须走浏览器：
 *   · 只读浮层里有 CLI 引导、没有「添加模型」；可编辑浮层恰好相反；
 *   · 缺 risk 的审批卡明写「未经门禁」，有 risk 的仍按服务端结论画；
 *   · 群聊有解释且没有那两颗操作，单聊有操作且没有解释。
 *
 * 运行：node scripts/verify-capability-honesty.mjs（需先 npm run build）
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

let total = 0;
const failures = [];
function ok(cond, label, detail = '') {
  total++;
  const line = `  ${cond ? '✓' : '✗'} ${label}${detail ? ` — ${detail}` : ''}`;
  console.log(line);
  if (!cond) failures.push(label);
}
function eq(actual, expected, label) {
  ok(JSON.stringify(actual) === JSON.stringify(expected), label,
    `实际 ${JSON.stringify(actual)} / 期望 ${JSON.stringify(expected)}`);
}

/** 剥注释再断言，避免注释里的旧文案把断言带绿。 */
const stripComments = s => String(s ?? '')
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/(^|[^:])\/\/.*$/gm, '$1');
const readSrc = async p => stripComments(await readFile(join(ROOT, p), 'utf8'));

console.log('\n[A] 静态契约：三处都留了诚实出口');
{
  const popup = await readSrc('src/components/ModelSelectPopup.tsx');
  const at = popup.indexOf('data-model-popup-cli-hint');
  ok(at >= 0, 'A-1 只读浮层有 CLI 引导锚点');
  const para = at >= 0 ? popup.slice(at, popup.indexOf('</p>', at)) : '';
  ok(/CLI/.test(para) && /(配置|只读)/.test(para),
    'A-2 引导写明去 CLI 配置且说明本应用只读', para.slice(0, 80));

  const inline = await readSrc('src/components/InlinePermissionCard.tsx');
  const card = await readSrc('src/components/PermissionCard.tsx');
  ok(!/nameLooksDangerous|按工具名称提示|危险操作/.test(inline + card),
    'A-3 审批不再按工具名猜危险（死组件与在役卡都清掉）');
  ok(/未经门禁/.test(inline + card), 'A-4 审批文案明写「未经门禁」');
  ok(/data-permission-risk-unknown/.test(card), 'A-5 未知门禁有稳定锚点');

  const chat = await readSrc('src/components/ChatMessages.tsx');
  const zh = stripComments(await readFile(join(ROOT, 'src/i18n/zh.ts'), 'utf8'));
  ok(/data-group-actions-notice/.test(chat), 'A-6 群聊隐藏操作有解释锚点');
  ok(/chat\.action\.groupHiddenHint/.test(chat) && /'chat\.action\.groupHiddenHint'/.test(zh),
    'A-7 解释走 i18n，不是散落的硬编码');
}

// ============ 浏览器夹具 ============
const AGENTS = [
  {
    id: 'zcode', name: 'ZCode', vendor: 'Zhipu', kind: 'cli', icon: 'bot',
    color: '#0EC8A9', description: '配置只读', capabilities: ['chat'],
    status: { availability: 'ready', version: '1' },
  },
  {
    id: 'workbuddy', name: 'WorkBuddy', vendor: '腾讯', kind: 'sdk', sdkProvider: 'other',
    icon: 'bot', color: '#7C5CFF', description: '可枚举模型', capabilities: ['chat'],
    eventCapabilities: ['tool', 'permission'],
    status: { availability: 'ready', version: '2' },
  },
];
const MODELS = [{ modelId: 'm1', name: 'Hy4', providerName: 'Tencent', billing: { multiplier: 1 } }];
const SESSIONS = [
  { id: 'z1', title: '只读清单', agent_id: 'zcode', model: null, kind: 'direct', created_at: NOW },
  { id: 'd1', title: '单聊', agent_id: 'workbuddy', model: 'm1', kind: 'direct', created_at: NOW },
  { id: 'g1', title: '群聊', agent_id: null, model: null, kind: 'group', agent_ids: '["workbuddy"]', orchestration: 'relay', created_at: NOW },
];
const assistant = (id, sid, extra = {}) => ({
  id, session_id: sid, role: 'assistant', content: '已完成', blocks: [],
  isStreaming: false, created_at: NOW, ...extra,
});
const MESSAGES = [
  assistant('zm1', 'z1'),
  assistant('dm1', 'd1'),
  assistant('gm1', 'g1', { author_agent_id: 'workbuddy' }),
];

let activePermission = null;
let keepOpen = true;
const sse = events => events.map(e => `data: ${JSON.stringify(e)}\n\n`).join('');

const server = createServer(async (req, res) => {
  const p = decodeURIComponent((req.url || '/').split('?')[0]);
  let file = join(DIST, p === '/' ? 'index.html' : p);
  let body;
  try { body = await readFile(file); } catch {
    file = join(DIST, 'index.html');
    body = await readFile(file);
  }
  res.writeHead(200, { 'Content-Type': MIME[extname(file)] || 'application/octet-stream' });
  res.end(body);
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({ executablePath: resolveChromePath(), headless: true });

async function open(sessionId) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await ctx.addInitScript(() => { window.__OPC_PREFS__ = {}; });
  await ctx.route('**/api/**', route => {
    const url = route.request().url();
    const json = o => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(o) });
    if (url.includes('/api/runs/active')) return json({ runs: [] });
    if (url.includes('/api/agents/zcode/models')) {
      return json({
        models: [{ modelId: 'zc-1', name: 'ZCode Coding' }],
        source: 'agent-config', selectable: false,
        note: '这份清单来自该 Agent 自己的配置，本应用只能读取，不能切换。',
        defaultModel: 'zc-1', configured: [],
      });
    }
    if (url.includes('/api/agents/workbuddy/models')) {
      return json({
        models: MODELS, source: 'catalog', selectable: true, configured: [],
      });
    }
    if (url.includes('/api/agents/probe') || /\/api\/agents(\?|$)/.test(url)) return json({ agents: AGENTS });
    if (url.includes('/api/models')) return json({ models: MODELS });
    if (url.includes('/api/verify/commands')) return json({ cwd: null, projectTypes: [], commands: [], notes: [] });
    if (url.includes('/api/verify/results')) return json({ verifications: [] });
    if (url.includes('/api/files/evidence')) return json({ cwd: null, items: [], summary: { total: 0, landed: 0, notLanded: 0, other: 0, alarm: null } });
    if (url.includes('/api/permission-response')) return json({ success: true, agentId: 'workbuddy' });
    if (url.includes('/api/chat') && activePermission) {
      return route.fulfill({
        status: 200, contentType: 'text/event-stream',
        body: sse(keepOpen ? [activePermission] : [activePermission, { type: 'done' }]),
      });
    }
    if (/\/api\/sessions\/[^/]+$/.test(url)) {
      const id = url.split('/api/sessions/')[1].split('?')[0];
      return json({
        session: SESSIONS.find(s => s.id === id) ?? SESSIONS[0],
        project: null,
        messages: MESSAGES.filter(m => m.session_id === id),
        dangling: null,
      });
    }
    if (/\/api\/sessions/.test(url)) return json({ sessions: SESSIONS });
    if (url.includes('/api/preferences')) return json({});
    return json({});
  });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(String(e.message)));
  await page.goto(`${base}/chat/${sessionId}`, { waitUntil: 'networkidle' });
  await page.waitForSelector('[data-msg-list]', { timeout: 15000 });
  return { ctx, page, errors };
}

// ============ [B] 只读模型清单不是死路 ============
console.log('\n[B] 只读模型浮层：告诉用户去哪里改');
{
  const h = await open('z1');
  await h.page.locator('[data-model-trigger]').first().click();
  await h.page.waitForSelector('[data-model-popup]', { timeout: 8000 });
  const hint = h.page.locator('[data-model-popup-cli-hint]');
  eq(await hint.count(), 1, 'B-1 只读浮层出现 CLI 引导');
  const text = (await hint.first().innerText().catch(() => '')).trim();
  ok(/CLI/.test(text) && /(配置|只读)/.test(text), 'B-2 引导是人话且点明去向', text);
  eq(await h.page.locator('[data-model-popup-add]').count(), 0,
    'B-3 只读浮层没有无效的「添加模型」');
  ok((await h.page.locator('[data-model-popup-note]').count()) === 1,
    'B-4 原有只读解释仍在（新引导不是替换掉诚实说明）');
  const box = (await hint.count()) ? await hint.first().boundingBox() : null;
  ok(Boolean(box) && box.height > 0, 'B-5 引导有真实几何（不是 display:none）');
  if (!box) {
    ok(false, 'B-6 引导中心点能被真实鼠标命中（elementFromPoint 自证）', '无几何，无法命中');
  } else {
    const x = box.x + box.width / 2, y = box.y + box.height / 2;
    const hit = await h.page.evaluate(([px, py]) => {
      const el = document.elementFromPoint(px, py);
      return Boolean(el && el.closest('[data-model-popup-cli-hint]'));
    }, [x, y]);
    ok(hit, 'B-6 引导中心点能被真实鼠标命中（elementFromPoint 自证）');
  }
  ok(h.errors.length === 0, 'B-7 无页面运行时错误', h.errors.join(' | '));
  await h.ctx.close();
}
{
  const h = await open('d1');
  await h.page.locator('[data-model-trigger]').first().click();
  await h.page.waitForSelector('[data-model-popup]', { timeout: 8000 });
  eq(await h.page.locator('[data-model-popup-cli-hint]').count(), 0,
    'B-8 可编辑浮层不摆只读引导（肯定式，防「一律加一句」）');
  eq(await h.page.locator('[data-model-popup-add]').count(), 1,
    'B-9 可编辑浮层仍有真实的「添加模型」');
  await h.ctx.close();
}

// ============ [C] 审批缺 risk 不装成已判过 ============
async function permissionCase(event) {
  activePermission = event;
  keepOpen = true;
  const h = await open('d1');
  const ta = h.page.locator('textarea').first();
  await ta.fill('跑一下');
  await h.page.locator('t-chat-sender button, [class*="chat-input__actions"] button').last().click({ timeout: 8000 });
  await h.page.waitForSelector('[data-permission-card]', { timeout: 10000 });
  await h.page.waitForTimeout(200);
  const card = h.page.locator('[data-permission-card]').first();
  const text = (await card.innerText().catch(() => '')).trim();
  return { h, card, text };
}
console.log('\n[C] 审批卡：缺 risk 明说未经门禁');
{
  const { h, card, text } = await permissionCase({
    type: 'permission_request', requestId: 'honesty-unknown', toolName: 'Bash',
    input: { command: 'rm -rf build' }, sessionId: 'd1', timestamp: Date.now(),
    options: [{ id: 'allow_once', kind: 'allow_once', label: '允许' }],
  });
  eq(await card.locator('[data-permission-risk-unknown]').count(), 1,
    'C-1 缺 risk 的卡带未知门禁锚点');
  ok(/未经门禁/.test(text), 'C-2 用户看得见「未经门禁」', text.slice(0, 80));
  ok(!/危险操作/.test(text), 'C-3 不按工具名猜「危险操作」');
  ok(h.errors.length === 0, 'C-4 无页面运行时错误', h.errors.join(' | '));
  await h.ctx.close();
}
{
  const { h, card, text } = await permissionCase({
    type: 'permission_request', requestId: 'honesty-rated', toolName: 'Bash',
    input: { command: 'rm -rf build' }, sessionId: 'd1', timestamp: Date.now(),
    risk: 'dangerous', rule: '删除目录',
    options: [{ id: 'allow_once', kind: 'allow_once', label: '允许' }],
  });
  eq(await card.locator('[data-permission-risk-unknown]').count(), 0,
    'C-5 服务端给了 risk 就不标未知（肯定式）');
  ok(/高危/.test(text), 'C-6 仍按服务端结论画「高危」');
  await h.ctx.close();
}
activePermission = null;

// ============ [D] 群聊隐藏要有解释 ============
console.log('\n[D] 群聊：隐藏重生成/分支但给理由');
{
  const h = await open('g1');
  const notice = h.page.locator('[data-group-actions-notice]');
  eq(await notice.count(), 1, 'D-1 群聊出现解释');
  const text = (await notice.first().innerText().catch(() => '')).trim();
  ok(/重新生成/.test(text) && /分支/.test(text), 'D-2 解释点名被隐藏的两项操作', text);
  eq(await h.page.locator('[aria-label="重新生成"]').count(), 0, 'D-3 群聊仍没有重新生成按钮');
  eq(await h.page.locator('[aria-label="分支"]').count(), 0, 'D-4 群聊仍没有分支按钮');
  ok(h.errors.length === 0, 'D-5 无页面运行时错误', h.errors.join(' | '));
  await h.ctx.close();
}
{
  const h = await open('d1');
  eq(await h.page.locator('[data-group-actions-notice]').count(), 0,
    'D-6 单聊不摆群聊解释（肯定式）');
  ok((await h.page.locator('[aria-label="重新生成"]').count()) >= 1, 'D-7 单聊重新生成按钮仍在');
  ok((await h.page.locator('[aria-label="分支"]').count()) >= 1, 'D-8 单聊分支按钮仍在');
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
