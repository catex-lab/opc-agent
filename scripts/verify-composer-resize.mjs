/**
 * 输入框上边沿拖拽调高（2026-12-27）回归闸门。
 *
 * 守的契约：
 *   [A] 静态接线：手柄、卡片定位上下文、偏好四处（server/preferences.ts、
 *       src/prefs.ts、src/uiPrefs.ts、ComposerTextarea.tsx）齐备；
 *   [B] 浏览器真实鼠标：手柄可被 elementFromPoint 命中、光标 row-resize、
 *       上拖变高 / 下拖变矮、松手落 localStorage、刷新后保持、
 *       双击恢复自动增高并清偏好、手动高度是下限而非上限（长文本仍自动增长）。
 *
 * 运行：node scripts/verify-composer-resize.mjs（需先 npm run build）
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
};

const failures = [];
let checks = 0;
function ok(cond, label, detail) {
  checks++;
  const d = detail === undefined ? '' : ` — ${String(detail)}`;
  if (!cond) failures.push(label + d);
  console.log(`  ${cond ? '✓' : '✗'} ${label}${d}`);
}

const read = rel => readFile(join(ROOT, rel), 'utf8');

/* ── [A] 静态契约 ────────────────────────────────────────────── */
console.log('\n[A] 静态契约');
{
  const css = await read('src/index.css');
  const ta = await read('src/components/composer/ComposerTextarea.tsx');
  const uiPrefs = await read('src/uiPrefs.ts');
  const prefs = await read('src/prefs.ts');
  const serverPrefs = await read('server/preferences.ts');

  const card = /\[data-composer-card\]\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
  const handle = /\.opc-composer-resizer\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
  ok(/position:\s*relative/.test(card), 'A-1 输入卡提供定位上下文（手柄不占布局高度）');
  ok(/cursor:\s*row-resize/.test(handle) && /touch-action:\s*none/.test(handle),
    'A-2 手柄是纵向拖拽光标且关闭触摸滚动');
  ok(/body\[data-resizing='1'\]\[data-resizing-axis='y'\][\s\S]{0,200}cursor:\s*row-resize/.test(css),
    'A-3 拖动期间纵向光标不被全局 col-resize 盖掉');

  ok(/data-composer-resizer/.test(ta) && /setPointerCapture/.test(ta) && /onDoubleClick=\{resetComposerHeight\}/.test(ta),
    'A-4 手柄接了 Pointer Capture 与双击恢复');
  ok(/readComposerHeight\(\)/.test(ta) && /saveComposerHeight\([^)]*\)/.test(ta) && /clearComposerHeight\(\)/.test(ta),
    'A-5 拖拽高度读/写/清走同一份偏好出口');

  ok(/bootPref\('composerHeight'\)/.test(uiPrefs) &&
    /localStorage\.setItem\(COMPOSER_HEIGHT_KEY/.test(uiPrefs) &&
    /pushPrefs\(\{ composerHeight/.test(uiPrefs),
    'A-6 uiPrefs 读注入 > localStorage 镜像 + 服务端落盘');
  ok(/composerHeight\?: number/.test(prefs), 'A-7 前端 Prefs 接口声明 composerHeight');
  ok(/composerHeight\?: number/.test(serverPrefs) &&
    /composerHeight:\s*\[22,\s*480\]/.test(serverPrefs) &&
    /case 'composerHeight':/.test(serverPrefs),
    'A-8 服务端偏好声明区间与补丁校验齐全');
}

/* ── 夹具 ─────────────────────────────────────────────────────── */
const AGENTS = [
  {
    id: 'hermes', name: 'Hermes', vendor: 'Nous Research', kind: 'acp', icon: 'hermes',
    color: '#5F5E5A', description: '多 provider 网关型 Agent',
    capabilities: ['chat'], status: { availability: 'ready' },
  },
];
const SID = 's-composer-resize';
const SESSION = {
  id: SID, title: 'Hermes', kind: 'direct', agent_id: 'hermes', agent_ids: null,
  model: '', orchestration: null, created_at: new Date().toISOString(),
};
const MESSAGES = [
  { id: 'm1', session_id: SID, role: 'user', content: '输入框高度拖拽', created_at: new Date().toISOString() },
];

const server = createServer(async (req, res) => {
  const p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  let file = join(DIST, p === '/' ? 'index.html' : p), body;
  try {
    body = await readFile(file);
  } catch {
    file = join(DIST, 'index.html');
    body = await readFile(file);
  }
  res.writeHead(200, { 'Content-Type': MIME[extname(file)] || 'application/octet-stream' });
  res.end(body);
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

const browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
await mkdir(OUT, { recursive: true });

const heightOf = page => page.$eval('[data-composer-input]', el => el.getBoundingClientRect().height);
const savedHeight = page => page.evaluate(() => localStorage.getItem('opc.composer-height'));

async function dragHandle(page, dy) {
  const box = await page.locator('[data-composer-resizer]').boundingBox();
  if (!box) throw new Error('手柄没有几何');
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x, y + dy, { steps: 10 });
  await page.mouse.up();
}

try {
  console.log('\n[B] 浏览器实测（真实鼠标坐标 + 刷新持久化）');
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 860 } });
  await ctx.route('**/api/**', async route => {
    const url = route.request().url();
    const json = o => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(o) });
    if (/\/api\/agents\/[^/]+\/models/.test(url)) return json({ models: [] });
    if (url.includes('/api/agents/probe')) return json({ agents: AGENTS });
    if (/\/api\/agents(\?|$)/.test(url)) return json({ agents: AGENTS });
    if (/\/api\/models/.test(url)) return json({ models: [], defaultModel: null });
    if (/\/api\/sessions\/[^/]+$/.test(url)) {
      if (route.request().method() === 'PATCH') return json({ ok: true });
      return json({ session: SESSION, messages: MESSAGES });
    }
    if (/\/api\/sessions/.test(url)) return json({ sessions: [SESSION] });
    return json({});
  });

  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  await gotoReady(page, `${base}/chat/${SID}`);
  await page.waitForSelector('[data-composer-resizer]', { timeout: 8000 });
  await page.waitForSelector('[data-composer-input]', { timeout: 8000 });

  // 命中自证：手柄中心点确实指向手柄，不是被消息区或卡片盖住
  const hit = await page.evaluate(() => {
    const el = document.querySelector('[data-composer-resizer]');
    const b = el.getBoundingClientRect();
    const top = document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2);
    return { self: el === top || el.contains(top), cursor: getComputedStyle(el).cursor };
  });
  ok(hit.self, 'B-1 手柄上边沿真实鼠标坐标可被命中（无遮挡）');
  ok(hit.cursor === 'row-resize', 'B-2 手柄光标为 row-resize', hit.cursor);

  const baseH = await heightOf(page);
  ok(baseH >= 20 && baseH <= 30 && (await savedHeight(page)) === null,
    'B-3 未拖拽时是自动单行高度且无持久化值', `${baseH}px`);

  // 上拖变高（向上 = dy 负）
  await dragHandle(page, -100);
  const upH = await heightOf(page);
  const upSaved = await savedHeight(page);
  ok(upH > baseH + 80 && upH <= baseH + 120, 'B-4 上拖 100px 输入框变高约 100px', `${baseH} → ${upH}`);
  ok(upSaved !== null && Math.abs(Number(upSaved) - upH) <= 1,
    'B-5 松手后高度写入偏好', `${upSaved}`);
  ok(await page.evaluate(() => !('resizing' in document.body.dataset)),
    'B-6 松手后清理 data-resizing，不锁死选区');

  // 刷新后保持
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-composer-input]', { timeout: 8000 });
  const reloadH = await heightOf(page);
  ok(Math.abs(reloadH - upH) <= 1, 'B-7 刷新后仍保持用户拖出的高度', `${reloadH}px`);

  // 下拖变矮
  await dragHandle(page, 40);
  const downH = await heightOf(page);
  ok(downH < reloadH - 25 && downH > reloadH - 55,
    'B-8 下拖 40px 输入框变矮约 40px', `${reloadH} → ${downH}`);
  ok(Math.abs(Number(await savedHeight(page)) - downH) <= 1, 'B-9 变矮后的高度也落盘');

  // 双击恢复自动增高
  const box = await page.locator('[data-composer-resizer]').boundingBox();
  await page.mouse.dblclick(box.x + box.width / 2, box.y + box.height / 2);
  const autoH = await heightOf(page);
  ok(Math.abs(autoH - baseH) <= 1 && (await savedHeight(page)) === null,
    'B-10 双击恢复自动增高并清除持久化值', `${autoH}px`);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-composer-input]', { timeout: 8000 });
  ok(Math.abs((await heightOf(page)) - baseH) <= 1, 'B-11 复位后刷新仍是自动高度');

  // 手动高度是下限：长文本仍可自动增长超过它
  await dragHandle(page, -60);
  const manualH = await heightOf(page);
  await page.fill('[data-composer-input]', Array.from({ length: 18 }, (_, i) => `第 ${i + 1} 行测试文本`).join('\n'));
  const grownH = await heightOf(page);
  ok(grownH > manualH + 20, 'B-12 手动高度只是下限，长文本仍自动增高', `${manualH} → ${grownH}`);

  ok(errors.length === 0, 'B-13 全程零页面异常', errors.join(' | '));
} finally {
  await browser.close();
  server.close();
}

if (failures.length) {
  console.error(`\n✗ verify-composer-resize：${checks - failures.length}/${checks} 通过，${failures.length} 条失败`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exitCode = 1;
} else {
  console.log(`\n✓ verify-composer-resize：${checks}/${checks} 通过`);
}
