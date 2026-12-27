/**
 * 群聊成员单行头像条闸门（2026-12-27）。
 *
 * 守的是用户明确要的那条交互与视觉：
 *   · 成员再多也只占一行 24px，16px 头像横排铺满，左右与输入框卡片严格对齐；
 *   · 头像行与三点图标均无背景无边框，头像与三点之间的渐隐保留；
 *   · 悬浮滚轮 / 拖动横向滑动；最右三点展开完整清单；
 *   · 清单字号统一走 --text-caption 令牌、按字母排序、每行一个、可单选/多选 @、
 *     右上角仅关闭图标，点空白位置也关闭。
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
  const cssBlock = css.slice(css.indexOf('.opc-member-strip {'), css.indexOf('[data-composer-input]'));

  ok(/const AVATAR_SIZE = 16/.test(strip) && /const DOT_SIZE = 4/.test(strip) &&
    /\.opc-member-strip-viewport/.test(cssBlock),
    'A-1 头像直径定档 16px / 状态点 4px，横滑视口样式在 index.css');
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

  const stripRule = /\.opc-member-strip \{([^}]*)\}/.exec(cssBlock)?.[1] || '';
  const moreRule = /\.opc-member-strip-more \{([^}]*)\}/.exec(cssBlock)?.[1] || '';
  ok(/border:\s*0/.test(stripRule) && /background:\s*transparent/.test(stripRule) &&
    /border:\s*0/.test(moreRule) && /background:\s*transparent/.test(moreRule) &&
    !/border-left/.test(moreRule),
    'A-6 头像行与三点图标均无背景无边框');
  ok(/-webkit-mask-image:\s*linear-gradient/.test(cssBlock) &&
    /mask-image:\s*linear-gradient/.test(cssBlock),
    'A-7 头像行右端渐隐保留');
  ok(/\.opc-member-strip-caption \{[^}]*font-size:\s*var\(--text-caption\)/.test(cssBlock) &&
    /\.opc-member-strip-popover \{[^}]*font-size:\s*var\(--text-caption\)/.test(cssBlock) &&
    /\.opc-member-strip-row \{[^}]*font-size:\s*var\(--text-caption\)/.test(cssBlock),
    'A-8 @成员 文案与展开清单字号统一走 --text-caption 令牌');
  ok(/\.opc-member-strip-pop-list \{[^}]*flex-direction:\s*column/.test(cssBlock),
    'A-9 展开清单每行一个（纵向排列）');
  ok(strip.includes('sortAgents(list, { nameOf: m => m.name, idOf: m => m.id })'),
    'A-10 展开清单按字母排序');
  ok(strip.includes("document.addEventListener('pointerdown', onDown)") &&
    strip.includes('!rootRef.current?.contains(e.target as Node)'),
    'A-11 点击成员条以外空白位置即关闭展开清单');
  ok(/className="opc-member-strip-pop-close"[\s\S]*?>\s*<X size=\{13\}[^>]*\/>\s*<\/button>/.test(strip),
    'A-12 展开清单右上角关闭按钮只有图标子节点，无收起文字');
}

const NAMES = ['WorkBuddy','Codex','OpenCode','DevEco Code','Claude Code','Hermes','DeepSeek Harness','Cursor','Qoder','Qoder CN','ZCode','Pi','Antigravity','Kimi CLI','Qwen Code','Grok Build','Devin CLI','GitHub Copilot CLI','CodeBuddy Code','MiMo Code','MiniMax Code'];
// 80 位保证 16px 头像在 1440px 下必然横向溢出，才能真测滚轮 / 拖动横滑
const ALL_NAMES = [...NAMES, ...Array.from({ length: 59 }, (_, i) => `Extra Agent ${String(i + 1).padStart(2, '0')}`)];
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
  console.log('\n[B] 浏览器实测（单行、无背景、对齐、渐隐、横滑、展开）');
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  await gotoReady(page, `${base}/chat/${GID}`);
  await page.waitForSelector('[data-group-member-strip]', { timeout: 8000 });
  await page.waitForTimeout(300);

  const layout = await page.evaluate(() => {
    const strip = document.querySelector('[data-group-member-strip]');
    const card = document.querySelector('[data-composer-card]');
    const more = strip.querySelector('[data-group-member-expand]');
    const viewport = strip.querySelector('[data-group-member-viewport]');
    const caption = strip.querySelector('.opc-member-strip-caption');
    const avatars = [...document.querySelectorAll('[data-group-member-avatar]')];
    const sr = strip.getBoundingClientRect();
    const cr = card.getBoundingClientRect();
    const s = getComputedStyle(strip);
    const m = getComputedStyle(more);
    const v = getComputedStyle(viewport);
    return {
      stripCount: document.querySelectorAll('[data-group-member-strip]').length,
      stripHeight: Math.round(sr.height),
      stripRight: sr.right, cardRight: cr.right,
      stripLeft: sr.left, cardLeft: cr.left,
      stripBg: s.backgroundColor, stripBorder: s.borderTopWidth,
      moreBg: m.backgroundColor, moreBorder: m.borderLeftWidth,
      captionSize: getComputedStyle(caption).fontSize,
      mask: v.maskImage || v.webkitMaskImage,
      caption: caption.textContent?.trim(),
      avatarCount: avatars.length,
      avatarSizes: avatars.map(a => `${Math.round(a.getBoundingClientRect().width)}x${Math.round(a.getBoundingClientRect().height)}`),
      avatarTops: [...new Set(avatars.map(a => Math.round(a.getBoundingClientRect().top)))],
    };
  });

  ok(layout.stripCount === 1 && layout.caption === '@ 成员', 'B-0 页面已打开且单行头像条可见', `${layout.stripCount} / ${layout.caption}`);
  ok(layout.stripHeight === 24, 'B-1 成员条恒为一行 24px', `${layout.stripHeight}px`);
  ok(Math.abs(layout.stripRight - layout.cardRight) <= 1 && Math.abs(layout.stripLeft - layout.cardLeft) <= 1,
    'B-2 左右边沿与输入框卡片严格对齐（不越过输入框右侧）',
    `strip=[${layout.stripLeft},${layout.stripRight}] card=[${layout.cardLeft},${layout.cardRight}]`);
  ok(layout.avatarCount === ALL_NAMES.length && layout.avatarSizes.every(s => s === '16x16'),
    'B-3 全部 80 位成员都是 16px 头像', `${layout.avatarCount} 枚`);
  ok(layout.avatarTops.length === 1, 'B-4 所有头像在同一行，没有折行', layout.avatarTops.join(','));
  ok(layout.stripBg === 'rgba(0, 0, 0, 0)' && layout.stripBorder === '0px' &&
    layout.moreBg === 'rgba(0, 0, 0, 0)' && layout.moreBorder === '0px',
    'B-5 头像行与三点图标均无背景无边框',
    `strip=${layout.stripBg}/${layout.stripBorder} more=${layout.moreBg}/${layout.moreBorder}`);
  ok(layout.captionSize === '11px', 'B-6 @成员 文案恢复原字号（--text-caption 11px）', layout.captionSize);
  ok(/linear-gradient/.test(layout.mask), 'B-7 头像与三点之间的渐隐保留', layout.mask);

  const vp = page.locator('[data-group-member-viewport]');
  const box = await vp.boundingBox();
  const beforeWheel = await vp.evaluate(el => el.scrollLeft);
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.wheel(0, 260);
  await page.waitForTimeout(180);
  const afterWheel = await vp.evaluate(el => el.scrollLeft);
  ok(afterWheel > beforeWheel + 100, 'B-8 悬浮滚轮让头像行向右滑动', `${beforeWheel} → ${afterWheel}`);

  const beforeDrag = await vp.evaluate(el => el.scrollLeft);
  await page.mouse.move(box.x + box.width - 30, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + 30, box.y + box.height / 2, { steps: 8 });
  await page.mouse.up();
  await page.waitForTimeout(120);
  const afterDrag = await vp.evaluate(el => el.scrollLeft);
  ok(afterDrag > beforeDrag + 100, 'B-9 按住拖动也能左右滑动', `${beforeDrag} → ${afterDrag}`);

  await page.locator('[data-group-member-expand]').click();
  await page.waitForSelector('[data-group-member-popover]', { timeout: 5000 });
  const chipCount = await page.locator('[data-group-member-chip]').count();
  ok(chipCount === ALL_NAMES.length, 'B-10 三点展开看到全部成员清单', `${chipCount}/${ALL_NAMES.length}`);

  const listInfo = await page.evaluate(() => {
    const pop = document.querySelector('[data-group-member-popover]');
    const rows = [...pop.querySelectorAll('[data-group-member-chip]')];
    const rects = rows.map(r => r.getBoundingClientRect());
    const names = rows.map(r => r.querySelector('.opc-member-strip-row-name')?.textContent?.trim());
    const close = pop.querySelector('.opc-member-strip-pop-close');
    return {
      names,
      uniqueLefts: [...new Set(rects.map(r => Math.round(r.left)))].length,
      strictlyDescendingTop: rects.every((r, i) => i === 0 || r.top > rects[i - 1].top),
      maxRowHeight: Math.max(...rects.map(r => Math.round(r.height))),
      rowFontSize: getComputedStyle(rows[0]).fontSize,
      headFontSize: getComputedStyle(pop.querySelector('.opc-member-strip-pop-head')).fontSize,
      searchFontSize: getComputedStyle(pop.querySelector('.opc-member-strip-pop-search input')).fontSize,
      closeText: close.textContent?.trim() || '',
      closeSvg: !!close.querySelector('svg'),
    };
  });
  const expected = [...ALL_NAMES].sort((a, b) => a.localeCompare(b, 'zh-Hans-CN', { sensitivity: 'base' }));
  ok(JSON.stringify(listInfo.names) === JSON.stringify(expected),
    'B-11 展开清单按字母排序', `${listInfo.names.slice(0, 5).join(', ')} …`);
  ok(listInfo.uniqueLefts === 1 && listInfo.strictlyDescendingTop && listInfo.maxRowHeight <= 32,
    'B-12 展开清单每行一个（单列、行高 ≤32px）',
    `left档=${listInfo.uniqueLefts} maxH=${listInfo.maxRowHeight}`);
  ok(listInfo.rowFontSize === '11px' && listInfo.headFontSize === '11px' && listInfo.searchFontSize === '11px',
    'B-13 展开清单字号统一走 --text-caption（11px）',
    `${listInfo.headFontSize}/${listInfo.searchFontSize}/${listInfo.rowFontSize}`);
  ok(listInfo.closeSvg && listInfo.closeText === '',
    'B-14 右上角仅有图标关闭按钮，无文字', JSON.stringify(listInfo.closeText));

  await page.locator('[data-group-member-search]').fill('Extra Agent 0');
  await page.waitForTimeout(120);
  const filtered = await page.locator('.opc-member-strip-row-name').allTextContents();
  ok(filtered.length === 9 && filtered[0] === 'Extra Agent 01',
    'B-15 展开区可搜索成员（结果同样按字母排序）', filtered.join(', '));

  await page.locator('[data-group-member-chip]').nth(0).click();
  await page.locator('[data-group-member-chip]').nth(1).click();
  await page.waitForTimeout(150);
  const ta = page.locator('textarea').first();
  const mentioned = await ta.inputValue().catch(() => '');
  const pressed = await page.locator('[data-group-member-chip]').evaluateAll(els =>
    els.slice(0, 2).map(e => e.getAttribute('aria-pressed')));
  ok(/@Extra Agent 01/.test(mentioned) && /@Extra Agent 02/.test(mentioned) &&
    pressed.every(p => p === 'true'),
    'B-16 展开清单支持多选 @（两行同时选中并写入正文）', JSON.stringify(mentioned));
  await page.locator('[data-group-member-chip]').nth(0).click();
  await page.waitForTimeout(150);
  const afterCancel = await ta.inputValue().catch(() => '');
  ok(!/@Extra Agent 01/.test(afterCancel) && /@Extra Agent 02/.test(afterCancel),
    'B-17 单选取消 @ 不影响其他已选项', JSON.stringify(afterCancel));

  await page.locator('.opc-member-strip-pop-close').click();
  await page.waitForTimeout(120);
  ok((await page.locator('[data-group-member-popover]').count()) === 0, 'B-18 右上角关闭按钮收起清单');

  await page.locator('[data-group-member-expand]').click();
  await page.waitForSelector('[data-group-member-popover]');
  await page.mouse.click(12, 12);
  await page.waitForTimeout(120);
  ok((await page.locator('[data-group-member-popover]').count()) === 0, 'B-19 点击空白位置关闭成员列表');

  ok(errors.length === 0, 'B-20 全程零页面异常', errors.join(' | '));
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
