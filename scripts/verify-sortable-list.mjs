/**
 * 通用可拖拽排序列表 SortableList 的组件级闸门。
 *
 * ## 覆盖点
 *   [1] 组件真的挂上了：[data-sortable] 存在，三项按 items 顺序渲染。
 *   [2] 手柄真实可点：取中心点先 elementFromPoint 自证命中，再用 page.mouse 走真实坐标。
 *   [3] 长按 300ms 才进入拖拽态（短按不触发）。
 *   [4] 实时让位：pointermove 命中目标项时 DOM 顺序当场变化，不等松手；
 *       onChange(nextIds) 同步收到新顺序。这是与旧 useHoldReorder 的分水岭。
 *   [5] 落点高亮：当前目标项带 data-sortable-over。
 *   [6] 拖拽项上浮：computed transform 非 none，且 transition-duration ≤ 300ms。
 *   [7] 松手只提交一次：onCommit 调用一次且参数 = 最终 DOM 顺序；active 清除。
 *   [8] Esc 放弃：回滚到拖拽前顺序，不提交。
 *   [9] 水平布局：orientation=horizontal 时 flex-direction=row，横拖同样实时让位。
 *   [10] 空列表占位符：items=[] 时 [data-sortable-empty] 存在且文案来自 props。
 *   [11] 触屏：CDP Input.dispatchTouchEvent 走真实 touchStart/Move/End，同样实时让位并提交。
 *   [12] 无障碍：role=list / listitem，手柄带 aria-label。
 *
 * ## 反向探针
 *   --probe=legacy：拿脚本内嵌的「旧实现」（松手才重排、无上浮、500ms、无空占位）
 *     替换真实组件再跑。断言 [4][6][10] 必须变红，证明这些断言真会失败。
 *     注：组件文件尚未实现时，正常态也用旧实现跑 —— 这就是测试先行的红。
 *
 * ## 运行方式
 *   node scripts/verify-sortable-list.mjs
 *   node scripts/verify-sortable-list.mjs --probe=legacy
 *   组件级渲染：esbuild 把真实组件打成 IIFE，挂 window.__mount，CSS 变量给兜底值；
 *   真实样式从 src/sortable-list.css 读文本注入测试页（不依赖 index.css / dist）。
 */
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { resolveChromePath } from './lib/chrome.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const COMPONENT = join(ROOT, 'src', 'components', 'SortableList.tsx').replace(/\\/g, '/');
const CSS_FILE = join(ROOT, 'src', 'sortable-list.css');
const CHROME = resolveChromePath();

const argv = process.argv.slice(2);
// 同时支持 --probe=legacy 与 --probe legacy 两种写法。
const eqProbe = argv.find(a => a.startsWith('--probe='));
const probeIdx = argv.indexOf('--probe');
const PROBE = eqProbe ? eqProbe.slice('--probe='.length)
  : probeIdx >= 0 ? (argv[probeIdx + 1] || '') : null;
const HAS_REAL = existsSync(COMPONENT) && existsSync(CSS_FILE);
const USE_LEGACY = PROBE === 'legacy' || !HAS_REAL;

const results = { total: 0, pass: 0, fail: [] };
function ok(cond, label, detail) {
  results.total++;
  if (cond) {
    results.pass++;
    console.log(`  ✓ ${label}${detail ? ` — ${detail}` : ''}`);
  } else {
    results.fail.push(label);
    console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`);
  }
}

/**
 * 旧实现：DOM 骨架与锚点一致，但拖拽中只高亮不换位（松手才 onChange）、
 * 没有上浮 transform、过渡 500ms、不渲染空占位。
 * 内嵌为字符串是为了让探针能「真退版本」而不改产品源码。
 */
const LEGACY_SRC = `
import React, { useCallback, useEffect, useRef, useState } from 'react';
export function SortableList(props) {
  const { items, onChange, onCommit, renderItem, emptyPlaceholder, orientation } = props;
  const [dragging, setDragging] = useState(null);
  const [over, setOver] = useState(null);
  const itemsRef = useRef(items); itemsRef.current = items;
  const cb = useRef(onChange); cb.current = onChange;
  const commit = useRef(onCommit); commit.current = onCommit;
  const timer = useRef(null);
  const sess = useRef(null);
  const overRef = useRef(null);
  const clear = useCallback(() => {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null; sess.current = null; overRef.current = null;
    setDragging(null); setOver(null);
  }, []);
  useEffect(() => {
    if (!dragging) return;
    const move = e => {
      const s = sess.current; if (!s || e.pointerId !== s.pointerId) return;
      const el = document.elementFromPoint(e.clientX, e.clientY);
      const item = el && el.closest('[data-sortable-item]');
      const id = item && item.getAttribute('data-sortable-item');
      if (!id) return;
      const i = itemsRef.current.indexOf(id);
      if (i < 0) return;
      overRef.current = i; setOver(i);
    };
    const up = e => {
      const s = sess.current; if (!s || e.pointerId !== s.pointerId) return;
      const to = overRef.current;
      clear();
      if (to !== null && to !== s.from) {
        const next = [...itemsRef.current];
        const [m] = next.splice(s.from, 1); next.splice(to, 0, m);
        cb.current(next); commit.current(next);
      }
    };
    const cancel = () => clear();
    const key = e => { if (e.key === 'Escape') clear(); };
    document.addEventListener('pointermove', move);
    document.addEventListener('pointerup', up);
    document.addEventListener('pointercancel', cancel);
    document.addEventListener('keydown', key);
    return () => {
      document.removeEventListener('pointermove', move);
      document.removeEventListener('pointerup', up);
      document.removeEventListener('pointercancel', cancel);
      document.removeEventListener('keydown', key);
    };
  }, [dragging, clear]);
  const down = (id, e) => {
    if (e.button !== 0) return;
    const from = itemsRef.current.indexOf(id); if (from < 0) return;
    e.preventDefault();
    sess.current = { id, from, pointerId: e.pointerId };
    timer.current = setTimeout(() => { timer.current = null; setDragging(id); }, 300);
  };
  return React.createElement('div', {
    'data-sortable': '1', role: 'list',
    className: 'opc-sortable',
    style: { display: 'flex', flexDirection: orientation === 'horizontal' ? 'row' : 'column', gap: 8 },
  }, items.length === 0
    ? [React.createElement('div', { key: 'empty' }, emptyPlaceholder)]
    : items.map((id, i) => React.createElement('div', {
        key: id, 'data-sortable-item': id, role: 'listitem',
        className: 'opc-sortable__item',
        'data-sortable-active': dragging === id ? '1' : undefined,
        'data-sortable-over': over === i ? '1' : undefined,
        style: { transition: 'all 500ms ease' },
      },
        React.createElement('span', {
          'data-sortable-handle': '1', 'aria-label': '拖拽排序',
          onPointerDown: e => down(id, e),
        }, '⠿'),
        React.createElement('span', null, renderItem(id, i))
      )));
}
`;

const LEGACY_CSS = `
.opc-sortable__item[data-sortable-active="1"] { box-shadow: 0 0 0 2px var(--td-brand-color); }
`;

const CSS_VARS = `
:root{
  --td-brand-color:#0052d9;
  --td-text-color-primary:#1f1f1f;
  --td-text-color-secondary:#666;
  --td-text-color-placeholder:#999;
  --tc-surface-raised:#fff;
  --tc-layer-3:#fff;
  --tc-edge:rgba(0,0,0,.06);
  --tc-edge-strong:rgba(0,0,0,.12);
  --td-bg-color-component:#f5f5f5;
  --tc-fill-hover:#f0f0f0;
  --tc-fill-selected:#e7f0ff;
  --shadow-float:0 12px 32px rgba(0,0,0,.1);
  --text-caption:12px;
  --text-body-lg:14px;
  --leading-loose:1.75;
  --space-1:4px;--space-2:8px;--space-3:12px;--space-4:16px;
  --radius-md:8px;--radius-lg:12px;
}
body{margin:0;font-family:system-ui,sans-serif;color:var(--td-text-color-primary);}
.opc-sortable{display:flex;flex-direction:column;gap:8px;padding:12px;}
.opc-sortable__item{
  display:flex;align-items:center;gap:8px;padding:10px 12px;
  background:var(--tc-surface-raised);border:1px solid var(--tc-edge);
  border-radius:var(--radius-md);font-size:var(--text-body-lg);
}
.opc-sortable__item[data-sortable-over="1"]{box-shadow:inset 0 2px 0 var(--td-brand-color);}
.opc-sortable__handle{cursor:grab;touch-action:none;user-select:none;opacity:.6;}
.opc-sortable__empty{padding:24px;text-align:center;color:var(--td-text-color-placeholder);}
`;

function testHtml(cssText) {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><style>${CSS_VARS}\n${cssText}</style></head><body>
<div id="root"></div>
<script>
window.__changes = [];
window.__commits = [];
window.__mountFixture = function (kind, ids, placeholder) {
  window.__changes = [];
  window.__commits = [];
  window.__mount({
    items: ids,
    orientation: kind,
    emptyPlaceholder: placeholder
  });
};
</script>
</body></html>`;
}

const FIXTURE_DIR = await mkdtemp(join(tmpdir(), 'opc-sortable-'));
let browser = null;
let context = null;
let touchContext = null;
let launchedVia = '';

try {
  const cssText = USE_LEGACY ? LEGACY_CSS : await readFile(CSS_FILE, 'utf8');
  let implPath = COMPONENT;
  if (USE_LEGACY) {
    implPath = join(FIXTURE_DIR, 'legacy-sortable.tsx').replace(/\\/g, '/');
    await writeFile(implPath, LEGACY_SRC, 'utf8');
  }
  const ENTRY_SRC = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { SortableList } from '${implPath}';
let root = null;
/**
 * 受控回写：真实父组件拿到 onChange(nextIds) 会把新顺序写回 items。
 * 夹具若不回写，DOM 永远不动，「实时让位」会被假红。
 */
function Harness(props) {
  const [items, setItems] = React.useState(props.items);
  React.useEffect(() => { setItems(props.items); }, [props.items]);
  return React.createElement(SortableList, {
    items: items,
    orientation: props.orientation,
    emptyPlaceholder: props.emptyPlaceholder,
    onChange: function (next) { window.__changes.push(next); setItems(next); },
    onCommit: function (next) { window.__commits.push(next); },
    renderItem: function (id) { return id; }
  });
}
window.__mount = function (props) {
  if (!root) root = createRoot(document.getElementById('root'));
  root.render(React.createElement(Harness, props));
};
`;
  const built = await build({
    stdin: { contents: ENTRY_SRC, resolveDir: ROOT, sourcefile: 'verify-sortable-entry.tsx', loader: 'tsx' },
    bundle: true, format: 'iife', platform: 'browser', jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"' },
    nodePaths: [join(ROOT, 'node_modules')],
    loader: { '.svg': 'dataurl', '.png': 'dataurl', '.webp': 'dataurl', '.css': 'empty' },
    write: false, logLevel: 'silent',
  });
  const bundlePath = join(FIXTURE_DIR, 'bundle.js');
  await writeFile(bundlePath, built.outputFiles[0].text, 'utf8');

  if (existsSync(CHROME)) {
    browser = await chromium.launch({ executablePath: CHROME, headless: true });
    launchedVia = `executablePath(${CHROME})`;
  } else {
    browser = await chromium.launch({ channel: 'chrome', headless: true });
    launchedVia = "channel:'chrome'";
  }
  console.log(`chromium 定位：${launchedVia}`);
  console.log(`被测实现：${USE_LEGACY ? '旧实现（松手才重排 / 无上浮 / 500ms / 无空占位）' : '真实 SortableList'}\n`);

  context = await browser.newContext({ viewport: { width: 1200, height: 900 } });
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', e => pageErrors.push(String(e)));
  await page.setContent(testHtml(cssText), { waitUntil: 'load' });
  await page.addScriptTag({ path: bundlePath });

  const ITEMS = ['alpha', 'bravo', 'charlie'];
  const domOrder = () => page.locator('[data-sortable-item]').evaluateAll(
    els => els.map(el => el.getAttribute('data-sortable-item'))
  );
  const centerOf = async selector => {
    const box = await page.locator(selector).first().boundingBox();
    if (!box) return null;
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  };

  async function mount(kind, ids = ITEMS, placeholder = '暂无内容') {
    await page.evaluate(({ kind, ids, placeholder }) =>
      window.__mountFixture(kind, ids, placeholder), { kind, ids, placeholder });
    await page.waitForSelector('[data-sortable]', { timeout: 10000 });
    await page.waitForTimeout(80);
    await page.evaluate(() => { window.__changes = []; window.__commits = []; });
  }

  await mount('vertical');

  console.log('\n[1] 渲染与形态');
  ok(await page.locator('[data-sortable]').count() === 1, '组件挂载：根容器 [data-sortable] 存在');
  ok(JSON.stringify(await domOrder()) === JSON.stringify(ITEMS),
    '三项按 items 顺序渲染', (await domOrder()).join(','));
  ok(await page.locator('[data-sortable]').getAttribute('role') === 'list', '根容器 role=list');
  ok(await page.locator('[data-sortable-item]').first().getAttribute('role') === 'listitem', '每项 role=listitem');
  ok(!!(await page.locator('[data-sortable-handle]').first().getAttribute('aria-label')), '手柄带 aria-label');

  console.log('\n[2] 手柄真实可命中和长按门槛');
  const handleCenter = await centerOf('[data-sortable-item] [data-sortable-handle]');
  const hit = handleCenter ? await page.evaluate(({ x, y }) => {
    const el = document.elementFromPoint(x, y);
    return !!el && !!el.closest('[data-sortable-handle]');
  }, handleCenter) : false;
  ok(hit, '手柄中心点被 elementFromPoint 命中（没被别的层盖住）', JSON.stringify(handleCenter));

  if (hit) {
    // 短按 120ms 不该进入拖拽态，也不该产生任何变更。
    await page.mouse.move(handleCenter.x, handleCenter.y);
    await page.mouse.down();
    await page.waitForTimeout(120);
    ok(await page.locator('[data-sortable-active]').count() === 0, '短按 120ms 不进入拖拽态');
    await page.mouse.up();
    await page.waitForTimeout(50);

    const target = await centerOf(`[data-sortable-item="${ITEMS[2]}"]`);
    await page.mouse.move(handleCenter.x, handleCenter.y);
    await page.mouse.down();
    await page.waitForTimeout(360);
    ok(await page.locator('[data-sortable-active]').count() === 1, '长按 300ms 后进入拖拽态');

    console.log('\n[3] 实时让位（拖拽中 DOM 就换，不等松手）');
    const before = await domOrder();
    await page.mouse.move(target.x, target.y, { steps: 6 });
    await page.waitForTimeout(80);
    const during = await domOrder();
    ok(during[0] !== before[0], '拖拽中 DOM 顺序当场变化（实时让位）',
      `${before.join(',')} → ${during.join(',')}`);
    const changes = await page.evaluate(() => window.__changes);
    ok(changes.length > 0 && JSON.stringify(changes[changes.length - 1]) === JSON.stringify(during),
      'onChange(nextIds) 同步收到新顺序', JSON.stringify(changes.slice(-1)[0] || []));
    ok(await page.locator(`[data-sortable-item="${ITEMS[2]}"]`).getAttribute('data-sortable-over') !== null,
      '当前落点目标项带 data-sortable-over');

    console.log('\n[4] 上浮与动画时长');
    const visual = await page.locator('[data-sortable-active]').evaluate(el => {
      const cs = getComputedStyle(el);
      return { transform: cs.transform, duration: cs.transitionDuration };
    });
    ok(visual.transform && visual.transform !== 'none', '拖拽项有上浮 transform', visual.transform);
    const seconds = parseFloat(visual.duration);
    ok(Number.isFinite(seconds) && seconds <= 0.3, '过渡动画 ≤300ms', visual.duration);

    console.log('\n[5] 松手提交与放弃');
    await page.mouse.up();
    await page.waitForTimeout(80);
    const commits = await page.evaluate(() => window.__commits);
    ok(commits.length === 1, '松手只提交一次', `${commits.length} 次`);
    ok(JSON.stringify(commits[0] || []) === JSON.stringify(await domOrder()),
      '提交参数 = 最终 DOM 顺序', JSON.stringify(commits[0] || []));
    ok(await page.locator('[data-sortable-active]').count() === 0, '松手后 active 清除');

    await mount('vertical');
    const h2 = await centerOf('[data-sortable-item] [data-sortable-handle]');
    const t2 = await centerOf(`[data-sortable-item="${ITEMS[2]}"]`);
    await page.mouse.move(h2.x, h2.y);
    await page.mouse.down();
    await page.waitForTimeout(360);
    await page.mouse.move(t2.x, t2.y, { steps: 5 });
    await page.waitForTimeout(60);
    await page.keyboard.press('Escape');
    await page.waitForTimeout(80);
    await page.mouse.up();
    ok(JSON.stringify(await domOrder()) === JSON.stringify(ITEMS), 'Esc 放弃后回滚到拖拽前顺序');
    ok((await page.evaluate(() => window.__commits)).length === 0, 'Esc 放弃不触发提交');
  } else {
    for (const label of [
      '长按 300ms 后进入拖拽态', '拖拽中 DOM 顺序当场变化（实时让位）',
      'onChange(nextIds) 同步收到新顺序', '当前落点目标项带 data-sortable-over',
      '拖拽项有上浮 transform', '过渡动画 ≤300ms', '松手只提交一次',
      '提交参数 = 最终 DOM 顺序', '松手后 active 清除',
      'Esc 放弃后回滚到拖拽前顺序', 'Esc 放弃不触发提交',
    ]) ok(false, label, '手柄无法命中，跳过');
  }

  console.log('\n[6] 水平布局');
  await mount('horizontal');
  ok(await page.locator('[data-sortable]').evaluate(el => getComputedStyle(el).flexDirection) === 'row',
    'orientation=horizontal 时 flex-direction=row');
  const hh = await centerOf('[data-sortable-item] [data-sortable-handle]');
  const ht = await centerOf(`[data-sortable-item="${ITEMS[2]}"]`);
  if (hh && ht) {
    await page.mouse.move(hh.x, hh.y);
    await page.mouse.down();
    await page.waitForTimeout(360);
    const beforeH = await domOrder();
    await page.mouse.move(ht.x, ht.y, { steps: 6 });
    await page.waitForTimeout(80);
    const duringH = await domOrder();
    await page.mouse.up();
    ok(duringH[0] !== beforeH[0], '水平拖拽在松手前就实时让位', `${beforeH.join(',')} → ${duringH.join(',')}`);
  } else ok(false, '水平拖拽同样实时让位', '手柄无法命中');

  console.log('\n[7] 空列表占位符');
  await mount('vertical', [], '这里还没有条目');
  const hasEmpty = await page.locator('[data-sortable-empty]').count() === 1;
  ok(hasEmpty, '空 items 渲染 [data-sortable-empty]');
  ok(hasEmpty && (await page.locator('[data-sortable-empty]').first().innerText()).includes('这里还没有条目'),
    '占位文案来自 emptyPlaceholder props', hasEmpty ? undefined : '元素不存在，跳过读文本');

  console.log('\n[8] 触屏（CDP 真实 touch 事件）');
  touchContext = await browser.newContext({ viewport: { width: 1200, height: 900 }, hasTouch: true, isMobile: false });
  const touchPage = await touchContext.newPage();
  await touchPage.setContent(testHtml(cssText), { waitUntil: 'load' });
  await touchPage.addScriptTag({ path: bundlePath });
  await touchPage.evaluate(() => window.__mountFixture('vertical', ['alpha', 'bravo', 'charlie'], '暂无'));
  await touchPage.waitForSelector('[data-sortable]', { timeout: 10000 });
  await touchPage.waitForTimeout(80);
  await touchPage.evaluate(() => { window.__changes = []; window.__commits = []; });
  const touchOrder = () => touchPage.locator('[data-sortable-item]').evaluateAll(
    els => els.map(el => el.getAttribute('data-sortable-item'))
  );
  const boxH = await touchPage.locator('[data-sortable-item] [data-sortable-handle]').first().boundingBox();
  const boxT = await touchPage.locator('[data-sortable-item="charlie"]').boundingBox();
  if (boxH && boxT) {
    const cdp = await touchContext.newCDPSession(touchPage);
    const hp = { x: boxH.x + boxH.width / 2, y: boxH.y + boxH.height / 2 };
    const tp = { x: boxT.x + boxT.width / 2, y: boxT.y + boxT.height / 2 };
    const beforeT = await touchOrder();
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [hp] });
    await touchPage.waitForTimeout(360);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [tp] });
    await touchPage.waitForTimeout(100);
    const duringT = await touchOrder();
    ok(duringT[0] !== beforeT[0], '触屏拖动中同样实时让位', `${beforeT.join(',')} → ${duringT.join(',')}`);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await touchPage.waitForTimeout(80);
    ok((await touchPage.evaluate(() => window.__commits)).length === 1, '触屏松手提交一次');
  } else ok(false, '触屏拖动中同样实时让位', '手柄/目标不可见');

  ok(pageErrors.length === 0, '浏览器无未捕获异常', pageErrors.join(' | ').slice(0, 200));
} catch (err) {
  ok(false, `闸门运行异常：${err && err.message ? err.message : String(err)}`);
} finally {
  if (touchContext) await touchContext.close().catch(() => {});
  if (context) await context.close().catch(() => {});
  if (browser) await browser.close().catch(() => {});
  await rm(FIXTURE_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
}

const label = USE_LEGACY && PROBE === 'legacy' ? '反向探针（旧实现）' : '通用可拖拽列表 SortableList';
console.log(`\n${results.fail.length ? '✗' : '✓'} ${label}：${results.pass}/${results.total} 通过`);
if (results.fail.length) {
  console.log('失败项：');
  for (const f of results.fail) console.log(`  · ${f}`);
}
process.exit(results.fail.length ? 1 : 0);
