/**
 * 模型清单覆盖率与排序（2026-12-27）：人数 = 接入 Agent 数，失败垫底。
 *
 * 统一设计：后端 `/api/model-catalog` 的 `agents` 直接取定义表（内置 + 自建，
 * 排除下架），前端只按这份名单渲染；以后新增任何 Agent 都自动进入清单，
 * 不再靠人肉维护 CATALOG_AGENTS 表。排序为「已取到 → 尚未枚举/手动填 →
 * 枚举失败/探测不到」，每档内 A–Z。
 *
 * 运行：node scripts/verify-model-catalog-coverage.mjs（需先 npm run build）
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

/* ── [A] 单一事实源静态契约 ──────────────────────────────────── */
console.log('\n[A] 单一事实源契约');
{
  const route = await read('server/routes/model-catalog.ts');
  const ui = await read('src/components/ModelCatalogSettings.tsx');
  const sort = await read('src/agentSort.ts');
  const zh = await read('src/i18n/zh.ts');
  const en = await read('src/i18n/en.ts');

  ok(route.includes('allAgentDefs()') && route.includes('RETIRED_AGENT_IDS') &&
    (route.match(/agents: catalogAgentRoster\(\)/g) ?? []).length === 2,
    'A-1 后端 GET/POST 都从定义表下发全部接入 Agent');
  ok(!/const CATALOG_AGENTS\b/.test(ui) && !/const ACP_CATALOG_AGENTS\b/.test(ui) &&
    ui.includes('data?.agents') && ui.includes('buildRows(data)'),
    'A-2 前端不维护任何硬编码 Agent 名单');
  ok(sort.includes('rankOf?: (item: T) => number') && ui.includes('rankOf: catalogTier'),
    'A-3 排序走公共 sortAgents 的分档扩展');
  ok(zh.includes("'settings.models.manualEntry'") && zh.includes("'settings.models.sourceManual'") &&
    en.includes("'settings.models.manualEntry'") && en.includes("'settings.models.sourceManual'"),
    'A-4 中英文都有「手动填 / 固定清单」文案');
}

/* ── 夹具：21 家 + 1 家「未来新增」的 Agent ────────────────────── */
const ROSTER = [
  { id: 'workbuddy', name: 'WorkBuddy' },
  { id: 'codex', name: 'Codex' },
  { id: 'opencode', name: 'OpenCode' },
  { id: 'deveco', name: 'DevEco Code' },
  { id: 'claude', name: 'Claude Code' },
  { id: 'hermes', name: 'Hermes' },
  { id: 'deepseek-harness', name: 'DeepSeek Harness' },
  { id: 'cursor', name: 'Cursor' },
  { id: 'qoder', name: 'Qoder' },
  { id: 'qoder-cn', name: 'Qoder CN' },
  { id: 'zcode', name: 'ZCode' },
  { id: 'pi', name: 'Pi' },
  { id: 'antigravity', name: 'Antigravity' },
  { id: 'kimicli', name: 'Kimi CLI' },
  { id: 'qwen', name: 'Qwen Code' },
  { id: 'grok', name: 'Grok Build' },
  { id: 'devin-cli', name: 'Devin CLI' },
  { id: 'copilot-cli', name: 'GitHub Copilot CLI' },
  { id: 'codebuddy-code', name: 'CodeBuddy Code' },
  { id: 'mimo-code', name: 'MiMo Code' },
  { id: 'minimax-code', name: 'MiniMax Code' },
  // 未来新增 Agent 的模拟：只出现在后端 agents 名单里，前端必须自动多出一行
  { id: 'future-agent', name: 'Future Agent' },
];
const ROSTER_WITH_SOURCE = ROSTER.map(a => ({
  ...a,
  source:
    a.id === 'workbuddy' ? 'sdk'
      : ['hermes', 'deepseek-harness'].includes(a.id) ? 'acp'
      : ['opencode', 'qoder', 'qoder-cn', 'codex', 'cursor', 'pi'].includes(a.id) ? 'cli'
      : 'manual',
}));
const CATALOG = {
  fetchedAt: 1700000000000,
  counts: { opencode: 12, codex: 3, cursor: 0, pi: 0 },
  issues: {
    qoder: { reason: '未找到命令：qodercli', at: 1700000000000 },
    pi: { reason: '枚举超时（30 秒）', at: 1700000000000 },
  },
  workbuddyCount: 30,
  acpDiscovery: {
    hermes: { state: 'ok', source: 'ACP', count: 60, probedAt: 1700000000000 },
    'deepseek-harness': { state: 'auth_required', source: 'ACP', count: 0, probedAt: 1700000000000 },
  },
};

const server = createServer(async (req, res) => {
  const url = (req.url || '/').split('?')[0];
  if (url.startsWith('/api/')) {
    const json = o => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(o));
    };
    if (url === '/api/model-catalog') return json({ ...CATALOG, agents: ROSTER_WITH_SOURCE });
    if (url === '/api/model-catalog/refresh') {
      return json({ ...CATALOG, agents: ROSTER_WITH_SOURCE, workbuddy: { count: 30 }, tookMs: 12 });
    }
    if (url === '/api/models') {
      return json({ models: [{ modelId: 'workbuddy/model-1', name: 'Model 1' }] });
    }
    if (/^\/api\/agents\/[^/]+\/models$/.test(url)) {
      return json({
        models: [],
        configured: [{ id: 'configured/model-1', label: 'Configured Model 1', source: '本机配置' }],
      });
    }
    return json({});
  }
  let file = join(DIST, url === '/' ? 'index.html' : url), body;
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

try {
  console.log('\n[B] 浏览器实测（覆盖率 + 排序 + 展开）');
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  await gotoReady(page, `${base}/settings`);
  await page.waitForSelector('[data-settings-modal]', { timeout: 8000 });
  await page.locator('[data-settings-section="connection"]').first().click();
  await page.locator('[data-connection-tab="models"]').first().click();
  await page.waitForSelector('[data-model-catalog] [data-catalog-row="future-agent"]', { timeout: 8000 });

  const rows = await page.evaluate(() =>
    [...document.querySelectorAll('[data-catalog-row]')].map(el => ({
      id: el.getAttribute('data-catalog-row'),
      tier: Number(el.getAttribute('data-catalog-tier')),
      name: String(el.querySelector('[data-catalog-agent]')?.textContent || '').trim(),
      clipped: (() => {
        const n = el.querySelector('[data-catalog-agent]');
        return !!n && n.scrollWidth > n.clientWidth + 1;
      })(),
    }))
  );
  ok(rows.length === ROSTER.length, 'B-1 行数严格等于接入 Agent 数', `${rows.length}/${ROSTER.length}`);
  const expected = new Set(ROSTER.map(a => a.id));
  ok(rows.every(r => expected.has(r.id)) && new Set(rows.map(r => r.id)).size === ROSTER.length,
    'B-2 每个接入 Agent 恰好出现一行（含未来新增的 future-agent）');
  ok(rows.every(r => !r.clipped), 'B-3 所有 Agent 名完整显示不截断',
    rows.filter(r => r.clipped).map(r => r.name).join(', '));

  // 分档非降序：已取到(0) → 尚未枚举/手动填(1) → 枚举失败(2)
  const tiers = rows.map(r => r.tier);
  ok(tiers.every((v, i) => i === 0 || tiers[i - 1] <= v), 'B-4 分档单调递增（已取到优先、失败垫底）', tiers.join(''));
  const failed = rows.find(r => r.id === 'qoder');
  const manual = rows.find(r => r.id === 'claude');
  const okRow = rows.find(r => r.id === 'opencode');
  ok(okRow?.tier === 0 && manual?.tier === 1 && failed?.tier === 2,
    'B-5 已枚举 / 手动填 / 枚举失败分别落在 0 / 1 / 2 档',
    `opencode=${okRow?.tier} claude=${manual?.tier} qoder=${failed?.tier}`);
  const lastIdx = rows.findIndex(r => r.id === 'qoder');
  ok(rows.slice(lastIdx).every(r => r.tier === 2), 'B-6 探测不到/枚举不出来的都在下方',
    rows.slice(lastIdx).map(r => r.id).join(','));

  // 手动填的 Agent 展开也能看到配置模型（不是只有 CLI 枚举行能看）
  await page.locator('[data-catalog-row="claude"] button').first().click();
  await page.waitForSelector('[data-catalog-detail="claude"]', { timeout: 5000 });
  await page.waitForSelector('[data-catalog-model="configured/model-1"]', { timeout: 5000 });
  ok(true, 'B-7 手动填 Agent 展开可见同源配置模型');

  ok(errors.length === 0, 'B-8 全程零页面异常', errors.join(' | '));
} finally {
  await browser.close();
  server.close();
}

if (failures.length) {
  console.error(`\n✗ verify-model-catalog-coverage：${checks - failures.length}/${checks} 通过，${failures.length} 条失败`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exitCode = 1;
} else {
  console.log(`\n✓ verify-model-catalog-coverage：${checks}/${checks} 通过`);
}
