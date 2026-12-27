/**
 * 发起群聊弹窗「全选」闸门（2026-12-27，A 方案）。
 *
 * 守的是用户拍板的位置与语义：
 *   · 入口在 AGENT 分组标题行右侧，与数量并列，不嵌进折叠按钮；
 *   · 全选作用于「当前筛选出的 AGENT」，并追加到已选（不清掉搜索前已勾的人）；
 *   · 全部筛选项已选时同一按钮变「取消全选」，只取消这一批；
 *   · 分组收起 / 搜出空时入口一起收起；窄屏右栏收起时入口仍在。
 *
 * 运行：node scripts/verify-new-group-select-all.mjs（需先 npm run build）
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
  const src = await readFile(join(ROOT, 'src/components/NewGroupDialog.tsx'), 'utf8');
  const zh = await readFile(join(ROOT, 'src/i18n/zh.ts'), 'utf8');
  const en = await readFile(join(ROOT, 'src/i18n/en.ts'), 'utf8');

  ok(zh.includes("'newGroup.selectAll': '全选'") && zh.includes("'newGroup.deselectAll': '取消全选'") &&
    en.includes("'newGroup.selectAll': 'Select all'") && en.includes("'newGroup.deselectAll': 'Deselect all'"),
    'A-1 中英文都有「全选 / 取消全选」文案');
  ok(/filteredAgents\.length > 0 && filteredAgents\.every\(a => selected\.includes\(a\.id\)\)/.test(src),
    'A-2 全选态由「当前筛选项是否全部已选」派生');
  ok(/setSelected\(prev => \[\.\.\.new Set\(\[\.\.\.prev, \.\.\.filteredAgents\.map\(a => a\.id\)\]\)\]\)/.test(src) &&
    /setSelected\(prev => prev\.filter\(id => !ids\.has\(id\)\)\)/.test(src),
    'A-3 全选追加不覆盖、取消全选只移除当前筛选项');
  const header = src.slice(src.indexOf('{/* AGENT：'), src.indexOf('{contactsOpen &&\n                (filteredAgents'));
  const foldBtn = /<button[\s\S]*?aria-expanded=\{contactsOpen\}[\s\S]*?<\/button>/.exec(header)?.[0] || '';
  ok(/<div[\s\S]*data-new-group-select-all/.test(header) && !!foldBtn &&
    !foldBtn.includes('data-new-group-select-all'),
    'A-4 全选按钮在 AGENT 分组头内，且不与折叠按钮嵌套');
  ok(/\{contactsOpen && filteredAgents\.length > 0 && \(/.test(header),
    'A-5 分组收起或筛出空时全选入口一起收起');
}

const NAMES = [
  'Antigravity CLI','Claude Code','CodeBuddy Code','Codex','Cursor','DeepSeek Harness',
  'DevEco Code','Devin CLI','GitHub Copilot CLI','Grok Build','Hermes','Kimi CLI',
  'MiniMax Code','MiMo Code','OpenCode','Pi','Qoder','Qoder CN','Qwen Code','WorkBuddy','ZCode',
];
const AGENTS = NAMES.map((name, i) => ({
  id: `sa-${i + 1}`, name, vendor: 'v', kind: 'cli', icon: 'codebuddy-code',
  color: '#0EC8A9', description: 'x', capabilities: ['chat'],
  status: { availability: i % 4 === 0 ? 'needs-auth' : 'ready', version: '1' },
}));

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
  if (/\/api\/agents(\/probe)?(\?|$)/.test(url)) return json({ agents: AGENTS });
  if (/\/api\/models/.test(url)) return json({ models: [] });
  if (url.includes('/api/user-profile')) return json({ nickname: '', avatar: '' });
  if (/\/api\/projects/.test(url)) return json({ projects: [] });
  if (/\/api\/sessions/.test(url)) return json({ sessions: [] });
  return json({});
});

async function openNewGroup(page) {
  await gotoReady(page, `${base}/`);
  await page.locator('nav button[aria-label="通讯录"]').click();
  await page.waitForTimeout(300);
  await page.locator('[aria-label="添加"]').first().click();
  await page.waitForTimeout(250);
  await page.getByText('发起群聊', { exact: true }).first().click();
  await page.waitForSelector('[data-new-group-dialog]', { timeout: 6000 });
  await page.waitForTimeout(200);
}

try {
  console.log('\n[B] 浏览器实测（位置、往返、搜索、追加、折叠、窄屏）');
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  await openNewGroup(page);

  const allBtn = page.locator('[data-new-group-select-all]');
  ok(await allBtn.count() === 1 && (await allBtn.innerText()).trim() === '全选',
    'B-0 弹窗打开且 AGENT 行右侧有「全选」', (await allBtn.innerText()).trim());

  const placement = await page.evaluate(() => {
    const btn = document.querySelector('[data-new-group-select-all]');
    const fold = [...document.querySelectorAll('[data-new-group-dialog] button')]
      .find(b => b.textContent.trim() === 'AGENT');
    const br = btn.getBoundingClientRect();
    const fr = fold.getBoundingClientRect();
    const count = btn.parentElement.querySelector('span');
    return {
      sameRow: Math.abs((br.top + br.height / 2) - (fr.top + fr.height / 2)) <= 4,
      rightOfFold: br.left >= fr.right - 2,
      leftOfCount: count ? br.right <= count.getBoundingClientRect().left : false,
      fontSize: getComputedStyle(btn).fontSize,
      countText: count?.textContent?.trim(),
    };
  });
  ok(placement.sameRow && placement.rightOfFold && placement.leftOfCount,
    'B-1 全选位于 AGENT 分组行右侧、数量左侧（同一行）', JSON.stringify(placement));
  ok(placement.fontSize === '11px' && placement.countText === String(NAMES.length),
    'B-2 全选走 --text-caption 字号并与数量并列', `${placement.fontSize} / ${placement.countText}`);

  // 全选 → 取消全选 往返
  await allBtn.click();
  await page.waitForTimeout(150);
  const afterAll = await page.evaluate(() => ({
    pressed: [...document.querySelectorAll('[data-new-group-agent]')]
      .filter(e => e.getAttribute('aria-pressed') === 'true').length,
    selectedRows: document.querySelectorAll('[data-new-group-selected]').length,
    label: document.querySelector('[data-new-group-select-all]')?.textContent?.trim(),
    ariaPressed: document.querySelector('[data-new-group-select-all]')?.getAttribute('aria-pressed'),
    submitDisabled: document.querySelector('[data-new-group-submit]')?.hasAttribute('disabled'),
  }));
  ok(afterAll.pressed === NAMES.length && afterAll.selectedRows === NAMES.length &&
    afterAll.label === '取消全选' && afterAll.ariaPressed === 'true' && !afterAll.submitDisabled,
    'B-3 点全选后全部勾选、右栏同步、按钮变「取消全选」、完成可用', JSON.stringify(afterAll));

  await allBtn.click();
  await page.waitForTimeout(150);
  const afterClear = await page.evaluate(() => ({
    pressed: [...document.querySelectorAll('[data-new-group-agent]')]
      .filter(e => e.getAttribute('aria-pressed') === 'true').length,
    selectedRows: document.querySelectorAll('[data-new-group-selected]').length,
    label: document.querySelector('[data-new-group-select-all]')?.textContent?.trim(),
    submitDisabled: document.querySelector('[data-new-group-submit]')?.hasAttribute('disabled'),
  }));
  ok(afterClear.pressed === 0 && afterClear.selectedRows === 0 &&
    afterClear.label === '全选' && afterClear.submitDisabled,
    'B-4 再点一次取消全选，回到未选态', JSON.stringify(afterClear));

  // 搜索后全选只作用当前筛选项，并追加已选
  await page.locator('[data-new-group-agent="sa-1"]').click(); // WorkBuddy
  await page.locator('[data-new-group-search]').fill('Code');
  await page.waitForTimeout(150);
  const codeCount = NAMES.filter(n => n.toLowerCase().includes('code')).length;
  const filteredNames = await page.locator('[data-new-group-agent]').evaluateAll(els =>
    els.map(e => e.getAttribute('data-new-group-agent')));
  ok(filteredNames.length === codeCount && filteredNames.includes('sa-3') && filteredNames.includes('sa-4'),
    `B-5 搜索「Code」只剩 ${codeCount} 个筛选项`, filteredNames.join(','));

  await allBtn.click();
  await page.waitForTimeout(150);
  const searchedAll = await page.evaluate(() => ({
    pressed: [...document.querySelectorAll('[data-new-group-agent]')]
      .filter(e => e.getAttribute('aria-pressed') === 'true').length,
    selectedIds: [...document.querySelectorAll('[data-new-group-selected]')]
      .map(e => e.getAttribute('data-new-group-selected')),
    label: document.querySelector('[data-new-group-select-all]')?.textContent?.trim(),
  }));
  ok(searchedAll.pressed === codeCount && searchedAll.selectedIds.length === codeCount + 1 &&
    searchedAll.selectedIds.includes('sa-1') && searchedAll.label === '取消全选',
    'B-6 搜索态全选只勾当前结果，且保留之前已勾的人', JSON.stringify(searchedAll));

  await allBtn.click();
  await page.waitForTimeout(150);
  const afterSearchClear = await page.evaluate(() =>
    [...document.querySelectorAll('[data-new-group-selected]')]
      .map(e => e.getAttribute('data-new-group-selected')));
  ok(afterSearchClear.length === 1 && afterSearchClear[0] === 'sa-1',
    'B-7 搜索态取消全选只移除这批，搜索前已勾的保留', afterSearchClear.join(','));

  // 搜出空 → 全选入口收起
  await page.locator('[data-new-group-search]').fill('zzz-不存在');
  await page.waitForTimeout(150);
  ok(await allBtn.count() === 0, 'B-8 搜出空时全选入口一起收起');
  await page.locator('[data-new-group-clear-search]').first().click();
  await page.waitForTimeout(150);
  ok(await allBtn.count() === 1 && (await allBtn.innerText()).trim() === '全选',
    'B-9 清除搜索后全选入口恢复');

  // 折叠分组 → 全选入口收起；展开恢复
  const foldBtn = page.getByRole('button', { name: 'AGENT', exact: true });
  await foldBtn.click();
  await page.waitForTimeout(120);
  ok(await allBtn.count() === 0, 'B-10 折叠 AGENT 分组时全选入口一起收起');
  await foldBtn.click();
  await page.waitForTimeout(120);
  ok(await allBtn.count() === 1, 'B-11 展开分组后全选入口恢复');

  // 窄屏（右栏收起）全选仍在
  await page.setViewportSize({ width: 900, height: 720 });
  await page.waitForTimeout(250);
  const narrowInfo = await page.evaluate(() => ({
    selectAll: !!document.querySelector('[data-new-group-select-all]'),
    selectedBar: !!document.querySelector('[data-new-group-selected-bar]'),
  }));
  ok(narrowInfo.selectAll && narrowInfo.selectedBar,
    'B-12 窄屏右栏收起后全选入口仍在左栏', JSON.stringify(narrowInfo));

  ok(errors.length === 0, 'B-13 全程零页面异常', errors.join(' | '));
} finally {
  await browser.close();
  server.close();
}

if (failures.length) {
  console.error(`\n✗ verify-new-group-select-all：${checks - failures.length}/${checks} 通过，${failures.length} 条失败`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exitCode = 1;
} else {
  console.log(`\n✓ verify-new-group-select-all：${checks}/${checks} 通过`);
}
