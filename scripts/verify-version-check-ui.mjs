/**
 * 版本更新检查：详情页 UI 闸门（2026-11-29）。
 *
 * 为什么要有这一层：`verify:version-check` 只证明服务端五态算对、路由接线通；
 * 「用户能不能在详情页看见」还隔着 AgentInfo 组装 → Sections 渲染 → 徽标/小字
 * 三道。这里用 dist + route 夹具真打开通讯录 → 点开六个 Agent 的资料页，
 * 直接读 DOM 断言五态徽标、来源小字、重查按钮与「重查后翻绿」。
 *
 * 夹具六条对照预览图（.tmp/version-update-preview）：有更新（pi）/ 已是最新
 * （qoder）/ 无来源（kimicli）/ 检查失败（opencode，带 lastGood）/ vendor
 * 跟随型（codex）/ 有源未回（workbuddy，无 update 字段）。最后一条是
 * 「否定配肯定」的反例：整块删掉渲染也该绿，所以必须有它钉住「不装作已查」。
 *
 * 运行：node scripts/verify-version-check-ui.mjs（需先 npm run build）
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
const MIN = 60_000, DAY = 24 * 60 * 60 * 1000;

/** 六条夹具。workbuddy 刻意不带 update 字段（有源首轮未回的口径） */
function agentsFixture() {
  return [
    {
      id: 'pi', name: 'Pi', vendor: 'Earendil Works', kind: 'cli',
      capabilities: ['chat', 'code'], description: 'fixture',
      command: 'pi', installHint: 'fixture',
      status: {
        availability: 'ready', installed: true, version: '1.6.1', probedAt: ago(5 * MIN),
        binaryPath: 'C:\\Users\\x\\AppData\\Local\\hermes\\node\\pi.CMD',
      },
      installPaths: [
        'C:\\Users\\x\\AppData\\Local\\hermes\\node\\pi.CMD',
        'C:\\Users\\x\\AppData\\Roaming\\npm\\pi.cmd',
      ],
      update: {
        verdict: 'update-available', mode: 'npm', installedVersion: '1.6.1', latestVersion: '1.7.0',
        source: 'npm @earendil-works/pi-coding-agent', checkedAt: ago(23 * MIN),
      },
    },
    {
      id: 'qoder', name: 'Qoder', vendor: 'Qoder', kind: 'cli',
      capabilities: ['chat', 'code'], description: 'fixture',
      command: 'qodercli', installHint: 'fixture',
      status: { availability: 'ready', installed: true, version: '1.1.97', probedAt: ago(5 * MIN) },
      update: {
        verdict: 'up-to-date', mode: 'npm', installedVersion: '1.1.97', latestVersion: '1.1.97',
        source: 'npm @qoder-ai/qodercli', checkedAt: ago(2 * 60 * MIN),
      },
    },
    {
      id: 'kimicli', name: 'Kimi CLI', vendor: 'Moonshot', kind: 'cli',
      capabilities: ['chat', 'code'], description: 'fixture',
      command: 'kimi', installHint: 'fixture',
      status: { availability: 'ready', installed: true, version: '2.5.3', probedAt: ago(5 * MIN) },
      update: { verdict: 'no-source' },
    },
    {
      id: 'opencode', name: 'OpenCode', vendor: 'SST', kind: 'cli',
      capabilities: ['chat', 'code'], description: 'fixture',
      command: 'opencode', installHint: 'fixture',
      status: { availability: 'ready', installed: true, version: '1.19.5', probedAt: ago(5 * MIN) },
      update: {
        verdict: 'check-failed', mode: 'npm', installedVersion: '1.19.5',
        source: 'npm opencode-ai', checkedAt: ago(2 * MIN), error: 'HTTP 502',
        lastGood: { latestVersion: '1.19.6', checkedAt: ago(3 * DAY) },
      },
    },
    {
      id: 'codex', name: 'Codex', vendor: 'OpenAI', kind: 'sdk',
      capabilities: ['chat', 'code'], description: 'fixture',
      installHint: 'fixture',
      status: { availability: 'ready', installed: true, probedAt: ago(5 * MIN) },
      update: {
        verdict: 'update-available', mode: 'vendor', installedVersion: '0.166.0',
        latestVersion: '0.172.0', source: 'npm @openai/codex', checkedAt: ago(2 * 60 * MIN),
      },
    },
    {
      id: 'workbuddy', name: 'WorkBuddy', vendor: 'Tencent', kind: 'sdk',
      capabilities: ['chat', 'code'], description: 'fixture',
      installHint: 'fixture',
      status: { availability: 'ready', installed: true, probedAt: ago(5 * MIN) },
    },
  ];
}

/** 重查路由的状态：点击「重查」后 opencode 翻成 up-to-date */
let opencodeUpdate = agentsFixture().find(a => a.id === 'opencode').update;
let recheckCalls = 0;

const server = createServer(async (req, res) => {
  const url = (req.url || '/').split('?')[0];
  if (url.startsWith('/api/')) {
    if (url === '/api/agents') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      const agents = agentsFixture().map(a =>
        a.id === 'opencode' ? { ...a, update: opencodeUpdate } : a
      );
      res.end(JSON.stringify({ agents, hiddenAgents: [], comingSoon: [] }));
      return;
    }
    if (/^\/api\/agents\/[^/]+\/version-check$/.test(url)) {
      recheckCalls++;
      opencodeUpdate = {
        verdict: 'up-to-date', mode: 'npm', installedVersion: '1.19.5', latestVersion: '1.19.5',
        source: 'npm opencode-ai', checkedAt: ago(0),
      };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ agentId: 'opencode', update: opencodeUpdate }));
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

/** 真开通讯录 → 点行 → 等资料页（a152 同款路径，不走捷径） */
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
  // 不能等 [data-version-check]：workbuddy 场景它**刻意不存在**（未查不渲染）
  await page.waitForTimeout(500);
  return { ctx, page, errors };
}

const textOf = async (page, sel) =>
  (await page.locator(sel).first().textContent().catch(() => '')) || '';

console.log('\n[1] 有更新（pi）：橙徽标 + 官方版本 + 行内检查时间 + 悬浮证据，无重查按钮');
{
  const { ctx, page, errors } = await openDetail('pi');
  ok((await textOf(page, '[data-version-check="update-available"]')).includes('v1.6.1'), '本机版本仍在');
  const badge = await textOf(page, '[data-version-badge="update-available"]');
  ok(badge.includes('有更新') && badge.includes('v1.7.0'), '徽标点名官方最新版本', badge.trim());
  const src = (await textOf(page, '[data-version-update-source]')) || '';
  ok(src.includes('上次检查'), '行内保留检查时间（信任锚）', src.trim());
  ok(!src.includes('npm @earendil-works'), '来源包名不再常驻占行（收纳进悬浮）', src.trim());
  const srcTitle = (await page.locator('[data-version-update-source]').first().getAttribute('data-tip')) || '';
  ok(srcTitle.includes('来源 npm @earendil-works/pi-coding-agent'), '来源包名在悬浮证据里', srcTitle.trim());
  ok((await page.locator('[data-version-recheck]').count()) === 0, '健康结论不给重查按钮（TTL 内没有可重查的失败）');
  const extra = (await textOf(page, '[data-agent-extra-installs]')) || '';
  ok(extra.includes('另有安装') && extra.includes('Roaming\\npm\\pi.cmd'), '多份安装提示「另有安装」及另一份路径', extra.trim());
  ok(!extra.includes('hermes'), 'OPC 实际使用的那份不重复列进「另有安装」');
  ok(errors.length === 0, '页面无运行时异常', errors.slice(0, 2).join(' / '));
  await ctx.close();
}

console.log('\n[2] 已是最新（qoder）：绿徽标——真实查过才许出现');
{
  const { ctx, page } = await openDetail('qoder');
  const badge = await textOf(page, '[data-version-badge="up-to-date"]');
  ok(badge.includes('已是最新'), '绿徽标「已是最新」', badge.trim());
  ok((await page.locator('[data-version-check="up-to-date"]').count()) === 1, 'verdict 锚点唯一');
  await ctx.close();
}

console.log('\n[3] 无来源（kimicli）：灰徽标说明原因（悬浮），绝不写「已是最新」');
{
  const { ctx, page } = await openDetail('kimicli');
  const badge = await textOf(page, '[data-version-badge="no-source"]');
  ok(badge.includes('无自动检查来源'), '灰徽标如实说明', badge.trim());
  const badgeTitle = (await page.locator('[data-version-badge="no-source"]').first().getAttribute('data-tip')) || '';
  ok(badgeTitle.includes('官方未提供版本查询渠道'), '原因在悬浮证据里（按接入方式解释）', badgeTitle.trim());
  ok((await page.locator('[data-version-update-source]').count()) === 0, '无来源不再有常驻小字行');
  ok(!(await textOf(page, '[data-agent-detail-page]')).includes('已是最新'), '整页不出现「已是最新」（无源不假装）');
  await ctx.close();
}

console.log('\n[4] 检查失败（opencode）：红徽标 + 原因 + 上次成功缓存 + 重查真翻绿');
{
  const { ctx, page, errors } = await openDetail('opencode');
  const badge = await textOf(page, '[data-version-badge="check-failed"]');
  ok(badge.includes('检查失败'), '红徽标', badge.trim());
  const src = (await textOf(page, '[data-version-update-source]')) || '';
  ok(src.includes('HTTP 502'), '失败原因行内直说（行动价值）', src.trim());
  const srcTitle = (await page.locator('[data-version-update-source]').first().getAttribute('data-tip')) || '';
  ok(srcTitle.includes('上次成功') && srcTitle.includes('1.19.6'), 'lastGood 缓存年龄在悬浮证据里', srcTitle.trim());
  ok((await page.locator('[data-version-recheck]').count()) === 1, '失败态有重查按钮');

  const before = recheckCalls;
  await page.locator('[data-version-recheck]').first().click();
  await page.waitForFunction(
    () => document.querySelector('[data-version-check]')?.getAttribute('data-version-check') === 'up-to-date',
    null,
    { timeout: 10000 }
  );
  ok(recheckCalls === before + 1, '重查真的发起 POST（不是假按钮）');
  const flipped = await textOf(page, '[data-version-badge="up-to-date"]');
  ok(flipped.includes('已是最新'), '重查成功后翻绿', flipped.trim());
  ok(errors.length === 0, '页面无运行时异常', errors.slice(0, 2).join(' / '));
  await ctx.close();
}

console.log('\n[5] vendor 跟随型（codex）：徽标说明「随 OPC 发版升级」+ 官方最新版');
{
  const { ctx, page } = await openDetail('codex');
  const badge = await textOf(page, '[data-version-badge="update-available"]');
  ok(badge.includes('随 OPC 发版升级') && badge.includes('v0.172.0'), 'vendor 徽标说明随发版升级并给出官方版本', badge.trim());
  ok(!badge.includes('有更新'), 'vendor 不再显示诱导性的「有更新」');
  const srcTitle = (await page.locator('[data-version-badge="update-available"]').first().getAttribute('data-tip')) || '';
  ok(srcTitle.includes('随 OPC Agent 发版升级'), '升级动作方说清是发版不是用户（悬浮）', srcTitle.trim());
  await ctx.close();
}

console.log('\n[6] 有源未回（workbuddy）：无 update 字段 → 只显示本机版本，不装作已查');
{
  const { ctx, page } = await openDetail('workbuddy');
  ok((await page.locator('[data-version-check]').count()) === 0, '没有任何版本检查渲染（未查就是未查）');
  ok((await page.locator('[data-version-badge]').count()) === 0, '没有任何徽标');
  const detail = await textOf(page, '[data-agent-detail-page]');
  ok(detail.includes('未上报'), 'SDK 型版本仍如实「未上报」');
  ok(!detail.includes('已是最新') && !detail.includes('有更新'), '未查时不出现任何检查结论');
  await ctx.close();
}

console.log(`\n${fail ? '✗' : '✓'} 版本更新 UI：${pass}/${pass + fail} 通过`);
if (fail) {
  console.log('失败项：' + failures.join(' / '));
  await browser.close();
  server.close();
  process.exit(1);
}
await browser.close();
server.close();
process.exit(0);
