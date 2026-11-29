/**
 * 升级代管：详情页 UI 闸门（2026-11-29 用户拍板「一键代跑升级」）。
 *
 * 夹具服务端模拟整条会话（不跑真实 npm）：徽标可点 → 对话框确认区展示
 * **真实命令原文**（preview 端点）→ 开始升级 → 终端输出 → 退出码 0 →
 * 复检提示 → 关闭重拉名册 → 徽标翻绿。
 *
 * 反向对照：qoder 是脚本安装（install.method='script'），徽标必须保持
 * **纯展示**（无按钮）——npm 升级对脚本安装副本不生效，按钮会制造假动作。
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

const PI_CMD = 'npm i -g @earendil-works/pi-coding-agent@latest';
/** 升级完成后 pi 的结论翻成 up-to-date（模拟服务端复检落地的名册） */
let upgraded = false;
let startCalls = 0;
let stopCalls = 0;
let previewCalls = 0;
let agentsFetches = 0;
/** state 端点的推进阶段：0-1 拍 running+输出，之后退出 */
let statePolls = 0;

function agentsFixture() {
  const updateFor = id => {
    if (id === 'pi') {
      return upgraded
        ? {
            verdict: 'up-to-date', mode: 'npm', installedVersion: '1.7.0', latestVersion: '1.7.0',
            source: 'npm @earendil-works/pi-coding-agent', checkedAt: ago(0),
          }
        : {
            verdict: 'update-available', mode: 'npm', installedVersion: '1.6.1', latestVersion: '1.7.0',
            source: 'npm @earendil-works/pi-coding-agent', checkedAt: ago(23 * MIN),
          };
    }
    if (id === 'qoder') {
      return {
        verdict: 'update-available', mode: 'npm', installedVersion: '1.1.97', latestVersion: '1.1.101',
        source: 'npm @qoder-ai/qodercli', checkedAt: ago(30 * MIN),
      };
    }
    return undefined;
  };
  return [
    {
      id: 'pi', name: 'Pi', vendor: 'Earendil Works', kind: 'cli',
      capabilities: ['chat', 'code'], description: 'fixture',
      command: 'pi', installHint: 'fixture',
      install: { method: 'npm', pkg: '@earendil-works/pi-coding-agent', command: 'npm i -g @earendil-works/pi-coding-agent', checkedAt: '2026-11-22', checkedFrom: 'fixture' },
      status: { availability: 'ready', installed: true, version: upgraded ? '1.7.0' : '1.6.1', probedAt: ago(5 * MIN) },
      update: updateFor('pi'),
    },
    {
      id: 'qoder', name: 'Qoder', vendor: 'Qoder', kind: 'cli',
      capabilities: ['chat', 'code'], description: 'fixture',
      command: 'qodercli', installHint: 'fixture',
      install: { method: 'script', command: 'irm https://qoder.com/install.ps1 | iex', checkedAt: '2026-11-22', checkedFrom: 'fixture' },
      status: { availability: 'ready', installed: true, version: '1.1.97', probedAt: ago(5 * MIN) },
      update: updateFor('qoder'),
    },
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
      if (agentId === 'pi') res.end(JSON.stringify({ command: PI_CMD }));
      else res.end(JSON.stringify({ error: '该 Agent 没有可核实的升级来源，不代跑' }));
      return;
    }
    if (url === '/api/agents/upgrade-terminal/start') {
      startCalls++;
      statePolls = 0;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, pty: true, command: PI_CMD }));
      return;
    }
    if (url === '/api/agents/upgrade-terminal/state') {
      statePolls++;
      const running = statePolls <= 2;
      if (!running) upgraded = true; // 模拟服务端复检落地后的名册
      const output = running
        ? '[1/2] resolve @earendil-works/pi-coding-agent@latest\r\n[2/2] added 1 package in 9s\r\n'
        : '[进程已退出（退出码 0）]\r\n';
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        agentId: 'pi', command: PI_CMD, running, pty: true,
        startedAt: ago(0), exitCode: running ? null : 0, output,
      }));
      return;
    }
    if (url === '/api/agents/upgrade-terminal/stop') {
      stopCalls++;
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

console.log('\n[1] 徽标可点性：npm 安装可点 / 脚本安装纯展示');
{
  const { ctx, page, errors } = await openDetail('pi');
  ok((await page.locator('[data-version-upgrade]').count()) === 1, 'pi「有更新」徽标是升级按钮');
  await ctx.close();

  const q = await openDetail('qoder');
  ok((await q.page.locator('[data-version-upgrade]').count()) === 0, 'qoder（脚本安装）没有升级按钮（不制造假动作）');
  ok((await q.page.locator('[data-version-badge="update-available"]').count()) === 1, 'qoder 徽标仍是纯展示');
  ok(q.errors.length === 0, '页面无运行时异常');
  await q.ctx.close();
}

console.log('\n[2] 对话框全流程：真实命令原文 → 确认 → 终端 → 退出 → 复检提示');
{
  const { ctx, page, errors } = await openDetail('pi');
  const previewBefore = previewCalls; // 基线在点开对话框**之前**取（打开即会发 preview）
  await page.locator('[data-version-upgrade]').first().click();
  await page.waitForSelector('[data-upgrade-terminal]', { timeout: 8000 });
  await page.waitForSelector('[data-upgrade-confirm]', { timeout: 8000 });

  await page.waitForFunction(
    cmd => document.querySelector('[data-upgrade-confirm]')?.textContent?.includes(cmd),
    PI_CMD, { timeout: 8000 }
  );
  ok(previewCalls === previewBefore + 1, '确认区真的取了 preview（命令原文先展示再执行）');
  ok((await page.locator('[data-upgrade-confirm]').first().textContent()).includes('npm 升级不会生效') === false, '可升级条目确认区没有误导性拒绝文案');

  const startsBefore = startCalls;
  await page.locator('[data-upgrade-begin]').first().click();
  await page.waitForSelector('[data-upgrade-output]', { timeout: 8000 });
  ok(startCalls === startsBefore + 1, '开始升级真的发起 POST');
  await page.waitForFunction(
    () => (document.querySelector('[data-upgrade-output]')?.textContent ?? '').includes('added 1 package'),
    null, { timeout: 10000 }
  );
  ok(true, '终端输出可见（进度与结果不吞）');
  ok((await page.locator('[data-upgrade-stop]').count()) === 1, '运行中可中止');

  await page.waitForSelector('[data-upgrade-result="ok"]', { timeout: 15000 });
  const result = await page.locator('[data-upgrade-result="ok"]').first().textContent();
  ok(result.includes('升级完成') && result.includes('重新探测'), '退出码 0 → 复检提示如实');
  ok((await page.locator('[data-upgrade-stop]').count()) === 0, '退出后中止按钮消失');

  // 关闭 → onFinished 重拉名册 → 徽标翻绿
  const fetchesBefore = agentsFetches;
  await page.locator('[data-upgrade-terminal] button[aria-label="关闭"]').first().click();
  await page.waitForTimeout(800);
  ok(agentsFetches > fetchesBefore, '关闭后重拉名册（onFinished）');
  await page.waitForSelector('[data-version-check="up-to-date"]', { timeout: 10000 });
  const badge = await page.locator('[data-version-badge="up-to-date"]').first().textContent();
  ok(badge.includes('已是最新'), '升级 + 复检后徽标翻绿', badge.trim());
  ok(errors.length === 0, '页面无运行时异常', errors.slice(0, 2).join(' / '));
  await ctx.close();
}

console.log('\n[3] 中止：运行中关闭对话框 = 明确停止');
{
  upgraded = false; // [2] 已把夹具翻成最新，这里复位重演「有更新」场景
  statePolls = 0;
  const { ctx, page } = await openDetail('pi');
  await page.locator('[data-version-upgrade]').first().click();
  await page.waitForSelector('[data-upgrade-terminal]', { timeout: 8000 });
  await page.locator('[data-upgrade-begin]').first().click();
  await page.waitForSelector('[data-upgrade-output]', { timeout: 8000 });
  const stopsBefore = stopCalls;
  await page.locator('[data-upgrade-terminal] button[aria-label="关闭"]').first().click();
  await page.waitForTimeout(600);
  ok(stopCalls > stopsBefore, '关闭对话框触发 stop（不做后台继续升级的隐式行为）');
  await ctx.close();
}

console.log(`\n${fail ? '✗' : '✓'} 升级代管 UI：${pass}/${pass + fail} 通过`);
if (fail) {
  console.log('失败项：' + failures.join(' / '));
  await browser.close();
  server.close();
  process.exit(1);
}
await browser.close();
server.close();
process.exit(0);
