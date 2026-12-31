/**
 * ADE 三件套 UI 行为闸门（2026-12-30）。
 *
 * 覆盖本轮新增的两项前端能力：
 *   [1] 工作区「改动」面板的行级批注：点 diff 行上的批注按钮 → 该行以
 *       「文件:行号 + 原文」进入输入区的引用卡（复用既有 ComposerQuoteBar），
 *       发送时拼成 `[引用 · 文件:行号]` 上下文；
 *   [2] 新建对话页的「隔离工作树」显式开关：默认勾选；取消勾选后发消息，
 *       /api/chat 请求体明确带 `worktree:false`；保持勾选时不下发该键
 *       （交给后端按目录判定，非 Git 目录不会被 400 硬拒）。
 *
 * 全离线：静态服务器托管 dist/ + Playwright 拦 /api/** 喂夹具。
 * 运行：node scripts/verify-ade-ui.mjs（需先 npm run build）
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

const DEMO_CWD = 'E:/proj/demo';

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
  {
    id: 'new1',
    title: '新对话',
    agent_id: 'workbuddy',
    model: 'claude-sonnet-4-5',
    kind: 'direct',
    agent_ids: null,
    orchestration: null,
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
  dirtyCount: 1,
  files: [
    {
      path: 'src/demo.ts',
      status: 'M',
      staged: false,
      unstaged: true,
      additions: 1,
      deletions: 1,
      isBinary: false,
    },
  ],
};

const GIT_DIFF = {
  path: 'src/demo.ts',
  mode: 'working',
  isBinary: false,
  truncated: false,
  hunks: [
    {
      oldStart: 1,
      newStart: 1,
      mode: 'replace',
      lines: [
        { kind: 'context', text: 'const a = 1;', oldLine: 1, newLine: 1 },
        { kind: 'del', text: 'const b = 2;', oldLine: 2 },
        { kind: 'add', text: 'const b = 20;', newLine: 2 },
        { kind: 'context', text: 'const c = 3;', oldLine: 3, newLine: 3 },
      ],
    },
  ],
};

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

let lastChatBody = null;

async function newPage(opts = {}) {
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
    if (url.includes('/api/agents/probe')) return json({ agents: AGENTS });
    if (/\/api\/agents(\?|$)/.test(url)) return json({ agents: AGENTS });
    if (/\/api\/models/.test(url)) return json({ models: MODELS });
    if (/\/api\/sessions\/[^/]+\/git\/status/.test(url)) return json(GIT_STATUS);
    if (/\/api\/sessions\/[^/]+\/git\/diff/.test(url)) return json(GIT_DIFF);
    if (/\/api\/sessions\/[^/]+\/worktree$/.test(url)) {
      return json({ enabled: true, isRepo: true, branch: 'opc/session-demo', status: 'active' });
    }
    if (/\/api\/sessions\/[^/]+\/git\//.test(url)) return json({ ok: true });
    if (/\/api\/sessions\/[^/]+$/.test(url)) {
      const id = url.split('/api/sessions/')[1].split('?')[0];
      const session = SESSIONS.find(s => s.id === id) ?? SESSIONS[0];
      return json({ session, messages: id === 's1' ? MESSAGES_S1 : [] });
    }
    if (/\/api\/sessions/.test(url)) return json({ sessions: opts.noSessions ? [] : SESSIONS });
    if (url.includes('/api/fs/')) return json({ root: DEMO_CWD, path: '', entries: [] });
    return json({});
  });
  return { ctx, page };
}

// ============= [1] 工作区改动面板：行级批注回填输入框 =============
console.log('\n[1] Diff 行级批注 → 引用卡 → 发送上下文');
{
  const { ctx, page } = await newPage();
  await gotoReady(page, base + '/chat/s1');

  // 宽屏默认可能已展开工作区；没展开就点头部开关
  const expand = page.locator('[data-workspace-toggle="expand"]');
  if (await expand.count()) {
    await expand.first().click();
  }
  await page.waitForSelector('[data-tc-column="workspace"]', { timeout: 8000 });

  // 切到「改动」标签
  await page.locator('[role="tab"]', { hasText: '改动' }).click();
  await page.waitForSelector('[data-workspace-changes]', { timeout: 8000 });
  await page.waitForSelector('[data-diff-annotate]', { timeout: 8000 });

  const annotateCount = await page.locator('[data-diff-annotate]').count();
  ok(annotateCount === 4, '有内容的 diff 行都带批注按钮（空行不渲染）', `count=${annotateCount}`);

  // 点「新增行」const b = 20; 的批注按钮
  const addLine = page.locator('.tc-diffline.is-add').first();
  await addLine.hover();
  await page.waitForTimeout(200);
  const annotateBtn = addLine.locator('[data-diff-annotate]');
  const btnOpacity = await annotateBtn.evaluate(el => getComputedStyle(el).opacity);
  ok(btnOpacity === '1', '悬停 diff 行后批注按钮显形', `opacity=${btnOpacity}`);
  await annotateBtn.click();
  await page.waitForTimeout(300);

  const quoteBar = page.locator('[data-composer-quote]');
  ok((await quoteBar.count()) === 1, '输入区出现引用卡');
  const quoteText = (await quoteBar.textContent()) ?? '';
  ok(quoteText.includes('src/demo.ts:2'), '引用卡带出处 文件:行号', quoteText.slice(0, 80));
  ok(quoteText.includes('const b = 20;'), '引用卡摘要带该行原文', quoteText.slice(0, 80));
  const focused = await page.evaluate(() => !!document.activeElement?.matches?.('[data-composer-input]'));
  ok(focused, '批注后自动聚焦输入框');
  const noticeText = (await page.locator('[data-workspace-changes]').textContent()) ?? '';
  ok(noticeText.includes('已带入输入框'), '面板给出「已带入输入框」反馈');

  // 写批注并发送：验证上下文拼装顺序 引用 → 正文
  await page.locator('[data-composer-input]').fill('这一行改成 30');
  await page.locator('[data-composer-send]').click();
  await page.waitForTimeout(500);
  const body = String(lastChatBody ?? '');
  let sent = null;
  try { sent = JSON.parse(body); } catch { sent = null; }
  ok(sent?.quote?.source === 'src/demo.ts:2', '发送体带结构化引用出处', body.slice(0, 120));
  ok(sent?.quote?.text?.includes('const b = 20;'), '结构化引用带被批注的原文');
  ok(sent?.message?.includes('这一行改成 30'), '发送体带用户批注正文');
  ok(!sent?.message?.includes('[引用'), '正文不再被引用文本污染');
  ok((await quoteBar.count()) === 0, '发送后引用卡清场');
  await page.screenshot({ path: join(OUT, 'ade-annotate.png') });
  await ctx.close();
}

// ============= [2] 新建对话页：隔离工作树开关 =============
console.log('\n[2] 新建对话页「隔离工作树」开关');
{
  const { ctx, page } = await newPage();
  await gotoReady(page, base + '/chat/new1');
  await page.waitForSelector('[data-newchat-worktree]', { timeout: 10000 });

  const box = page.locator('[data-newchat-worktree]');
  ok(await box.isChecked(), '开关默认勾选');
  const labelText = (await page.locator('[data-newchat-worktree-wrap]').textContent()) ?? '';
  ok(labelText.includes('隔离工作树'), '开关有可见标签「隔离工作树」', labelText.slice(0, 60));

  // 取消勾选 → 发送 → 请求体必须明确 worktree:false
  await box.uncheck();
  ok(!(await box.isChecked()), '可以取消勾选');
  await page.locator('[data-composer-input]').fill('直接改主仓');
  await page.locator('[data-composer-send]').click();
  await page.waitForTimeout(500);
  let parsed = null;
  try {
    parsed = JSON.parse(String(lastChatBody ?? '{}'));
  } catch {
    parsed = null;
  }
  ok(parsed?.worktree === false, '取消勾选后 /api/chat 明确下发 worktree:false', String(lastChatBody).slice(0, 120));
  await ctx.close();
}

{
  // 保持默认勾选 → 请求体不下发 worktree 键（交给后端按目录判定）
  const { ctx, page } = await newPage();
  await gotoReady(page, base + '/chat/new1');
  await page.waitForSelector('[data-newchat-worktree]', { timeout: 10000 });
  ok(await page.locator('[data-newchat-worktree]').isChecked(), '新页面仍默认勾选');
  await page.locator('[data-composer-input]').fill('隔离模式');
  await page.locator('[data-composer-send]').click();
  await page.waitForTimeout(500);
  let parsed = null;
  try {
    parsed = JSON.parse(String(lastChatBody ?? '{}'));
  } catch {
    parsed = null;
  }
  ok(parsed !== null && !Object.prototype.hasOwnProperty.call(parsed, 'worktree'), '默认勾选时不下发 worktree 键（非 Git 目录不 400）', String(lastChatBody).slice(0, 120));
  await page.screenshot({ path: join(OUT, 'ade-newchat-worktree.png') });
  await ctx.close();
}

// ============= [3] 真实入口：通讯录「发消息」→ 本地空壳会话 =============
// 真实用户进入新建对话页的唯一路径是先建一条本地空壳会话（A119）。
// 这条流程里 ChatPage 的「新对话」发送分支必须仍然生效 —— 否则新对话页上
// 选的目录 / 隔离开关在真实流程里根本发不出去（旧代码只看 !currentSession）。
console.log('\n[3] 真实入口：通讯录「发消息」→ 本地空壳会话');
{
  const { ctx, page } = await newPage({ noSessions: true });
  await gotoReady(page, base + '/');
  await page.locator('[data-nav-rail] button[aria-label="通讯录"]').first().click();
  await page.waitForSelector('[data-agent-row]', { timeout: 10000 });
  await page.locator('[data-agent-row]').first().click();
  await page.waitForTimeout(400);
  await page.locator('button', { hasText: '发消息' }).first().click();
  await page.waitForSelector('[data-newchat-worktree]', { timeout: 10000 });

  await page.locator('input[placeholder*="例如"]').first().fill('E:/proj/demo');
  await page.locator('[data-newchat-worktree]').uncheck();
  await page.locator('[data-composer-input]').fill('真实入口发一条');
  await page.locator('[data-composer-send]').click();
  await page.waitForTimeout(500);
  let parsed = null;
  try {
    parsed = JSON.parse(String(lastChatBody ?? '{}'));
  } catch {
    parsed = null;
  }
  ok(parsed?.worktree === false, '真实空壳会话流程也下发 worktree:false', String(lastChatBody).slice(0, 140));
  ok(parsed?.cwd === 'E:/proj/demo', '新对话页填的工作目录随首条消息送达', String(lastChatBody).slice(0, 140));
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
