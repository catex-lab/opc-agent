/**
 * R-10 权限能力三指标 UI 验证（浏览器打靶）。
 *
 * 为什么必须真开浏览器：能力矩阵里拆出「工具白名单 / 逐次审批 / 文件系统沙箱」
 * 三个字段不算交付，用户要在新对话页**分别看见**每一项是支持还是不支持、
 * 以及不支持的依据，而不是被合并成一句笼统的「支持权限控制」。
 *
 * 夹具（同一页面切换不同 Agent，验证跨状态序列而非单帧）：
 *   [1] 三指标齐全且顺序固定；
 *   [2] workbuddy → 白名单✓ / 逐次审批✓ / 文件系统沙箱✗；
 *   [3] codex     → 白名单✗ / 逐次审批✗ / 文件系统沙箱✓；
 *   [4] hermes    → 白名单✓ / 逐次审批✓ / 文件系统沙箱✗；
 *   [5] opencode  → 三项全✗，且每项都有边界说明（否定式配肯定式）；
 *   [6] 无控制台错误。
 *
 * 运行：npm run build && node scripts/verify-permission-capabilities-ui.mjs
 */
import { createServer } from 'node:http';
import { readFile, mkdir } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { chromium } from 'playwright-core';
import { gotoReady } from './lib/goto-ready.mjs';
import { resolveChromePath } from './lib/chrome.mjs';

const ROOT = process.cwd();
const DIST = join(ROOT, 'dist');
const OUT = join(ROOT, '.render-check', 'permission-capabilities');
const CHROME = resolveChromePath();
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json',
};

const AGENTS = [
  {
    id: 'workbuddy', name: 'WorkBuddy', vendor: '腾讯', kind: 'sdk', icon: 'workbuddy',
    color: '#0EC8A9', description: '通用编码与自动化助手', capabilities: ['chat', 'code'],
    status: { availability: 'ready', version: '2.4.1' },
    permissionSupport: {
      enforced: ['default', 'acceptEdits', 'plan', 'bypassPermissions'],
      toolWhitelist: { enforced: true, limitation: '仅对会触发授权的工具生效' },
      perCallApproval: true,
      perCallApprovalLimitation: '仅对触发授权的工具生效（只读工具由 SDK 自动放行）',
      fsSandbox: false,
      fsSandboxLimitation: 'SDK 权限模式与审批回调是应用层门禁，不是操作系统级文件系统沙箱',
    },
  },
  {
    id: 'codex', name: 'Codex', vendor: 'OpenAI', kind: 'cli', icon: 'codex',
    color: '#0A0A0A', description: 'OpenAI 官方编码 Agent', capabilities: ['chat', 'code'],
    status: { availability: 'ready', version: '0.161.0' },
    permissionSupport: {
      enforced: ['default', 'acceptEdits', 'plan', 'bypassPermissions'],
      toolWhitelist: { enforced: false, limitation: 'codex 只有沙箱级别（-s），没有工具级白名单' },
      perCallApproval: false,
      perCallApprovalLimitation: 'codex exec 没有逐次回到本应用的审批回调',
      fsSandbox: true,
      fsSandboxLimitation: '-s read-only/workspace-write/danger-full-access；default 不传 -s',
    },
  },
  {
    id: 'hermes', name: 'Hermes', vendor: 'Nous', kind: 'acp', icon: 'hermes',
    color: '#7C3AED', description: '推理型', capabilities: ['chat'],
    status: { availability: 'ready', version: '3.1' },
    permissionSupport: {
      enforced: ['default'],
      limitation: 'ACP 只提供交互式审批，没有只读模式',
      toolWhitelist: { enforced: true, limitation: '仅对发起 session/request_permission 的工具生效' },
      perCallApproval: true,
      perCallApprovalLimitation: '仅对发起 session/request_permission 的工具生效',
      fsSandbox: false,
      fsSandboxLimitation: 'ACP 没有文件系统沙箱参数',
    },
  },
  {
    id: 'opencode', name: 'OpenCode', vendor: 'SST', kind: 'cli', icon: 'opencode',
    color: '#10A37F', description: '终端编码 Agent', capabilities: ['chat', 'code'],
    status: { availability: 'ready', version: '2.0.25' },
    permissionSupport: {
      enforced: ['default'],
      limitation: 'opencode 没有只读或沙箱参数，无法强制只读',
      toolWhitelist: { enforced: false, limitation: 'opencode 没有工具级开关' },
      perCallApproval: false,
      perCallApprovalLimitation: 'opencode run 没有逐次审批回调',
      fsSandbox: false,
      fsSandboxLimitation: 'opencode run --help 无沙箱参数',
    },
  },
];
const MODELS = [{ modelId: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5', description: '均衡' }];
const SESSIONS = [
  { id: 'new1', title: '新对话', agent_id: 'workbuddy', model: 'claude-sonnet-4-5', kind: 'direct', agent_ids: null, orchestration: null, created_at: new Date().toISOString() },
];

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
const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 }, deviceScaleFactor: 2 });
const consoleErrors = [];

await ctx.route('**/api/**', async route => {
  const url = route.request().url();
  const json = o => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(o) });
  if (url.includes('/api/chat')) return route.fulfill({ status: 200, contentType: 'text/event-stream', body: 'data: {"type":"done"}\n' });
  if (url.includes('/api/permission-response')) return json({ ok: true });
  if (/\/api\/agents(\?|$)/.test(url)) return json({ agents: AGENTS });
  if (/\/api\/models/.test(url)) return json({ models: MODELS });
  if (/\/api\/sessions\/[^/]+$/.test(url)) return json({ session: SESSIONS[0], messages: [] });
  if (/\/api\/sessions/.test(url)) return json({ sessions: SESSIONS });
  return json({});
});

const page = await ctx.newPage();
page.on('console', m => { if (m.type() === 'error') consoleErrors.push(m.text()); });
page.on('pageerror', e => consoleErrors.push(String(e)));

const CAP_KEYS = ['toolWhitelist', 'perCallApproval', 'fsSandbox'];

try {
  await gotoReady(page, base + '/chat/new1');
  await page.locator('[data-scenario="work"]').first().waitFor({ state: 'visible', timeout: 20000 });
  await page.locator('[data-permission-capabilities]').waitFor({ state: 'visible', timeout: 8000 });

  eq(
    await page.locator('[data-permission-capability]').evaluateAll(els => els.map(e => e.getAttribute('data-permission-capability'))),
    CAP_KEYS,
    '三指标齐全且顺序固定（工具白名单 / 逐次审批 / 文件系统沙箱）'
  );

  const cases = [
    ['workbuddy', [true, true, false]],
    ['codex', [false, false, true]],
    ['hermes', [true, true, false]],
    ['opencode', [false, false, false]],
  ];
  for (const [agentId, expected] of cases) {
    await page.locator(`[data-agent="${agentId}"]`).first().click();
    await page.waitForTimeout(120);
    const got = await page.locator('[data-permission-capability]').evaluateAll(els => els.map(e => e.getAttribute('data-enforced') === 'true'));
    eq(got, expected, `${agentId}：三指标分别独立展示`);
    for (let i = 0; i < CAP_KEYS.length; i++) {
      if (!expected[i]) {
        const reason = (await page.locator(`[data-permission-capability="${CAP_KEYS[i]}"]`).innerText()).trim();
        ok(reason.length > 0 && /未声明|不是|没有|无|仅对|未实测|未经/.test(reason),
          `${agentId} · ${CAP_KEYS[i]}：不支持项给出边界说明`, reason.slice(0, 90));
      }
    }
  }
  // 「DOM 里有」≠「用户看得见」：面板必须不滚动就落在可视区内，不能被输入框盖住
  {
    const box = await page.locator('[data-permission-capabilities]').boundingBox();
    const vp = page.viewportSize();
    const inView = !!box && !!vp && box.y >= 0 && box.y + box.height <= vp.height;
    ok(inView, '三指标面板在首屏可视区内（未被裁切/遮挡）', box ? `y=${Math.round(box.y)} h=${Math.round(box.height)} vp=${vp?.height}` : '无 boundingBox');
  }
  await page.screenshot({ path: join(OUT, 'capabilities.png'), fullPage: false });
  eq(consoleErrors, [], '无控制台错误');
} finally {
  await browser.close();
  server.close();
}

console.log(`\n${failures.length ? '❌' : '✅'} 权限能力三指标 UI：${checks.total - failures.length}/${checks.total} 通过\n`);
if (failures.length) {
  for (const f of failures) console.error(`  · ${f}`);
  console.error('');
  process.exit(1);
}
process.exit(0);
