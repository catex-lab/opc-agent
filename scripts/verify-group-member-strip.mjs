/**
 * 群聊成员单行头像条闸门（2026-12-27）。
 *
 * 守的是用户明确要的那条交互：成员再多也只占一行 40px，头像 28px 横排铺满，
 * 右缘与输入框卡片严格对齐；悬浮滚轮 / 拖动横向滑动；最右三点展开完整清单。
 *
 * 运行：node scripts/verify-group-member-strip.mjs（需先 npm run build）
 */
import { createServer } from 'node:http';
import { readFile, access } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { chromium } from 'playwright-core';
import { gotoReady } from './lib/goto-ready.mjs';
import { resolveChromePath } from './lib/chrome.mjs';

const ROOT = process.cwd();
const DIST = join(ROOT, 'dist');
const CHROME = resolveChromePath();
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
};

const failures = [];
let checks = 0;
function ok(cond, label, detail) {
  checks++;
  const d = detail === undefined ? '' : ` — ${String(detail)}`;
  if (!cond) failures.push(label + d);
  console.log(`  ${cond ? '✓' : '✗'} ${label}${d}`);
}

/* ── [A] 静态契约 ─────────────────────────────────────────────── */
console.log('\n[A] 静态契约');
{
  const strip = await readFile(join(ROOT, 'src/components/composer/GroupMemberStrip.tsx'), 'utf8');
  const composer = await readFile(join(ROOT, 'src/components/composer/ChatComposer.tsx'), 'utf8');
  const css = await readFile(join(ROOT, 'src/index.css'), 'utf8');
  const zh = await readFile(join(ROOT, 'src/i18n/zh.ts'), 'utf8');
  const en = await readFile(join(ROOT, 'src/i18n/en.ts'), 'utf8');

  ok(/const AVATAR_SIZE = 28/.test(strip) && /\.opc-member-strip-viewport/.test(css),
    'A-1 头像直径定档 28px，横滑视口样式在 index.css');
  ok(strip.includes("addEventListener('wheel', onWheel, { passive: false })") &&
    strip.includes('el.scrollLeft += e.deltaY'),
    'A-2 悬浮滚轮映射为横向滚动（非 passive，能阻止页面纵滚）');
  ok(strip.includes('MoreHorizontal') && strip.includes('data-group-member-expand') &&
    strip.includes('data-group-member-popover'),
    'A-3 最右三点图标常驻并可展开完整成员清单');
  ok(composer.includes('<GroupMemberStrip') && !/flex flex-wrap items-center gap-1\.5/.test(composer),
    'A-4 ChatComposer 改用单行头像条，不再折行 chip 行');
  ok(zh.includes("'chat.input.memberStripExpand'") && en.includes("'chat.input.memberStripExpand'"),
    'A-5 中英文都有展开 / 收起文案');
}

const NAMES = ['WorkBuddy','Codex','OpenCode','DevEco Code','Claude Code','Hermes','DeepSeek Harness','Cursor','Qoder','Qoder CN','ZCode','Pi','Antigravity','Kimi CLI','Qwen Code','Grok Build','Devin CLI','GitHub Copilot CLI','CodeBuddy Code','MiMo Code','MiniMax Code'];
// 40 位保证在 1440px 下必然横向溢出，才能真测滚轮 / 拖动横滑
const ALL_NAMES = [...NAMES, ...Array.from({ length: 19 }, (_, i) => `Extra Agent ${String(i + 1).padStart(2, '0')}`)];
const AGENTS = ALL_NAMES.map((name, i) => ({
  id: `agent-${i}`,
  name,
  vendor: 'Vendor',
  kind: 'cli',
  color: '#534AB7',
  capabilities: ['chat', 'code'],
  status: { availability: i % 3 === 0 ? 'needs-auth' : 'ready' },
}));
const GID = 'grp-strip-1';
const SESSION = {
  id: GID, title: '大群', agent_id: null, kind: 'group',
  agent_ids: JSON.stringify(AGENTS.map(a => a.id)), orchestration: 'dispatch',
  model: '', created_at: new Date().toISOString(),
};
const MESSAGES = [
  { id: 'u1', role: 'user', content: '你好', author_agent_id: null, created_at: new Date().toISOString() },
];

try {
  await access(join(DIST, 'index.html'));
} catch {
  console.error('缺少 dist/index.html，先 npm run build');
  process.exit(2);
}

const server = createServer(async (req, res) => {
  const p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  let file = join(DIST, p === '/' ? 'index.html' : p), body;
  try { body = await readFile(file); }
  catch { file = join(DIST, 'index.html'); body = await readFile(file); }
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
  if (/\/api\/agents\/[^/]+\/models/.test(url)) return json({ models: [] });
  if (url.includes('/api/agents/probe') || /\/api\/agents(\?|$)/.test(url)) return json({ agents: AGENTS });
  if (/\/api\/models/.test(url)) return json({ models: [], defaultModel: null });
  if (/\/api\/sessions\/[^/]+$/.test(url)) {
    if (route.request().method() === 'PATCH') return json({ ok: true });
    return json({ session: SESSION, messages: MESSAGES });
  }
  if (/\/api\/sessions/.test(url)) return json({ sessions: [SESSION] });
  return json({});
});

try {
  console.log('\n[B] 浏览器实测（单行、对齐、横滑、展开）');
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  await gotoReady(page, `${base}/chat/${GID}`);
  await page.waitForSelector('[data-group-member-strip]', { timeout: 8000 });
  await page.waitForTimeout(300);

  const layout = await page.evaluate(() => {
    const strip = document.querySelector('[data-group-member-strip]');
    const card = document.querySelector('[data-composer-card]');
    const avatars = [...document.querySelectorAll('[data-group-member-avatar]')];
    const sr = strip.getBoundingClientRect();
    const cr = card.getBoundingClientRect();
    return {
      stripCount: document.querySelectorAll('[data-group-member-strip]').length,
      stripHeight: Math.round(sr.height),
      stripRight: sr.right, cardRight: cr.right,
      stripLeft: sr.left, cardLeft: cr.left,
      avatarCount: avatars.length,
      avatarSizes: avatars.map(a => `${Math.round(a.getBoundingClientRect().width)}x${Math.round(a.getBoundingClientRect().height)}`),
      avatarTops: [...new Set(avatars.map(a => Math.round(a.getBoundingClientRect().top)))],
      caption: strip.querySelector('.opc-member-strip-caption')?.textContent?.trim(),
    };
  });

  ok(layout.stripCount === 1 && layout.caption === '@ 成员', 'B-0 页面已打开且单行头像条可见', `${layout.stripCount} / ${layout.caption}`);
  ok(layout.stripHeight === 40, 'B-1 成员条恒为一行 40px', `${layout.stripHeight}px`);
  ok(Math.abs(layout.stripRight - layout.cardRight) <= 1 && Math.abs(layout.stripLeft - layout.cardLeft) <= 1,
    'B-2 左右边沿与输入框卡片严格对齐（不越过输入框右侧）',
    `strip=[${layout.stripLeft},${layout.stripRight}] card=[${layout.cardLeft},${layout.cardRight}]`);
  ok(layout.avatarCount === ALL_NAMES.length && layout.avatarSizes.every(s => s === '28x28'),
    'B-3 全部 40 位成员都是 28px 头像', `${layout.avatarCount} 枚`);
  ok(layout.avatarTops.length === 1, 'B-4 所有头像在同一行，没有折行', layout.avatarTops.join(','));

  const vp = page.locator('[data-group-member-viewport]');
  const box = await vp.boundingBox();
  const beforeWheel = await vp.evaluate(el => el.scrollLeft);
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.wheel(0, 260);
  await page.waitForTimeout(180);
  const afterWheel = await vp.evaluate(el => el.scrollLeft);
  ok(afterWheel > beforeWheel + 100, 'B-5 悬浮滚轮让头像行向右滑动', `${beforeWheel} → ${afterWheel}`);

  const beforeDrag = await vp.evaluate(el => el.scrollLeft);
  await page.mouse.move(box.x + box.width - 30, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + 30, box.y + box.height / 2, { steps: 8 });
  await page.mouse.up();
  await page.waitForTimeout(120);
  const afterDrag = await vp.evaluate(el => el.scrollLeft);
  ok(afterDrag > beforeDrag + 100, 'B-6 按住拖动也能左右滑动', `${beforeDrag} → ${afterDrag}`);

  await page.locator('[data-group-member-expand]').click();
  await page.waitForSelector('[data-group-member-popover]', { timeout: 5000 });
  const chipCount = await page.locator('[data-group-member-chip]').count();
  ok(chipCount === ALL_NAMES.length, 'B-7 三点展开看到全部成员清单', `${chipCount}/${ALL_NAMES.length}`);

  await page.locator('[data-group-member-search]').fill('Extra Agent 07');
  await page.waitForTimeout(120);
  const filtered = await page.locator('[data-group-member-chip]').allTextContents();
  ok(filtered.length === 1 && filtered[0].includes('Extra Agent 07'), 'B-8 展开区可搜索成员', filtered.join(','));

  await page.locator('[data-group-member-chip]').first().click();
  await page.waitForTimeout(150);
  const ta = page.locator('textarea').first();
  const mentioned = await ta.inputValue().catch(() => '');
  ok(/@Extra Agent 07/.test(mentioned), 'B-9 点展开区成员可插入 @ 提及', JSON.stringify(mentioned));

  await page.locator('[data-group-member-search]').fill('');
  await page.waitForTimeout(120);
  await page.locator('[data-group-member-expand]').click();
  await page.waitForTimeout(120);
  ok((await page.locator('[data-group-member-popover]').count()) === 0, 'B-10 再点三点收起展开区');

  ok(errors.length === 0, 'B-11 全程零页面异常', errors.join(' | '));
} finally {
  await browser.close();
  server.close();
}

if (failures.length) {
  console.error(`\n✗ verify-group-member-strip：${checks - failures.length}/${checks} 通过，${failures.length} 条失败`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exitCode = 1;
} else {
  console.log(`\n✓ verify-group-member-strip：${checks}/${checks} 通过`);
}
