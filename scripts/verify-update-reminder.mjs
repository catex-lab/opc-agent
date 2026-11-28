/**
 * 全局更新提醒 UI 闸门（2026-11-28）。
 *
 * 为什么要有这一层：`useUpdateState` / `isUpdateReminderPhase` 的纯函数契约
 * 证明不了「用户打开应用真的会被提醒」，更证明不了四个产品口径：
 *   1. 有回合/后台任务在跑时**不硬弹**，空闲后补弹；
 *   2. 关掉弹窗后左下角图标仍在，点图标能重新打开；
 *   3. 「本次不弹」只取消自动弹窗，不摘图标，换成新版本也不弹；
 *   4. 回到 `latest` 后图标与弹窗一起消失。
 *
 * 这里用 dist + route 夹具真开页面，页面起来后才补 `window.opc.update`
 * （提前补会让应用走桌面分支）。桥带一个 `__emitUpdateState` 出口，用来
 * 在**同一个进程内**把状态推到新版本 / latest —— 重启会清掉「本次不弹」，
 * 那样就证明不了抑制逻辑。
 *
 * 运行：node scripts/verify-update-reminder.mjs（需先 npm run build）
 */
import { createServer } from 'node:http';
import { readFile, mkdir } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { chromium } from 'playwright-core';
import { resolveChromePath } from './lib/chrome.mjs';

const ROOT = process.cwd();
const DIST = join(ROOT, 'dist');
const OUT = join(ROOT, '.render-check');
const CHROME = resolveChromePath();
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json',
};

let pass = 0;
let fail = 0;
const failures = [];
const ok = (cond, name, extra = '') => {
  if (cond) { pass++; console.log(`  ✓ ${name}${extra ? `  [${extra}]` : ''}`); }
  else { fail++; failures.push(name); console.log(`  ✗ ${name}${extra ? `  [${extra}]` : ''}`); }
};

const NOTES = '## 修复\n\n- **不再静默退化**\n- 下载失败给出可读原因';
const CURRENT = '1.0.9';
const NEXT = '1.0.10';
const LATER = '1.0.11';

const available = version => ({
  phase: 'available',
  currentVersion: CURRENT,
  supported: true,
  checkedAt: '2026-11-28T02:00:00.000Z',
  release: {
    version,
    releasedAt: '2026-11-28T02:00:00.000Z',
    notes: NOTES,
    channel: 'stable',
    size: 2_100_000,
    fullSize: 42_000_000,
    fullUrl: 'https://github.com/catex-lab/opc-agent/releases/latest',
    requiresFull: false,
  },
});

/** Node 侧可变，路由每次读当前值；页面侧用事件触发立刻重拉，不等 5 秒轮询 */
let activeRuns = [];

const server = createServer(async (req, res) => {
  const url = (req.url || '/').split('?')[0];
  if (url.startsWith('/api/')) {
    const json = o => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(o));
    };
    if (url === '/api/runs/active') return json({ runs: activeRuns });
    if (url.includes('/api/sessions')) return json({ sessions: [] });
    if (url.includes('/api/agents/custom')) return json({ agents: [] });
    if (url.includes('/api/agent-credentials')) return json({ credentials: [] });
    if (/^\/api\/agents(\/|$)/.test(url)) {
      return json({ agents: [{ id: 'workbuddy', name: 'WorkBuddy', status: { availability: 'ready' }, capabilities: ['chat'], kind: 'sdk' }] });
    }
    if (url.includes('/api/models')) return json({ models: [] });
    if (url.includes('/api/permission-rules')) return json({ rules: [] });
    if (url.includes('/api/check-login')) return json({ isLoggedIn: false, envConfigured: false, cliConfigured: false, envVars: {} });
    return json({});
  }
  let file = join(DIST, url === '/' ? 'index.html' : url);
  let body;
  try { body = await readFile(file); } catch { file = join(DIST, 'index.html'); body = await readFile(file); }
  res.writeHead(200, { 'Content-Type': MIME[extname(file)] || 'application/octet-stream' });
  res.end(body);
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
await mkdir(OUT, { recursive: true });

const browser = await chromium.launch({ executablePath: CHROME, headless: true });
const pageErrors = [];

async function openApp({ runs = [], state } = {}) {
  activeRuns = runs;
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 } });
  const page = await ctx.newPage();
  page.on('pageerror', e => pageErrors.push(String(e)));
  await page.goto(base + '/', { waitUntil: 'networkidle' });
  await page.waitForSelector('[data-nav-rail]', { timeout: 8000 });
  if (state) {
    await page.evaluate(fixture => {
      const callbacks = new Set();
      window.__updateState = fixture;
      window.__updateCalls = { download: 0, install: 0 };
      window.__emitUpdateState = next => {
        window.__updateState = next;
        for (const cb of callbacks) cb(next);
      };
      window.opc = {
        update: {
          getState: async () => window.__updateState,
          check: async () => window.__updateState,
          download: async () => {
            window.__updateCalls.download++;
            window.__emitUpdateState({
              ...window.__updateState,
              phase: 'downloading',
              progress: { received: 1_050_000, total: 2_100_000, percent: 50 },
            });
            return window.__updateState;
          },
          quitAndInstall: async () => {
            window.__updateCalls.install++;
            return { ok: true };
          },
          dismiss: async () => window.__updateState,
          onStateChange: cb => {
            callbacks.add(cb);
            return () => callbacks.delete(cb);
          },
        },
      };
    }, state);
  }
  return { ctx, page };
}

const DIALOG = '[data-update-reminder]';
const waitDialog = (page, visible, timeout = 6000) => page.waitForFunction(
  want => !!document.querySelector('[data-update-reminder]') === want,
  visible,
  { timeout }
);

console.log('\n[1] 空闲：自动弹一次，关闭后图标常驻，动作真的打到桥');
{
  const { ctx, page } = await openApp({ state: available(NEXT) });
  await page.waitForSelector('[data-nav-update]', { timeout: 6000 });
  await waitDialog(page, true);
  const versionText = (await page.locator('[data-update-reminder-version]').first().textContent()) || '';
  ok(versionText.includes(NEXT), '自动弹窗显示新版本号（不是空壳）', versionText.trim());

  const notes = await page.locator(`${DIALOG} [data-update-notes] .tc-update-notes-h, ${DIALOG} [data-update-notes] .tc-update-notes-li`).count();
  ok(notes > 0, '更新说明走结构化渲染，不是原文 pre-wrap');
  ok(await page.locator(`${DIALOG} [data-update-reminder-download]`).count() === 1, 'available 态有真实下载按钮');

  await page.locator('[data-update-reminder-download]').click();
  await page.waitForFunction(() => !!document.querySelector('[data-update-reminder-progress]'), null, { timeout: 6000 });
  const calls = await page.evaluate(() => window.__updateCalls.download);
  ok(calls === 1, '下载按钮真的调用桥，不是只改本地状态');
  ok(await page.locator(`${DIALOG}[data-update-reminder-phase="downloading"]`).count() === 1, '弹窗跟随 downloading 阶段');

  await page.locator('[data-update-reminder-close]').click();
  await waitDialog(page, false);
  ok(await page.locator('[data-nav-update]').count() === 1, '关掉弹窗后左下角图标仍在');

  await page.locator('[data-nav-update]').click();
  await waitDialog(page, true);
  ok(await page.locator(`${DIALOG}`).count() === 1, '点图标能重新打开同一个提醒');

  await page.locator('[data-update-reminder-later]').click();
  await waitDialog(page, false);
  ok(await page.locator('[data-nav-update]').count() === 1, '「本次不弹」也不摘图标');

  // 同进程内换成更新的版本：若 suppression 没接上，这里会再弹一次
  await page.evaluate(v => {
    const s = window.__updateState;
    window.__emitUpdateState({ ...s, release: { ...s.release, version: v } });
  }, LATER);
  await page.waitForTimeout(900);
  ok(await page.locator(`${DIALOG}`).count() === 0, '「本次不弹」对新版本也不自动弹');
  ok(await page.locator('[data-nav-update]').count() === 1, '新版本仍由图标提醒');

  await page.evaluate(() => window.__emitUpdateState({
    phase: 'latest', currentVersion: '1.0.11', supported: true,
  }));
  await page.waitForTimeout(900);
  ok(await page.locator('[data-nav-update]').count() === 0, 'latest 后图标自动消失');
  ok(await page.locator(`${DIALOG}`).count() === 0, 'latest 后弹窗不存在');

  // error 不是「有更新」：检查/验签失败留在设置页如实展示，不做常驻假告警
  await page.evaluate(current => window.__emitUpdateState({
    phase: 'error',
    currentVersion: current,
    supported: true,
    error: { code: 'network', message: '检查更新失败', manualUrl: 'https://example.com' },
  }), CURRENT);
  await page.waitForTimeout(600);
  ok(await page.locator('[data-nav-update]').count() === 0, 'error 不显示更新图标（不是「有更新」）');
  ok(await page.locator(`${DIALOG}`).count() === 0, 'error 不弹更新提醒');
  ok(pageErrors.length === 0, '页面无运行时异常', pageErrors.slice(0, 2).join(' / '));
  await ctx.close();
}

console.log('\n[2] 忙碌：不硬弹；点图标仍可手动看；空闲后补一次');
{
  const { ctx, page } = await openApp({
    runs: [{ runId: 'run-busy', sessionId: 's-busy', startedAt: 1700000000000 }],
    state: available(NEXT),
  });
  await page.waitForSelector('[data-nav-update]', { timeout: 6000 });
  await page.waitForTimeout(1000);
  ok(await page.locator(`${DIALOG}`).count() === 0, '后台任务在跑时不硬弹');

  activeRuns = [];
  await page.evaluate(() => window.dispatchEvent(new Event('opc:runs-changed')));
  await waitDialog(page, true);
  ok(await page.locator(`${DIALOG}`).count() === 1, '任务结束后补上那一次自动弹窗');

  // 已经弹过并关掉的这一版不再自动弹；但用户主动点图标仍应能看
  await page.locator('[data-update-reminder-close]').click();
  await waitDialog(page, false);
  activeRuns = [{ runId: 'run-busy', sessionId: 's-busy', startedAt: 1700000000000 }];
  await page.evaluate(() => window.dispatchEvent(new Event('opc:runs-changed')));
  await page.waitForTimeout(600);
  ok(await page.locator(`${DIALOG}`).count() === 0, '已经看过的版本不会因为再次忙碌而重复弹');
  await page.locator('[data-nav-update]').click();
  await waitDialog(page, true);
  ok(await page.locator(`${DIALOG}`).count() === 1, '忙碌时用户主动点图标仍能打开');
  await ctx.close();
}

console.log('\n[3] 无桥 / 不支持：不许出现假更新');
{
  const { ctx, page } = await openApp();
  await page.waitForTimeout(800);
  ok(await page.locator('[data-nav-update]').count() === 0, '浏览器态没有更新桥时不显示图标');
  ok(await page.locator(`${DIALOG}`).count() === 0, '浏览器态没有更新桥时不弹窗');
  await ctx.close();
}

console.log(`\n${fail ? '✗' : '✓'} 更新提醒 UI：${pass}/${pass + fail} 通过`);
if (fail) {
  console.log('失败项：' + failures.join(' / '));
  await browser.close();
  server.close();
  process.exit(1);
}
await browser.close();
server.close();
process.exit(0);
