/**
 * C6 设置页开关 UI 闸门（需先 npm run build）。
 *
 * 守的是「外部委派出口」开关真能被用户点到、状态真落到偏好链路：
 * 真实鼠标坐标 + elementFromPoint 自证；不允许事件派发 / force:true。
 * 运行：node scripts/verify-localhost-mcp-ui.mjs
 */
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { chromium } from 'playwright-core';
import { resolveChromePath } from './lib/chrome.mjs';

const ROOT = process.cwd();
const DIST = join(ROOT, 'dist');
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json',
};
let total = 0;
const failures = [];
function ok(cond, label, detail = '') {
  total++;
  if (cond) console.log(`  ✓ ${label}${detail ? ` — ${detail}` : ''}`);
  else { failures.push(label); console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`); }
}

const server = createServer(async (req, res) => {
  let p = decodeURIComponent(req.url.split('?')[0]);
  if (p === '/') p = '/index.html';
  let file = join(DIST, p);
  let body;
  try { body = await readFile(file); } catch { file = join(DIST, 'index.html'); body = await readFile(file); }
  res.writeHead(200, { 'Content-Type': MIME[extname(file)] || 'application/octet-stream' });
  res.end(body);
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({ executablePath: resolveChromePath(), headless: true });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const prefPatches = [];
const errors = [];
await ctx.route('**/api/**', route => {
  const url = route.request().url();
  const json = o => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(o) });
  if (route.request().method() === 'PATCH' && url.includes('/api/preferences')) {
    prefPatches.push(JSON.parse(route.request().postData() || '{}'));
  }
  if (url.includes('/api/runs/active')) return json({ runs: [] });
  if (/\/api\/agents(\/|$)/.test(url)) {
    return json({ agents: [{ id: 'workbuddy', name: 'WorkBuddy', status: { availability: 'ready' }, capabilities: ['chat'], kind: 'sdk' }] });
  }
  if (/\/api\/models/.test(url)) return json({ models: [] });
  if (/\/api\/sessions/.test(url)) return json({ sessions: [] });
  if (/\/api\/permission-rules/.test(url)) return json({ rules: [] });
  if (/\/api\/agent-credentials/.test(url)) return json({ credentials: [] });
  if (/\/api\/memory/.test(url)) return json({ core: '', user: '', skills: [], budget: { used: 0, limit: 1 } });
  return json({});
});
const page = await ctx.newPage();
page.on('pageerror', e => errors.push(String(e.message)));

console.log('\n[1] 开关真渲染且默认关闭');
await page.goto(base + '/settings', { waitUntil: 'networkidle' });
await page.waitForSelector('[data-settings-modal]', { timeout: 10000 });
await page.locator('[data-settings-section="appearance"]').first().click();
await page.waitForSelector('[data-mcp-exit-setting]', { timeout: 10000 });
const sw = page.locator('[data-mcp-exit-switch] [role="switch"]').first();
const isChecked = () => sw.evaluate(el => el.classList.contains('t-is-checked'));
ok((await sw.count()) === 1, '1-1 真实 Switch 控件存在');
ok((await isChecked()) === false, '1-2 默认关闭（TDesign 用 t-is-checked 表达开关态）');
ok(/外部委派/.test(await page.locator('[data-mcp-exit-setting]').innerText()), '1-3 文案说明这是外部委派出口');

console.log('\n[2] 真实鼠标点击 → 偏好链路收到变更');
await sw.scrollIntoViewIfNeeded();
await page.waitForTimeout(200);
const box = await sw.boundingBox();
if (box) {
  const x = box.x + box.width / 2, y = box.y + box.height / 2;
  const hit = await page.evaluate(([px, py]) => {
    const el = document.elementFromPoint(px, py);
    return Boolean(el && el.closest('[data-mcp-exit-switch]'));
  }, [x, y]);
  ok(hit, '2-1 开关中心点可被真实鼠标命中（elementFromPoint 自证）');
  await page.mouse.click(x, y);
  await page.waitForTimeout(400);
  ok((await isChecked()) === true, '2-2 点击后真的打开');
  const mirrored = await page.evaluate(() => window.localStorage.getItem('opc.mcpExitEnabled'));
  ok(mirrored === '1', '2-3 localStorage 镜像写入 1', String(mirrored));
  ok(prefPatches.some(p => p.mcpExitEnabled === true), '2-4 偏好 PATCH 真发出', JSON.stringify(prefPatches.slice(-1)));
  await page.mouse.click(x, y);
  await page.waitForTimeout(400);
  ok((await isChecked()) === false, '2-5 再点一次回到关闭');
  ok(prefPatches.some(p => p.mcpExitEnabled === false), '2-6 关闭也真落偏好');
} else ok(false, '2-1 开关有真实几何（boundingBox）');
ok(errors.length === 0, '2-7 无页面运行时错误', errors.join(' | '));

await browser.close();
server.close();
if (failures.length) {
  console.error(`\n[localhost-mcp-ui] ✗ ${failures.length}/${total} 失败`);
  for (const f of failures) console.error('  - ' + f);
  process.exit(1);
}
console.log(`\n[localhost-mcp-ui] ✓ ${total}/${total} 全绿`);
