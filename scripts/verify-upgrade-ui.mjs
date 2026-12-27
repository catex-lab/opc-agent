/**
 * 静默升级 UI 闸门（2026-11-29 夜，用户拍板「确认后弹窗消失、版本行闪烁」）。
 *
 * 夹具服务端模拟整条会话（不跑真实 npm）：徽标无箭头可点 → 确认框展示
 * **真实命令原文**（preview 端点）+「跳过/确认升级」→ 点「跳过」= 取消原样，
 * 再点仍会问 → 点「确认」→ 弹窗消失、发 start → 版本行显示闪烁箭头 →
 * 退出码 0 → 复检落地 → 徽标翻绿。
 *
 * 反向对照：qoder 是脚本安装（install.method='script'），徽标保持纯展示
 * （无按钮）——npm 升级对脚本安装副本不生效。
 *
 * 运行：node scripts/verify-upgrade-ui.mjs（需先 npm run build）
 */
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { chromium } from 'playwright-core';
import { resolveChromePath } from './lib/chrome.mjs';

const ROOT = process.cwd();
const DIST = join(ROOT, 'dist');
const CHROME = resolveChromePath();
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json',
  '.png': 'image/png', '.woff2': 'font/woff2',
};

let pass = 0;
let fail = 0;
const failures = [];
const ok = (cond, name, extra = '') => {
  if (cond) { pass++; console.log(`  ✓ ${name}${extra ? `  [${extra}]` : ''}`); }
  else { fail++; failures.push(name); console.log(`  ✗ ${name}${extra ? `  [${extra}]` : ''}`); }
};

const now = Date.now();
const ago = ms => new Date(now - ms).toISOString();
const MIN = 60_000;

const PI_CMD = 'npm i -g @earendil-works/pi-coding-agent@1.6.2';
let upgraded = false;
let startCalls = 0;
let skipCalls = 0;
let previewCalls = 0;
let agentsFetches = 0;
/** 升级会话状态：0 = 空闲；>0 = 运行中拍数；-1 = 已退出 */
let upgradePhase = 0;
let noticeUnread = 0;
let noticesCleared = false;
/** 每个页面独立的 state 轮询计数，靠 query 端口共用全局 phase 不好控，这里按 start 后统一推进 */
let statePolls = 0;

function agentsFixture() {
  const updateFor = id => {
    if (id === 'pi') {
      return upgraded
        ? { verdict: 'up-to-date', mode: 'npm', installedVersion: '1.7.0', latestVersion: '1.7.0', source: 'npm @earendil-works/pi-coding-agent', checkedAt: ago(0) }
        : { verdict: 'update-available', mode: 'npm', installedVersion: '1.6.1', latestVersion: '1.7.0', source: 'npm @earendil-works/pi-coding-agent', checkedAt: ago(23 * MIN) };
    }
    if (id === 'qoder') {
      return { verdict: 'update-available', mode: 'npm', installedVersion: '1.1.97', latestVersion: '1.1.101', source: 'npm @qoder-ai/qodercli', checkedAt: ago(30 * MIN) };
    }
    return undefined;
  };
  return [
    { id: 'pi', name: 'Pi', vendor: 'Earendil Works', kind: 'cli', capabilities: ['chat', 'code'], description: 'fixture', command: 'pi', installHint: 'fixture',
      install: { method: 'npm', pkg: '@earendil-works/pi-coding-agent', command: 'npm i -g @earendil-works/pi-coding-agent', checkedAt: '2026-11-22', checkedFrom: 'fixture' },
      status: { availability: 'ready', installed: true, version: upgraded ? '1.7.0' : '1.6.1', probedAt: ago(5 * MIN) }, update: updateFor('pi') },
    { id: 'qoder', name: 'Qoder', vendor: 'Qoder', kind: 'cli', capabilities: ['chat', 'code'], description: 'fixture', command: 'qodercli', installHint: 'fixture',
      install: { method: 'script', command: 'irm https://qoder.com/install.ps1 | iex', checkedAt: '2026-11-22', checkedFrom: 'fixture' },
      status: { availability: 'ready', installed: true, version: '1.1.97', probedAt: ago(5 * MIN) }, update: updateFor('qoder') },
  ];
}

const server = createServer(async (req, res) => {
  const url = (req.url || '/').split('?')[0];
  const query = new URL('http://x' + (req.url || '/')).searchParams;
  if (url.startsWith('/api/')) {
    if (url === '/api/agents') {
      agentsFetches++;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ agents: agentsFixture(), hiddenAgents: [], comingSoon: [] }));
      return;
    }
    if (url === '/api/agents/upgrade-terminal/preview') {
      previewCalls++;
      const agentId = query.get('agentId');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (agentId === 'pi') res.end(JSON.stringify({ command: PI_CMD, targetVersion: '1.6.2', confirmToken: 'tok-ui-fixture', expiresAt: Date.now() + 120000, installPrefix: 'C:\\Users\\x\\hermes\\node' }));
      else res.end(JSON.stringify({ error: '该 Agent 没有可核实的升级来源，不代跑' }));
      return;
    }
    if (url === '/api/agents/upgrade-terminal/start') {
      startCalls++;
      upgradePhase = 1;
      statePolls = 0;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, pty: true, command: PI_CMD }));
      return;
    }
    if (url === '/api/agents/upgrade-terminal/state') {
      statePolls++;
      // 前 2 拍 running，之后退出（每个页面轮询独立计数，夹具按累计拍数推进）
      const running = upgradePhase === 1 && statePolls <= 3;
      if (upgradePhase === 1 && !running) { upgradePhase = -1; upgraded = true; }
      const sessions = running || upgradePhase === -1
        ? [{ agentId: 'pi', command: PI_CMD, running, pty: true, startedAt: ago(0), exitCode: running ? null : 0, output: '' }]
        : [];
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ agentId: running ? 'pi' : null, command: running ? PI_CMD : null, running, pty: true, startedAt: null, exitCode: null, output: '', sessions }));
      return;
    }
    if (url === '/api/agents/upgrade-terminal/stop') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (url === '/api/agents/upgrade-notices') {
      // 已读只是 read:true，条目仍在列表（与真实产品一致：铃铛消失但面板还能翻历史）
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ notices: noticeUnread === 0 && !noticesCleared
        ? [{ id: 'n1', agentId: 'pi', title: 'Pi 升级失败', body: '退出码 7', createdAt: ago(0), read: true }]
        : noticeUnread === 1
          ? [{ id: 'n1', agentId: 'pi', title: 'Pi 升级失败', body: '退出码 7', createdAt: ago(0), read: false }]
          : [] }));
      return;
    }
    if (url === '/api/agents/upgrade-notices/read') {
      noticeUnread = 0; // 已读：铃铛消失，但条目保留
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (url === '/api/agents/upgrade-notices/clear') {
      noticesCleared = true;
      noticeUnread = 0;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{}');
    return;
  }
  let file = join(DIST, url === '/' ? 'index.html' : url);
  let body;
  try { body = await readFile(file); } catch { file = join(DIST, 'index.html'); body = await readFile(file); }
  res.writeHead(200, { 'Content-Type': MIME[extname(file)] || 'application/octet-stream' });
  res.end(body);
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

const browser = await chromium.launch({ executablePath: CHROME, headless: true });

async function openDetail(agentId) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  await page.goto(base + '/', { waitUntil: 'domcontentloaded' });
  const goContacts = page.getByRole('button', { name: '打开通讯录' });
  if (await goContacts.count()) await goContacts.click();
  await page.waitForSelector(`[data-agent-row="${agentId}"]`, { timeout: 30000 });
  await page.locator(`[data-agent-row="${agentId}"]`).click();
  await page.waitForSelector('[data-agent-detail-page]', { timeout: 20000 });
  await page.waitForTimeout(400);
  return { ctx, page, errors };
}

console.log('\n[1] 徽标：无箭头可点 / 脚本安装纯展示');
{
  const { ctx, page, errors } = await openDetail('pi');
  const badge = page.locator('[data-version-upgrade]').first();
  ok((await badge.count()) === 1, 'pi「有更新」徽标是升级按钮');
  const text = (await badge.textContent()) ?? '';
  ok(!text.includes('→') && !text.includes('↗'), '徽标文案无箭头', text.trim());
  ok(text.includes('v1.19') === false && text.includes('v1.7.0'), '徽标带最新版本号');
  await ctx.close();

  const q = await openDetail('qoder');
  ok((await q.page.locator('[data-version-upgrade]').count()) === 0, 'qoder（脚本安装）没有升级按钮');
  ok((await q.page.locator('[data-version-badge="update-available"]').count()) === 1, 'qoder 徽标仍是纯展示');
  ok(q.errors.length === 0, '页面无运行时异常');
  await q.ctx.close();
}

console.log('\n[2] 跳过 = 取消，徽标原样，下次还会问');
{
  upgraded = false; upgradePhase = 0; statePolls = 0;
  const { ctx, page, errors } = await openDetail('pi');
  const previewBefore = previewCalls;
  const startsBefore = startCalls;
  await page.locator('[data-version-upgrade]').first().click();
  await page.waitForSelector('[data-upgrade-confirm]', { timeout: 8000 });
  await page.waitForFunction(
    cmd => document.querySelector('[data-upgrade-confirm]')?.textContent?.includes(cmd),
    PI_CMD, { timeout: 8000 }
  );
  ok(previewCalls === previewBefore + 1, '确认框取了命令原文（先展示再执行）');
  ok((await page.locator('[data-upgrade-skip]').count()) === 1, '有「跳过」按钮');
  const prefixText = (await page.locator('[data-upgrade-prefix]').first().textContent().catch(() => '')) || '';
  ok(prefixText.includes('hermes\\node'), '确认框显示安装位置（与 OPC 使用的程序一致）', prefixText.trim());

  await page.locator('[data-upgrade-skip]').first().click();
  await page.waitForTimeout(400);
  ok((await page.locator('[data-upgrade-confirm]').count()) === 0, '跳过后确认框消失');
  ok(startCalls === startsBefore, '跳过不发 start（不升级）');
  ok((await page.locator('[data-version-upgrade]').count()) === 1, '跳过后徽标原样（有更新）');

  await page.locator('[data-version-upgrade]').first().click();
  await page.waitForSelector('[data-upgrade-confirm]', { timeout: 8000 });
  ok(true, '下次点还会再问（无「本次不提示」持久化）');
  ok(errors.length === 0, '页面无运行时异常', errors.slice(0, 2).join(' / '));
  await page.locator('[data-upgrade-skip]').first().click();
  await ctx.close();
}

console.log('\n[3] 确认 → 弹窗消失 → 版本行闪烁 → 复检翻绿');
{
  upgraded = false; upgradePhase = 0; statePolls = 0;
  const { ctx, page, errors } = await openDetail('pi');
  await page.locator('[data-version-upgrade]').first().click();
  await page.waitForSelector('[data-upgrade-confirm]', { timeout: 8000 });
  const startsBefore = startCalls;
  await page.locator('[data-upgrade-begin]').first().click();
  await page.waitForTimeout(500);
  ok(startCalls === startsBefore + 1, '确认升级真的发起 POST start');
  ok((await page.locator('[data-upgrade-confirm]').count()) === 0, '确认后弹窗消失（不再显示终端）');

  await page.waitForSelector('[data-version-check="upgrading"]', { timeout: 12000 });
  const upgradingText = (await page.locator('[data-version-badge="upgrading"]').first().textContent()) ?? '';
  ok(upgradingText.includes('升级中'), '版本行显示闪烁升级箭头', upgradingText.trim());
  ok((await page.locator('.tc-ver-spin').count()) >= 1, '升级箭头是旋转动画');
  ok((await page.locator('[data-version-upgrade-cancel]').count()) === 1, '升级中可点「中止升级」');

  await page.waitForSelector('[data-version-check="up-to-date"]', { timeout: 15000 });
  const badge = (await page.locator('[data-version-badge="up-to-date"]').first().textContent()) ?? '';
  ok(badge.includes('已是最新'), '升级 + 复检后徽标翻绿');
  ok(errors.length === 0, '页面无运行时异常', errors.slice(0, 2).join(' / '));
  await ctx.close();
}

console.log('\n[4] 失败站内信：左下角铃铛出现 → 点开面板 → 已读后消失');
{
  upgraded = false; upgradePhase = 0; statePolls = 0; noticeUnread = 1;
  const { ctx, page, errors } = await openDetail('pi');
  await page.waitForSelector('[data-nav-notice]', { timeout: 12000 });
  ok((await page.locator('[data-nav-notice]').count()) === 1, '有未读时左下角出现铃铛');
  await page.locator('[data-nav-notice]').first().click();
  await page.waitForSelector('[data-upgrade-notice-panel]', { timeout: 8000 });
  const items = await page.locator('[data-upgrade-notice]').count();
  ok(items >= 1, '面板列出失败条目');
  await page.locator('[data-upgrade-notice-panel] button[aria-label="关闭"]').first().click();
  await page.waitForTimeout(1600);
  ok((await page.locator('[data-nav-notice]').count()) === 0, '已读后铃铛消失');
  ok(errors.length === 0, '页面无运行时异常', errors.slice(0, 2).join(' / '));
  noticeUnread = 0;
  await ctx.close();
}

console.log(`\n${fail ? '✗' : '✓'} 静默升级 UI：${pass}/${pass + fail} 通过`);
if (fail) {
  console.log('失败项：' + failures.join(' / '));
  await browser.close();
  server.close();
  process.exit(1);
}
await browser.close();
server.close();
process.exit(0);
