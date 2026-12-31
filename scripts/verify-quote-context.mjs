/**
 * 输入区上下文与 Antigravity 三态交互闸门（2026-12-31）。
 *
 * 覆盖：
 *   [1] 引用胶囊在 [data-composer-card] 内的上下文区；单行截断 + 紧凑高度 +
 *       悬停显 × 与全文浮层 + 点击定位原文持续高亮 + 再点取消 + 发送走结构化 quote 字段；
 *       多次引用（2026-12-31）：按序追加多颗胶囊、去重、逐条移除、上限 10 条
 *   [2] 超长粘贴变「长文胶囊」，同处上下文区（不再混进附件 chip 行），
 *       单行紧凑、悬停全文浮层、点击预览弹层、弹层里「展开进正文」
 *   [3] 引用 + 长文 + 附件 + 正文共存时 DOM 层级与发送拼装顺序不变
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
  {
    id: 'm3',
    session_id: 's1',
    role: 'assistant',
    content: '这是一段很长的说明文字，用来验证段落级降级高亮不会整条染色。',
    model: 'claude-sonnet-4-5',
    author_agent_id: 'workbuddy',
    created_at: new Date(now + 1000).toISOString(),
    blocks: [
      {
        id: 'b3',
        type: 'text',
        text: '这是一段很长的说明文字，用来验证段落级降级高亮不会整条染色。',
        state: 'done',
      },
    ],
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

// 多次引用（2026-12-31）：引用按序追加成多颗胶囊，按下标点选
const chipAt = (page, i) => page.locator('[data-composer-quote]').nth(i);
const clickLocate = async (page, i) => {
  await chipAt(page, i).locator('[data-quote-text]').click();
  await page.waitForTimeout(150);
};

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
  ok(quoteText.includes('WorkBuddy'), '引用胶囊带来源（浮层头）');
  // 胶囊化（2026-12-31）：单行截断 + 紧凑高度，不再占整块卡片
  const chipGeom = await bar.evaluate(el => {
    const label = el.querySelector('[data-quote-text]');
    const cs = label ? getComputedStyle(label) : null;
    const rect = el.getBoundingClientRect();
    return {
      whiteSpace: cs?.whiteSpace,
      textOverflow: cs?.textOverflow,
      truncated: !!label && label.scrollWidth > label.clientWidth,
      height: Math.round(rect.height),
      radius: getComputedStyle(el).borderRadius,
    };
  });
  ok(
    chipGeom.whiteSpace === 'nowrap' && chipGeom.textOverflow === 'ellipsis' && chipGeom.truncated,
    '长引用在胶囊里单行截断（省略号）',
    JSON.stringify(chipGeom)
  );
  ok(
    chipGeom.height <= 32 && chipGeom.radius === '999px',
    '引用是紧凑胶囊（≤32 高 / 全圆角）',
    JSON.stringify(chipGeom)
  );

  const clearBefore = await page.locator('[data-composer-quote-clear]').evaluate(el => getComputedStyle(el).opacity);
  ok(clearBefore === '0', '未悬停时 × 不显形（图标位是引用图标）', clearBefore);

  ok(await page.locator('[data-quote-pop]').count() === 1, '引用胶囊带全文浮层节点');
  const popBefore = await page.locator('[data-quote-pop]').evaluate(el => getComputedStyle(el).display);
  ok(popBefore === 'none', '未悬停时浮层不遮挡');

  await bar.hover();
  await page.waitForTimeout(350);
  const popAfter = await page.locator('[data-quote-pop]').evaluate(el => getComputedStyle(el).display);
  ok(popAfter === 'block', '悬停后显示全文浮层');
  const clearAfter = await page.locator('[data-composer-quote-clear]').evaluate(el => getComputedStyle(el).opacity);
  ok(Number(clearAfter) > 0.95, '悬停后 × 显形（可移除）', clearAfter);
  const popText = (await page.locator('[data-quote-pop]').textContent()) ?? '';
  ok(popText.includes('引用原文第 8 行'), '浮层给的是全文，不是摘要');
  ok(await page.locator('[data-quote-locate-hint]').count() === 0, '引用浮层没有定位提示节点');
  ok(!/已定位原文|点击定位原文/.test(popText), '引用浮层没有定位提示文案', popText.slice(0, 80));

  // 点击定位（第一条）：引用的长文在 m2 正文里找不到 → L3 只染气泡正文（不再整条描边）
  await clickLocate(page, 0);
  ok((await page.locator('[data-message-id="m2"]').getAttribute('data-quote-locate-tier')) === 'message',
    '找不到原文时降级 L3（气泡正文）');
  ok(await page.locator('[data-message-id="m2"] .tc-bubble-assistant.tc-quote-msg').count() === 1,
    'L3 只染气泡正文容器（tc-quote-msg）');
  ok(await page.locator('[data-message-id="m2"] [data-msg-header] .tc-quote-msg').count() === 0,
    'L3 不含消息头部');
  ok(await page.locator('.tc-quote-mark, .tc-quote-block, .tc-quote-hit').count() === 0,
    'L3 不画命中句 / 段落高亮，旧整条描边类已退役');
  ok((await chipAt(page, 0).getAttribute('data-quote-active')) === 'true', '引用卡同步进入激活态');
  await clickLocate(page, 0);
  ok(await page.locator('.tc-quote-msg, .tc-quote-mark, .tc-quote-block').count() === 0, '再点取消原文高亮');
  ok((await page.locator('[data-message-id="m2"]').getAttribute('data-quote-locate-tier')) === null,
    '取消后复位 tier 标记');
  ok((await chipAt(page, 0).getAttribute('data-quote-active')) === null, '引用卡退出激活态');

  // 第二次引用追加成新胶囊（不覆盖第一条）；L1 精确命中：只亮被引的那一句
  await emitQuote(page, '改好了。', 'WorkBuddy · 助手回复', 'm2');
  await page.waitForTimeout(150);
  ok(await page.locator('[data-composer-quote]').count() === 2, '第二次引用追加为新胶囊，不覆盖第一次');
  const chipTexts = (await page.locator('[data-composer-quote] [data-quote-text]').allTextContents())
    .map(s => s.trim());
  ok(chipTexts[0].includes('引用原文第 1 行') && chipTexts[1] === '改好了。',
    '两条引用按添加顺序排列', JSON.stringify(chipTexts));

  await clickLocate(page, 1);
  await page.waitForTimeout(100);
  ok((await page.locator('[data-message-id="m2"]').getAttribute('data-quote-locate-tier')) === 'exact',
    '引文能在正文找到时走 L1 精确命中');
  ok((await chipAt(page, 0).getAttribute('data-quote-active')) === null &&
    (await chipAt(page, 1).getAttribute('data-quote-active')) === 'true',
    '切到另一颗胶囊时激活态随之切换（高亮是单例）');
  const marks = page.locator('[data-message-id="m2"] mark.tc-quote-mark');
  const markCount = await marks.count();
  ok(markCount >= 1, '命中句被包成 mark.tc-quote-mark', String(markCount));
  const markText = ((await marks.allTextContents()).join('')).replace(/\s+/g, ' ').trim();
  ok(markText === '改好了。', '高亮范围就是被引的那一句，不是整条消息', markText);
  const markStyle = await marks.first().evaluate(el => {
    const cs = getComputedStyle(el);
    return {
      bg: cs.backgroundColor,
      radius: cs.borderRadius,
      inShadow: !!el.getRootNode()?.host,
    };
  });
  ok(markStyle.bg !== 'rgba(0, 0, 0, 0)' && markStyle.radius === '4px',
    '命中句有柔和底色与圆角（不是尖锐外框）', JSON.stringify(markStyle));
  ok(markStyle.inShadow, '命中句在助手正文 shadow DOM 内也被样式化');
  ok(await page.locator('[data-message-id="m2"] [data-msg-header] mark.tc-quote-mark').count() === 0,
    '消息头部不被高亮');
  ok(await page.locator('.tc-quote-hit').count() === 0, '旧的整条容器高亮类不再出现');
  await clickLocate(page, 1);
  ok(await page.locator('.tc-quote-mark').count() === 0, '再点取消：命中句 mark 被解包清掉');
  ok((await chipAt(page, 1).getAttribute('data-quote-active')) === null, '取消后胶囊退出激活态');

  // 第三次引用继续追加；L2 段落降级：引用与正文标点不同 → 精确失败，首词模糊命中段落
  await emitQuote(page, '这是一段很长的说明文字 用来验证段落级降级高亮', 'WorkBuddy · 助手回复', 'm3');
  await page.waitForTimeout(150);
  ok(await page.locator('[data-composer-quote]').count() === 3, '第三次引用继续追加');
  await clickLocate(page, 2);
  await page.waitForTimeout(100);
  ok((await page.locator('[data-message-id="m3"]').getAttribute('data-quote-locate-tier')) === 'block',
    '精确未命中但首词命中时降级 L2 段落');
  ok(await page.locator('[data-message-id="m3"] .tc-quote-block').count() === 1, '段落被加 tc-quote-block');
  ok(await page.locator('[data-message-id="m3"] mark.tc-quote-mark').count() === 0, 'L2 不包命中句 mark');
  const blockStyle = await page.locator('[data-message-id="m3"] .tc-quote-block').evaluate(el => {
    const cs = getComputedStyle(el);
    return { bg: cs.backgroundColor, shadow: cs.boxShadow, radius: cs.borderRadius };
  });
  ok(
    blockStyle.bg !== 'rgba(0, 0, 0, 0)' && blockStyle.shadow.includes('inset') && blockStyle.radius === '8px',
    'L2 段落高亮为软底 + 左竖条 + 圆角',
    JSON.stringify(blockStyle)
  );
  await clickLocate(page, 2);
  ok(await page.locator('.tc-quote-block').count() === 0, '再点取消段落高亮');

  // 去重：同一条（messageId + 原文）再次引用不新增胶囊，并定位到已有那颗
  await emitQuote(page, '改好了。', 'WorkBuddy · 助手回复', 'm2');
  await page.waitForTimeout(250);
  ok(await page.locator('[data-composer-quote]').count() === 3, '重复引用不新增胶囊（messageId + 原文去重）');
  ok((await chipAt(page, 1).getAttribute('data-quote-active')) === 'true', '重复引用定位到已有胶囊（激活态）');
  ok((await page.locator('[data-message-id="m2"]').getAttribute('data-quote-locate-tier')) === 'exact',
    '重复引用同时精确定位原文');

  // 逐条移除：× 移除中间一颗，其余顺序不变
  await chipAt(page, 1).locator('[data-composer-quote-clear]').click();
  await page.waitForTimeout(150);
  ok(await page.locator('[data-composer-quote]').count() === 2, '× 移除中间一颗，其余保留');
  const afterRemove = (await page.locator('[data-composer-quote] [data-quote-text]').allTextContents())
    .map(s => s.trim());
  ok(afterRemove[0].includes('引用原文第 1 行') && afterRemove[1].includes('这是一段很长的说明文字'),
    '移除后剩余两条顺序不变', JSON.stringify(afterRemove));
  ok(await page.locator('.tc-quote-mark, .tc-quote-block, .tc-quote-msg').count() === 0,
    '移除引用清掉原文高亮');

  // 上限 10 条：超出明确拒绝（提示 + 不静默丢）
  for (let i = 0; i < 8; i += 1) {
    await emitQuote(page, `上限占位引用第 ${i + 1} 段`, 'WorkBuddy · 助手回复', 'm3');
  }
  await page.waitForTimeout(150);
  ok(await page.locator('[data-composer-quote]').count() === 10, '引用最多保留 10 条');
  await emitQuote(page, '第 11 条不该被加进来', 'WorkBuddy · 助手回复', 'm3');
  await page.waitForTimeout(250);
  ok(await page.locator('[data-composer-quote]').count() === 10, '第 11 条被拒绝（超出上限不静默丢）');
  ok(await page.locator('[class*="t-message"]').count() >= 1, '超限给了明确提示');

  // 逐条移除可清空引用列表
  while (await page.locator('[data-composer-quote]').count() > 0) {
    await page.locator('[data-composer-quote-clear]').first().click();
    await page.waitForTimeout(60);
  }
  ok(await page.locator('[data-composer-quote]').count() === 0, '逐条移除可清空引用列表');
  ok(await page.locator('.tc-quote-mark, .tc-quote-block, .tc-quote-msg').count() === 0,
    '清空引用同时清掉原文高亮');

  // 发送：结构化 quotes 数组（多次引用），quote 保留首条兼容
  await emitQuote(page, '引用原文用于发送');
  await page.locator('[data-composer-input]').fill('请说明这段');
  await page.locator('[data-composer-send]').click();
  await page.waitForTimeout(400);
  let sent = null;
  try { sent = JSON.parse(String(lastChatBody ?? '{}')); } catch { sent = null; }
  ok(sent?.quote?.source === 'WorkBuddy · 助手回复', '发送体带结构化 quote 出处（兼容首条）');
  ok(sent?.quote?.text === '引用原文用于发送', '结构化 quote 带完整原文');
  ok(Array.isArray(sent?.quotes) && sent.quotes.length === 1 && sent.quotes[0].text === '引用原文用于发送',
    '发送体带结构化 quotes 数组（多次引用）');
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

  // 长文胶囊（2026-12-31 胶囊化）：单行紧凑，点击开预览弹层，弹层里保留「展开进正文」
  const snipGeom = await page.locator('[data-attachment-kind="snippet"]').evaluate(el => {
    const label = el.querySelector('.opc-chip-label');
    const cs = label ? getComputedStyle(label) : null;
    return {
      height: Math.round(el.getBoundingClientRect().height),
      whiteSpace: cs?.whiteSpace,
      textOverflow: cs?.textOverflow,
    };
  });
  ok(
    snipGeom.height <= 32 && snipGeom.whiteSpace === 'nowrap' && snipGeom.textOverflow === 'ellipsis',
    '长文是单行紧凑胶囊',
    JSON.stringify(snipGeom)
  );

  await page.locator('[data-attachment-kind="snippet"] [data-attachment-preview]').click();
  await page.waitForTimeout(250);
  const preview = (await page.locator('[data-attachment-preview-text]').textContent()) ?? '';
  ok(preview.includes('line-39'), '预览弹层给的是全文');
  ok(await page.locator('[data-attachment-expand]').count() === 1, '预览弹层里保留「展开进正文」入口');

  await page.locator('[data-attachment-expand]').click();
  await page.waitForTimeout(250);
  ok(await page.locator('[data-attachment-preview-text]').count() === 0, '展开后预览弹层关闭');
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
