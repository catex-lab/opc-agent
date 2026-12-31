/**
 * 输入区上下文与 Antigravity 三态交互闸门（2026-12-31）。
 *
 * 覆盖：
 *   [1] 引用卡在 [data-composer-card] 内的上下文区；长引用折两行 + 展开/收起
 *       + 悬停全文浮层 + 点击定位原文持续高亮 + 再点取消 + 发送走结构化 quote 字段
 *   [2] 超长粘贴变「长文卡」，同处上下文区（不再混进附件 chip 行），
 *       带字数/行数、预览全文、展开进正文
 *   [3] 引用 + 长文卡 + 附件 + 正文共存时 DOM 层级与发送拼装顺序不变
 *
 * 全离线：静态服务器托管 dist/ + Playwright 拦 /api/** 喂夹具。
 * 运行：node scripts/verify-quote-context.mjs（需先 npm run build）
 */
import { createServer } from 'node:http';
import { readFile, mkdir } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { chromium } from 'playwright-core';
import { gotoReady } from './lib/goto-ready.mjs';
import { resolveChromePath } from './lib/chrome.mjs';

const ROOT = process.cwd();
const DIST = join(ROOT, 'dist');
const OUT = join(ROOT, '.render-check');
const CHROME = resolveChromePath();

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
};

const DEMO_CWD = 'E:/proj/demo';
const AGENTS = [
  {
    id: 'workbuddy',
    name: 'WorkBuddy',
    vendor: '腾讯',
    kind: 'sdk',
    icon: 'workbuddy',
    color: '#0EC8A9',
    description: '通用编码与自动化助手',
    capabilities: ['chat', 'code'],
    status: { availability: 'ready', version: '2.4.1' },
    permissionSupport: { enforced: ['default', 'acceptEdits', 'plan', 'bypassPermissions'] },
  },
];
const MODELS = [{ modelId: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5', description: '均衡' }];
const SESSIONS = [
  {
    id: 's1',
    title: 'WorkBuddy',
    agent_id: 'workbuddy',
    model: 'claude-sonnet-4-5',
    kind: 'direct',
    agent_ids: null,
    orchestration: null,
    cwd: DEMO_CWD,
    created_at: new Date().toISOString(),
  },
];
const now = Date.now();
const MESSAGES_S1 = [
  { id: 'm1', session_id: 's1', role: 'user', content: '把 b 改一下', created_at: new Date(now - 6e4).toISOString() },
  {
    id: 'm2',
    session_id: 's1',
    role: 'assistant',
    content: '改好了。',
    model: 'claude-sonnet-4-5',
    author_agent_id: 'workbuddy',
    created_at: new Date(now).toISOString(),
    blocks: [{ id: 'b1', type: 'text', text: '改好了。', state: 'done' }],
  },
];
const GIT_STATUS = {
  isRepo: true,
  repoRoot: DEMO_CWD,
  branch: 'opc/session-demo',
  headSha: 'abc1234',
  baseSha: 'abc1234',
  isWorktree: true,
  dirtyCount: 0,
  files: [],
};

const LONG_QUOTE = Array.from({ length: 8 }, (_, i) => `引用原文第 ${i + 1} 行：${'检索范围按会话扩展到工作区与项目'.repeat(2)}`).join('\n');
const LONG_PASTE = Array.from({ length: 40 }, (_, i) => `line-${i}-${'x'.repeat(50)}`).join('\n');
const ATTACH_FILE = join(OUT, 'quote-context.txt');

const failures = [];
const checks = { total: 0 };
function ok(cond, label, detail) {
  checks.total++;
  if (cond) console.log(`  ✓ ${label}${detail ? ` — ${detail}` : ''}`);
  else {
    console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`);
    failures.push(label);
  }
}

const server = createServer(async (req, res) => {
  try {
    let p = decodeURIComponent(req.url.split('?')[0]);
    if (p === '/') p = '/index.html';
    let file = join(DIST, p);
    let body;
    try {
      body = await readFile(file);
    } catch {
      file = join(DIST, 'index.html');
      body = await readFile(file);
    }
    res.writeHead(200, { 'Content-Type': MIME[extname(file)] || 'application/octet-stream' });
    res.end(body);
  } catch (e) {
    res.writeHead(500).end(String(e));
  }
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
await mkdir(OUT, { recursive: true });
const { writeFile } = await import('node:fs/promises');
await writeFile(ATTACH_FILE, 'quote context fixture\n', 'utf8');

const browser = await chromium.launch({ executablePath: CHROME, headless: true });
const errors = [];
let lastChatBody = null;

async function newPage() {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
  const page = await ctx.newPage();
  page.on('console', m => {
    if (m.type() === 'error') errors.push(m.text());
  });
  page.on('pageerror', e => errors.push(String(e)));
  await ctx.route('**/api/**', async route => {
    const req = route.request();
    const url = req.url();
    const json = o => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(o) });
    if (url.includes('/api/chat')) {
      if (req.method() === 'POST') lastChatBody = req.postData();
      return route.fulfill({ status: 200, contentType: 'text/event-stream', body: 'data: {"type":"done"}\n' });
    }
    if (url.includes('/api/permission-response')) return json({ ok: true });
    if (/\/api\/agents(\?|$)/.test(url)) return json({ agents: AGENTS });
    if (/\/api\/models/.test(url)) return json({ models: MODELS });
    if (/\/api\/sessions\/[^/]+\/git\/status/.test(url)) return json(GIT_STATUS);
    if (/\/api\/sessions\/[^/]+\/worktree$/.test(url)) return json({ enabled: false, isRepo: true, status: 'none' });
    if (/\/api\/sessions\/[^/]+\/git\//.test(url)) return json({ ok: true });
    if (/\/api\/sessions\/[^/]+$/.test(url)) {
      const id = url.split('/api/sessions/')[1].split('?')[0];
      return json({ session: SESSIONS[0], messages: id === 's1' ? MESSAGES_S1 : [] });
    }
    if (/\/api\/sessions/.test(url)) return json({ sessions: SESSIONS });
    if (url.includes('/api/fs/')) return json({ root: DEMO_CWD, path: '', entries: [] });
    return json({});
  });
  return { ctx, page };
}

const emitQuote = (page, text, source = 'WorkBuddy · 助手回复', messageId = 'm2') =>
  page.evaluate(
    detail => window.dispatchEvent(new CustomEvent('opc:composer-quote', { detail })),
    { text, source, messageId }
  );

const pasteLong = (page, text) =>
  page.evaluate(value => {
    const ta = document.querySelector('[data-composer-input]');
    if (!ta) return false;
    ta.focus();
    const dt = new DataTransfer();
    dt.setData('text/plain', value);
    ta.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt }));
    return true;
  }, text);

// ============= [1] 引用卡：上下文区 + 三态交互 =============
console.log('\n[1] 引用卡：上下文区、折叠/展开、悬停浮层、点击定位');
{
  const { ctx, page } = await newPage();
  await gotoReady(page, base + '/chat/s1');
  await page.waitForSelector('[data-composer-input]', { timeout: 10000 });

  await emitQuote(page, LONG_QUOTE);
  await page.waitForSelector('[data-composer-quote]', { timeout: 5000 });

  const inCard = await page.evaluate(() => {
    const q = document.querySelector('[data-composer-quote]');
    return !!q?.closest('[data-composer-context]') && !!q?.closest('[data-composer-card]');
  });
  ok(inCard, '引用卡落在输入卡内的上下文区（不再挂在卡外）');

  const bar = page.locator('[data-composer-quote]');
  const quoteText = (await bar.textContent()) ?? '';
  ok(quoteText.includes('WorkBuddy'), '引用卡带来源');
  ok(!!(await page.locator('[data-quote-text].is-clamp').count()), '长引用默认折两行');
  const expandBtn = page.locator('[data-quote-expand]');
  ok((await expandBtn.textContent()).includes('展开全文'), '给出「展开全文 · N 字」');
  ok(await page.locator('[data-quote-pop]').count() === 1, '长引用带全文浮层节点');
  const popBefore = await page.locator('[data-quote-pop]').evaluate(el => getComputedStyle(el).display);
  ok(popBefore === 'none', '未悬停时浮层不遮挡');

  await bar.hover();
  await page.waitForTimeout(120);
  const popAfter = await page.locator('[data-quote-pop]').evaluate(el => getComputedStyle(el).display);
  ok(popAfter === 'block', '悬停后显示全文浮层');
  const popText = (await page.locator('[data-quote-pop]').textContent()) ?? '';
  ok(popText.includes('引用原文第 8 行'), '浮层给的是全文，不是摘要');

  await expandBtn.click();
  ok(await page.locator('[data-quote-text].is-clamp').count() === 0, '点「展开全文」解除折叠');
  ok((await expandBtn.textContent()).includes('收起'), '展开后按钮变「收起」');
  await expandBtn.click();
  ok(await page.locator('[data-quote-text].is-clamp').count() === 1, '再点收回去');

  // 点击定位原文 → 持续高亮；再点取消
  await page.locator('[data-quote-text]').click();
  await page.waitForTimeout(120);
  const hitOn = await page.locator('[data-message-id="m2"].tc-quote-hit').count();
  ok(hitOn === 1, '点引用后原文持续高亮（tc-quote-hit）');
  ok((await bar.getAttribute('data-quote-active')) === 'true', '引用卡同步进入激活态');
  await page.locator('[data-quote-text]').click();
  await page.waitForTimeout(120);
  ok(await page.locator('[data-message-id="m2"].tc-quote-hit').count() === 0, '再点取消原文高亮');
  ok((await bar.getAttribute('data-quote-active')) === null, '引用卡退出激活态');

  // 定位后再点清除，高亮必须一起消失
  await page.locator('[data-quote-text]').click();
  await page.locator('[data-composer-quote-clear]').click();
  ok(await bar.count() === 0, '一键取消引用');
  ok(await page.locator('.tc-quote-hit').count() === 0, '取消引用同时清掉原文高亮');

  // 发送仍拼 [引用]
  await emitQuote(page, '引用原文用于发送');
  await page.locator('[data-composer-input]').fill('请说明这段');
  await page.locator('[data-composer-send]').click();
  await page.waitForTimeout(400);
  let sent = null;
  try { sent = JSON.parse(String(lastChatBody ?? '{}')); } catch { sent = null; }
  ok(sent?.quote?.source === 'WorkBuddy · 助手回复', '发送体带结构化 quote 出处');
  ok(sent?.quote?.text === '引用原文用于发送', '结构化 quote 带完整原文');
  ok(sent?.message === '请说明这段', '落库正文保持干净，不含 [引用] 拼装文本');
  await page.screenshot({ path: join(OUT, 'quote-context-1.png') });
  await ctx.close();
}

// ============= [2] 长文卡：上下文区 + 预览/展开 =============
console.log('\n[2] 超长粘贴 → 上下文区长文卡');
{
  const { ctx, page } = await newPage();
  await gotoReady(page, base + '/chat/s1');
  await page.waitForSelector('[data-composer-input]', { timeout: 10000 });

  ok(await pasteLong(page, LONG_PASTE), '输入框接收长文粘贴事件');
  await page.waitForTimeout(250);
  ok(await page.locator('[data-attachment-kind="snippet"]').count() === 1, '超长粘贴变成 1 张长文卡');
  ok((await page.locator('[data-composer-input]').inputValue()) === '', '正文没有被长文撑满');
  const inCtx = await page.evaluate(() => {
    const s = document.querySelector('[data-attachment-kind="snippet"]');
    return !!s?.closest('[data-composer-context]') && !!s?.closest('[data-composer-card]');
  });
  ok(inCtx, '长文卡在输入卡内的上下文区');
  ok(await page.locator('[data-attachments]').count() === 0, '长文卡不再混进附件 chip 行');
  const meta = (await page.locator('[data-snippet-meta]').textContent()) ?? '';
  ok(/字/.test(meta) && /行/.test(meta), '长文卡标出字数与行数', meta.trim().slice(0, 60));

  await page.locator('[data-attachment-kind="snippet"] [data-attachment-preview]').click();
  await page.waitForTimeout(250);
  const preview = (await page.locator('[data-attachment-preview-text]').textContent()) ?? '';
  ok(preview.includes('line-39'), '「预览全文」给的是全文');
  await page.locator('[data-dialog-close]').first().click();
  await page.waitForTimeout(200);

  await page.locator('[data-attachment-kind="snippet"] [data-attachment-expand]').click();
  await page.waitForTimeout(250);
  ok((await page.locator('[data-composer-input]').inputValue()).includes('line-39'), '「展开进正文」回填全文');
  ok(await page.locator('[data-attachment-kind="snippet"]').count() === 0, '展开后长文卡移除（发送不重复）');
  await page.screenshot({ path: join(OUT, 'quote-context-2.png') });
  await ctx.close();
}

// ============= [3] 共存层级与发送拼装顺序 =============
console.log('\n[3] 引用 + 长文卡 + 附件 + 正文共存');
{
  const { ctx, page } = await newPage();
  await gotoReady(page, base + '/chat/s1');
  await page.waitForSelector('[data-composer-input]', { timeout: 10000 });

  await emitQuote(page, '上下文引用片段');
  await pasteLong(page, LONG_PASTE);
  await page.setInputFiles('[data-attach-input="file"]', ATTACH_FILE);
  await page.waitForTimeout(250);
  await page.locator('[data-composer-input]').fill('这段日志怎么解释');
  await page.waitForTimeout(120);

  const order = await page.evaluate(() => {
    const card = document.querySelector('[data-composer-card]');
    const q = document.querySelector('[data-composer-quote]');
    const s = document.querySelector('[data-attachment-kind="snippet"]');
    const a = document.querySelector('[data-attachments]');
    const ta = document.querySelector('[data-composer-input]');
    return [q, s, a, ta].map(el => (el && card.contains(el) ? el.getAttribute('data-composer-quote') !== null ? 'quote' : el.getAttribute('data-attachment-kind') === 'snippet' ? 'snippet' : el.hasAttribute('data-attachments') ? 'attachments' : 'textarea' : 'missing'));
  });
  ok(order.join(',') === 'quote,snippet,attachments,textarea', '上下文区 → 附件 → 正文 的 DOM 顺序', order.join(','));

  await page.screenshot({ path: join(OUT, 'quote-context-coexist.png') });
  await page.locator('[data-composer-send]').click();
  await page.waitForTimeout(400);
  let sent = null;
  try { sent = JSON.parse(String(lastChatBody ?? '{}')); } catch { sent = null; }
  const content = String(sent?.message ?? '');
  const it = content.indexOf('这段日志怎么解释');
  const is = content.indexOf('[片段]');
  const ia = content.indexOf('[附件]');
  ok(!!sent?.quote?.text && it >= 0 && is > it && ia > is && !content.includes('[引用'),
    '正文按 正文 → 片段 → 附件 拼装，引用走独立结构化字段', [it, is, ia].join(','));
  await ctx.close();
}

// ============= [4] 控制台 =============
console.log('\n[4] 控制台');
ok(errors.length === 0, '没有 console.error / pageerror', errors.slice(0, 3).join(' | ') || '0');

await browser.close();
server.close();

console.log(`\n=== ${checks.total - failures.length}/${checks.total} 通过 ===`);
if (failures.length) {
  console.log('失败：' + failures.join(' / '));
  process.exit(1);
}
