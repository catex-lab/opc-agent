/**
 * Tooltip 系统绘制根治闸门（静态 + 浏览器）。
 *
 * 背景：原生 `title` 由 Chromium/Electron/Windows 系统绘制（直角亮边），
 * 且浏览器进程一旦显示就无法撤回，曾与统一 `.tc-global-tooltip` 同时出现。
 * 根治口径：DOM 元素一律写 `data-tip`，不写原生 `title`；`aria-label` 独立承担
 * 无障碍名称；`GlobalTooltip` 是唯一浮层来源，并在 scroll 后按指针位置重算命中。
 *
 * 断言：
 *   [1] 全站 src/**\/*.tsx 的 DOM 标签（含 AgentAvatar / TcButton 透传）0 处 `title=`；
 *       自定义组件的 `title` prop（弹窗标题等）不受限；
 *   [2] GlobalTooltip 不再做 `removeAttribute('title')` / `data-opc-tip-title` 竞态接管；
 *   [3] 浏览器悬停 [data-tip] → 渲染统一浮层（12px 圆角 / pointer-events:none / 12px 字号），
 *       元素上无原生 title；
 *   [4] 滚动后静态指针下的新目标也能正确出提示（scroll 重算命中）；
 *   [5] 无控制台错误。
 *
 * 运行：npm run build && node scripts/verify-tooltip-root-cause.mjs
 */
import { createServer } from 'node:http';
import { readFile, mkdir, readdir } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { chromium } from 'playwright-core';
import { gotoReady } from './lib/goto-ready.mjs';
import { resolveChromePath } from './lib/chrome.mjs';

const ROOT = process.cwd();
const DIST = join(ROOT, 'dist');
const OUT = join(ROOT, '.render-check', 'tooltip-root-cause');
const CHROME = resolveChromePath();
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json',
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
const eq = (actual, expected, label) =>
  ok(JSON.stringify(actual) === JSON.stringify(expected), label, `实际 ${JSON.stringify(actual)} / 期望 ${JSON.stringify(expected)}`);

/** 逐 opening tag 扫描，跳过 JSX 注释与 {...} 内的 >，只认 DOM 标签与透传组件 */
function domTitleAttrs(src) {
  const hits = [];
  const dom = /^[a-z][a-zA-Z0-9-]*$/;
  const forwarders = new Set(['AgentAvatar', 'TcButton']);
  let i = 0;
  while (i < src.length) {
    const lt = src.indexOf('<', i);
    if (lt < 0) break;
    if (src.startsWith('{/*', lt)) {
      const end = src.indexOf('*/}', lt);
      i = end < 0 ? src.length : end + 3;
      continue;
    }
    const m = /^<([A-Za-z][\w.]*)/.exec(src.slice(lt));
    if (!m) { i = lt + 1; continue; }
    const tag = m[1];
    let j = lt + m[0].length;
    let depth = 0;
    let quote = null;
    let end = -1;
    while (j < src.length) {
      const c = src[j];
      if (quote) {
        if (c === '\\') { j += 2; continue; }
        if (c === quote) quote = null;
      } else if (c === '"' || c === "'" || c === '`') {
        quote = c;
      } else if (c === '{') depth++;
      else if (c === '}') depth--;
      else if (c === '>' && depth === 0) { end = j; break; }
      j++;
    }
    if (end < 0) { i = lt + 1; continue; }
    const attrs = src.slice(lt, end + 1);
    if ((dom.test(tag) || forwarders.has(tag)) && /(?<![\w-])title\s*=/.test(attrs)) {
      const line = src.slice(0, lt).split('\n').length;
      hits.push({ tag, line });
    }
    i = end + 1;
  }
  return hits;
}

async function collectTsx(dir) {
  const out = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...await collectTsx(p));
    else if (e.name.endsWith('.tsx')) out.push(p);
  }
  return out;
}

console.log('\n[1] 静态：DOM 零原生 title');
{
  const files = await collectTsx(join(ROOT, 'src'));
  let violations = 0;
  for (const f of files) {
    const src = await readFile(f, 'utf8');
    const hits = domTitleAttrs(src);
    for (const h of hits) {
      violations++;
      console.log(`      · ${f.replace(ROOT + '\\', '')}:${h.line} <${h.tag} title=...>`);
    }
  }
  eq(violations, 0, `${files.length} 个 tsx 中 DOM 标签 0 处原生 title=`);
  const gt = await readFile(join(ROOT, 'src/components/GlobalTooltip.tsx'), 'utf8');
  ok(/data-tip/.test(gt), 'GlobalTooltip 读 data-tip');
  ok(!/removeAttribute\(['"]title['"]\)/.test(gt) && !/data-opc-tip-title/.test(gt),
    'GlobalTooltip 不再用摘 title 的竞态接管');
  const tokens = await readFile(join(ROOT, 'src/styles/tokens.css'), 'utf8');
  ok(/--tc-tooltip-surface/.test(tokens) && /data-tip/.test(tokens),
    '令牌文件保留统一 tooltip 表面并标注 data-tip 口径');
}

console.log('\n[2] 浏览器：统一浮层 + 无原生 title + 滚动重算');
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
await mkdir(OUT, { recursive: true });

const browser = await chromium.launch({ executablePath: CHROME, headless: true });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
const consoleErrors = [];
await ctx.route('**/api/**', route => route.fulfill({ status: 200, contentType: 'application/json', body: '{}' }));
const page = await ctx.newPage();
page.on('console', m => { if (m.type() === 'error') consoleErrors.push(m.text()); });
page.on('pageerror', e => consoleErrors.push(String(e)));

try {
  await gotoReady(page, base + '/');
  await page.evaluate(() => {
    // 不能清空 body：GlobalTooltip 挂在 React 根下，清掉会把被测组件一起卸载
    const box = document.createElement('div');
    box.id = 'scroll-box';
    Object.assign(box.style, { position: 'fixed', left: '200px', top: '150px', width: '400px', height: '200px', overflowY: 'auto', zIndex: '2147483000' });
    for (let i = 0; i < 2; i++) {
      const slot = document.createElement('div');
      Object.assign(slot.style, { height: '200px', display: 'flex', alignItems: 'flex-start' });
      const btn = document.createElement('button');
      btn.id = `tip-${i}`;
      btn.textContent = `探针 ${i}`;
      btn.setAttribute('data-tip', i === 0 ? '第一条提示' : '第二条提示');
      btn.setAttribute('aria-label', i === 0 ? '第一条提示' : '第二条提示');
      Object.assign(btn.style, { height: '40px', width: '120px' });
      slot.appendChild(btn);
      box.appendChild(slot);
    }
    document.body.appendChild(box);
  });

  await page.locator('#tip-0').hover();
  await page.waitForTimeout(450);
  const tip = page.locator('[data-global-tooltip]');
  eq(await tip.count(), 1, '[data-tip] 悬停后渲染唯一统一浮层');
  eq(await tip.innerText(), '第一条提示', '浮层文案来自 data-tip');
  const style = await tip.evaluate(el => {
    const cs = getComputedStyle(el);
    return { radius: cs.borderRadius, pointer: cs.pointerEvents, font: cs.fontSize };
  });
  eq(style, { radius: '12px', pointer: 'none', font: '12px' }, '浮层走 --tc-tooltip-* 令牌');
  eq(await page.locator('#tip-0').getAttribute('title'), null, '探针元素无原生 title（系统绘制不可能触发）');
  eq(await page.locator('#tip-0').getAttribute('aria-label'), '第一条提示', '无障碍名称独立保留');

  // 滚动让第二颗按钮移到静态指针下，验证 scroll 重算命中
  const p0 = await page.locator('#tip-0').boundingBox();
  await page.mouse.move(p0.x + 30, p0.y + 20);
  await page.waitForTimeout(400);
  await page.evaluate(() => { document.getElementById('scroll-box').scrollTop = 200; });
  await page.waitForTimeout(450);
  eq(await tip.innerText(), '第二条提示', '滚动后静态指针下的新目标也出统一浮层');
  eq(await page.locator('[data-global-tooltip]').count(), 1, '全程只有一个浮层（无系统原生浮层叠加）');

  await page.screenshot({ path: join(OUT, 'tooltip.png'), fullPage: false });
  eq(consoleErrors, [], '无控制台错误');
} finally {
  await browser.close();
  server.close();
}

console.log(`\n${failures.length ? '❌' : '✅'} Tooltip 根治闸门：${checks.total - failures.length}/${checks.total} 通过\n`);
if (failures.length) {
  for (const f of failures) console.error(`  · ${f}`);
  console.error('');
  process.exit(1);
}
process.exit(0);
