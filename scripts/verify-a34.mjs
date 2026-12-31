/**
 * A34 三条反馈 + 代码块增强的浏览器验证。
 *
 *   [1] 响应式收口：长代码行不再把整列撑宽，右侧不被裁切
 *   [2] 代码块操作：A55 删按钮后的状态（赞踩 / 复制代码 / 自动换行不在，
 *       助手操作行只剩 复制 / 重新生成 / 分享 / 分支）
 *   [3] 选区工具条：选中文字浮出「复制 / 引用」，引用写进输入框
 *   [4] 打包产物里不再出现「深度求索」
 *   [5] 控制台无错误
 *
 * 全离线：静态服务器托管 dist/ + Playwright 拦 /api/** 喂夹具。
 * 运行：node scripts/verify-a34.mjs（需先 npm run build）
 */
import { createServer } from 'node:http';
import { readFile, readdir, mkdir } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { chromium } from 'playwright-core';
import { gotoReady } from './lib/goto-ready.mjs';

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

const LONG_LINE =
  'OpenMemory — Setup Required | user=default | project=OPC Agent | branch=unknown | auth=expired | token=abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMNOP';

const AGENTS = [
  { id: 'workbuddy', name: 'WorkBuddy', vendor: '腾讯', kind: 'sdk', icon: 'workbuddy', color: '#0EC8A9', description: '通用编码与自动化助手', capabilities: ['chat', 'code'], status: { availability: 'ready', version: '2.4.1' }, permissionSupport: { enforced: ['default', 'acceptEdits', 'plan', 'bypassPermissions'] } },
];
const MODELS = [{ modelId: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5', description: '均衡' }];
const SESSIONS = [
  { id: 's1', title: 'WorkBuddy', agent_id: 'workbuddy', model: 'claude-sonnet-4-5', kind: 'direct', agent_ids: null, orchestration: null, created_at: new Date().toISOString() },
];

const now = Date.now();
const ANSWER = `这是一段说明文字，用来验证正文能正常折行。\n\n\`\`\`bash\n${LONG_LINE}\n\`\`\`\n\n代码之后还有一段解释，确认代码块不会把后面的内容一起撑出屏幕。`;

const MESSAGES = [
  { id: 'm1', session_id: 's1', role: 'user', content: '给我一段命令', created_at: new Date(now - 6e4).toISOString() },
  {
    id: 'm2',
    session_id: 's1',
    role: 'assistant',
    content: ANSWER,
    model: 'claude-sonnet-4-5',
    author_agent_id: 'workbuddy',
    created_at: new Date(now).toISOString(),
    blocks: [
      { id: 'b1', type: 'thinking', text: '先看看环境。', state: 'done', format: 'raw', startedAt: now - 5000, endedAt: now - 3000 },
      { id: 'b2', type: 'tool', toolId: 't1', name: 'Bash', status: 'completed', input: { command: 'ls' }, output: 'a\nb', startedAt: now - 2500, endedAt: now - 1300 },
      { id: 'b3', type: 'text', text: ANSWER, state: 'done' },
    ],
  },
];

/** Phase 2：捕获实际发出的消息体，验证引用卡确实拼进了上下文 */
let lastChatBody = null;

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

const browser = await chromium.launch({ executablePath: CHROME, headless: true });
const errors = [];

async function newPage() {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
  const page = await ctx.newPage();
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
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
    if (url.includes('/api/agents/probe')) return json({ agents: AGENTS });
    if (/\/api\/agents(\?|$)/.test(url)) return json({ agents: AGENTS });
    if (/\/api\/models/.test(url)) return json({ models: MODELS });
    if (/\/api\/sessions\/[^/]+$/.test(url)) {
      const id = url.split('/api/sessions/')[1].split('?')[0];
      return json({ session: SESSIONS.find(s => s.id === id) ?? SESSIONS[0], messages: MESSAGES.filter(m => m.session_id === id) });
    }
    if (/\/api\/sessions/.test(url)) return json({ sessions: SESSIONS });
    return json({});
  });
  return { ctx, page };
}

// ============= [1] 响应式收口 =============
console.log('\n[1] 响应式收口：长代码行不再撑宽整列');
{
  const { ctx, page } = await newPage();
  await gotoReady(page, base + '/chat/s1');
  await page.waitForTimeout(1200);

  const overflow = await page.evaluate(() => {
    const scroll = document.querySelector('[data-chat-scroll]');
    /* 用 data 钩子而不是 `.max-w-3xl` —— 容器宽度是设计变量，
       改成 `max-w-[800px]` 之后这个选择器就静默失效了（missing → 整段跳过）。 */
    const list = document.querySelector('[data-msg-list]');
    const answer = document.querySelector('.tc-answer');
    if (!scroll || !list || !answer) return { missing: true };
    const sr = scroll.getBoundingClientRect();
    const lr = list.getBoundingClientRect();
    const ar = answer.getBoundingClientRect();
    return {
      missing: false,
      scrollW: scroll.scrollWidth,
      clientW: scroll.clientWidth,
      answerRight: ar.right,
      listRight: lr.right,
      scrollRight: sr.right,
    };
  });
  ok(!overflow.missing, '消息区 / 列表 / 答案块都存在');
  if (!overflow.missing) {
    ok(overflow.scrollW <= overflow.clientW + 1, '消息区没有横向溢出', `scrollWidth ${overflow.scrollW} / clientWidth ${overflow.clientW}`);
    ok(overflow.answerRight <= overflow.listRight + 1, '答案块右缘在列表内', `${Math.round(overflow.answerRight)} ≤ ${Math.round(overflow.listRight)}`);
    ok(overflow.answerRight <= overflow.scrollRight + 1, '答案块右缘在可视区内', `${Math.round(overflow.answerRight)} ≤ ${Math.round(overflow.scrollRight)}`);
  }
  // A4：消息列上限 720px（原 800px）—— 1440 宽窗口下长行更早换行，阅读行宽收窄
  const listMax = await page.evaluate(() => {
    const el = document.querySelector('[data-msg-list]');
    return el ? getComputedStyle(el).maxWidth : null;
  });
  ok(listMax === '720px', 'A4 消息列 max-width = 720px（原 800px）', listMax ?? '缺失');
  await page.screenshot({ path: join(OUT, 'a34-overflow.png') });
  await ctx.close();
}

// ============= [2] 代码块操作 =============
// A55（用户要求删按钮）：好评 / 差评 / 复制所有代码块 / 代码自动换行四个按钮
// 连同 wrapIds 状态机一起移除。这里断言新状态：按钮不在、.data-wrap 不再出现、
// 助手操作行只剩复制 / 重新生成 / 分享 / 分支。
console.log('\n[2] 代码块：A55 后按钮精简');
{
  const { ctx, page } = await newPage();
  await gotoReady(page, base + '/chat/s1');
  await page.waitForTimeout(1200);

  ok(await page.locator('[aria-label="好评"]').count() === 0, '「好评」按钮已移除');
  ok(await page.locator('[aria-label="差评"]').count() === 0, '「差评」按钮已移除');
  ok(await page.locator('[aria-label="复制代码"]').count() === 0, '「复制所有代码块」按钮已移除');
  ok(await page.locator('[aria-label="自动换行"]').count() === 0, '「代码自动换行」按钮已移除');
  ok(await page.locator('[data-code-langs]').count() === 0, '代码语言小字（已随按钮组移除）');
  ok(await page.locator('.chat-markdown[data-wrap]').count() === 0, '不再有 data-wrap 属性');

  // 助手操作行剩下的按钮：复制 / 重新生成 / 分享 / 分支（本夹具四个都接线了）
  const kept = await page.evaluate(() => {
    const row = document.querySelector('.tc-actions:not([data-user-actions])');
    return row ? Array.from(row.querySelectorAll('[aria-label]')).map(b => b.getAttribute('aria-label')) : [];
  });
  ok(
    kept.join(',') === '复制回答,重新生成,分享,分支',
    '助手操作行只剩 复制/重新生成/分享/分支',
    kept.join(',')
  );

  // B3 + D2/F3：工具步耗时口径
  // 2026-11-22 改版：一轮结束默认收成一条摘要（答案在场即折叠），
  // 步骤只在展开态渲染 —— 先点摘要线展开再看。
  await page.locator('[data-trace-summary]').first().click();
  await page.waitForTimeout(500);
  const stepMeta = await page.evaluate(() => {
    const step = document.querySelector('[data-tool-step][data-tool-kind="tool"]');
    return step?.querySelector('.et-meta')?.textContent?.trim() ?? null;
  });
  // 参考页口径：完成步挂真实耗时（1200ms → 1.2s），运行中步显示「执行中」
  ok(stepMeta === '1.2s', '改版：完成步耗时全量显示（1200ms → 1.2s）', String(stepMeta));
  const barMeta = await page.evaluate(() => {
    const bar = document.querySelector('[data-trace-summary]');
    return bar?.querySelector('.et-meta')?.textContent?.trim() ?? null;
  });
  // 新口径（ExecutionTrace）：整轮耗时是摘要行的**文本**，不再有独立的时钟元素。
  // 步骤行只挂这一步自己的耗时，两处不会报同一个数字。
  ok(barMeta === null, '摘要行不另起耗时元素（整轮耗时在摘要文本里）', String(barMeta));
  const turn = await page.evaluate(() => {
    const el = document.querySelector('[data-exec-trace]');
    const summary = el?.querySelector('[data-trace-summary]');
    return {
      elapsed: el?.getAttribute('data-trace-elapsed') ?? null,
      text: summary?.textContent?.trim() ?? '',
    };
  });
  // 夹具：过程块 5.0s→1.3s 起止，无服务端盖章 durationMs ⇒ 现算 3700ms
  ok(turn.elapsed === '3700', '整轮耗时是一等数据（data-trace-elapsed=3700）', String(turn.elapsed));
  ok(turn.text.includes('4 秒'), '摘要行带整轮耗时的人类可读形式', turn.text);

  // A159：代码块右上角复制按钮背景透明。
  // 按钮在 `t-chat-md-content` 的 shadow DOM 里，且 **悬停代码块时才创建**
  // （Cherry 每次 hover 重建），所以必须先 hover 再读计算样式。
  await page.locator('.chat-markdown t-chat-md-content pre').first().hover();
  await page.waitForTimeout(400);
  const copyBg = await page.evaluate(() => {
    const hosts = Array.from(document.querySelectorAll('.chat-markdown t-chat-md-content'));
    for (const host of hosts) {
      const btn = host.shadowRoot?.querySelector('.cherry-copy-code-block');
      if (btn) return getComputedStyle(btn).backgroundColor;
    }
    return null;
  });
  ok(copyBg === 'rgba(0, 0, 0, 0)', 'A159 复制按钮背景透明', copyBg ?? '按钮未出现');

  await ctx.close();
}

// ============= [3] 选区工具条 + 引用 =============
console.log('\n[3] 选区工具条：复制 / 引用');
{
  const { ctx, page } = await newPage();
  await gotoReady(page, base + '/chat/s1');
  await page.waitForTimeout(1200);

  const selectText = async () => {
    const picked = await page.evaluate(() => {
      const host = document.querySelector('.chat-markdown t-chat-md-content');
      const sr = host && host.shadowRoot;
      if (!sr) return { ok: false, reason: 'no shadowRoot' };
      const walker = document.createTreeWalker(sr, NodeFilter.SHOW_TEXT);
      let node = null;
      while ((node = walker.nextNode())) {
        if ((node.textContent || '').trim().length > 10) break;
      }
      if (!node) return { ok: false, reason: 'no text node' };
      const raw = node.textContent;
      const lead = raw.length - raw.trimStart().length;
      const len = Math.min(10, raw.trim().length);
      const range = document.createRange();
      range.setStart(node, lead);
      range.setEnd(node, lead + len);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      const rect = range.getBoundingClientRect();
      document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, clientX: rect.left + 4, clientY: rect.top + 4 }));
      return { ok: true, text: sel.toString(), rect: { x: rect.left, y: rect.top, w: rect.width, h: rect.height } };
    });
    await page.waitForTimeout(200);
    return picked;
  };

  const picked = await selectText();
  ok(picked.ok, '能在 markdown shadow DOM 里建立选区', picked.reason || `「${picked.text}」`);

  const bar = page.locator('[data-selection-toolbar]');
  ok(await bar.count() === 1, '选区工具条出现');

  if (await bar.count() === 1) {
    const labels = await bar.locator('button').allTextContents();
    ok(labels.some(t => t.includes('复制')), '工具条有「复制」', labels.join(' | '));
    ok(labels.some(t => t.includes('引用')), '工具条有「引用」', labels.join(' | '));

    await bar.locator('button', { hasText: '引用' }).click();
    await page.waitForTimeout(250);
    ok(await page.locator('[data-selection-toolbar]').count() === 0, '点「引用」后工具条收起');

    // Phase 2：引用是带来源的卡，不再是塞进正文的一整段 `> `
    const quoteBar = page.locator('[data-composer-quote]');
    ok(await quoteBar.count() === 1, '引用变成结构化卡片');
    const quoteText = await quoteBar.textContent();
    ok(!!quoteText && quoteText.includes(picked.text.slice(0, 4)), '引用卡摘要与选中文字一致', String(quoteText).slice(0, 60));
    ok(!!quoteText && /WorkBuddy/.test(quoteText), '引用卡带来源（哪位 Agent）', String(quoteText).slice(0, 60));
    const focused = await page.evaluate(() => !!document.activeElement?.matches?.('[data-composer-input]'));
    ok(focused, '引用后自动聚焦输入框');
    const taValue = await page.locator('[data-composer-input]').inputValue();
    ok(!taValue.includes('> '), '正文没被引用撑满', JSON.stringify(taValue).slice(0, 40));

    await page.locator('[data-composer-quote-clear]').click();
    await page.waitForTimeout(150);
    ok(await page.locator('[data-composer-quote]').count() === 0, '一键取消引用');

    // 再引用一次并真发出去：证明发送时才拼回上下文，而不是引用时污染正文
    const second = await selectText();
    ok(second.ok, '取消后仍可再次引用');
    await bar.locator('button', { hasText: '引用' }).click();
    await page.waitForTimeout(200);
    await page.locator('[data-composer-input]').fill('请说明这段代码');
    await page.locator('[data-composer-send]').click();
    await page.waitForTimeout(450);
    let sent = null;
    try { sent = JSON.parse(String(lastChatBody ?? '{}')); } catch { sent = null; }
    ok(!!sent?.quote?.source?.includes('WorkBuddy'), '发送时引用走结构化 quote 字段（带来源）', String(lastChatBody).slice(0, 120));
    ok(!!sent?.quote?.text?.includes(second.text.slice(0, 4)), '结构化 quote 带着选中的原文');
    ok(!!sent?.message && !sent.message.includes('[引用'), '正文保持干净，不再把引用拼进消息体');
  }

  await page.screenshot({ path: join(OUT, 'a34-selection.png') });
  await ctx.close();
}

// ============= [4] 产物里不再有「深度求索」 =============
console.log('\n[4] 打包产物不再含「深度求索」');
{
  const assets = await readdir(join(DIST, 'assets'));
  let hit = null;
  for (const f of assets.filter(f => f.endsWith('.js'))) {
    const s = await readFile(join(DIST, 'assets', f), 'utf8');
    if (s.includes('深度求索')) { hit = f; break; }
  }
  ok(!hit, 'dist/assets 里没有「深度求索」', hit || 'clean');
}

// ============= [4b] Agent 资料页正文列宽 =============
// A3（需求）：560 → 760px。560 在 1440 窗口里是一条细长窄栏，右侧大段空白；
// 760 才装得下能力矩阵与权限说明的两列。这里直接量内层列的盒宽。
//
// 注意：通讯录没有独立路由（`/contacts` 不存在，深链只有 chat/projects/
// extensions/settings）。所以先落在 `/`（默认聊天栏），再点导航栏的
// 「通讯录」切过去。早先这里直接 goto `/contacts` 会落进 SPA 兜底页，
// `[data-agent-row]` 永远等不到。
console.log('\n[4b] Agent 资料页正文列宽 760px');
{
  const { ctx, page } = await newPage();
  await gotoReady(page, base + '/');
  await page.locator('[data-nav-rail] button[aria-label="通讯录"]').click();
  await page.waitForSelector('[data-agent-row]', { timeout: 10000 });
  await page.locator('[data-agent-row]').first().click();
  await page.waitForSelector('[data-agent-detail-col]', { timeout: 8000 });
  const detailWidth = await page.evaluate(() => {
    const el = document.querySelector('[data-agent-detail-col]');
    return el ? el.getBoundingClientRect().width : 0;
  });
  ok(detailWidth >= 759 && detailWidth <= 761, 'Agent 资料列宽 760px（原 560px）', `实测 ${Math.round(detailWidth)}px`);
  await ctx.close();
}

// ============= [5] 控制台 =============
console.log('\n[5] 控制台');
ok(errors.length === 0, '没有 console.error / pageerror', errors.slice(0, 3).join(' | ') || '0');

await browser.close();
server.close();

console.log(`\n=== ${checks.total - failures.length}/${checks.total} 通过 ===`);
if (failures.length) {
  console.log('失败：' + failures.join(' / '));
  process.exit(1);
}
