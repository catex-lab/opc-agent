/**
 * R-11 权限规则损坏异常态 UI 验证（浏览器打靶）。
 *
 * 为什么必须真开浏览器：后端 `lastRulesLoad` 有 error 状态不够，用户要在设置页
 * **看得见**「配置损坏、自定义规则未生效」而不是「还没有规则」，并且能一键恢复。
 * 夹具：
 *   [1] error + 有备份 → 警告条 + 恢复按钮；点恢复真的打 POST /restore，
 *       刷新后警告消失、规则回到列表；
 *   [2] ok + 空规则 → 无警告条、显示空态（否定式配肯定式）；
 *   [3] error + 无备份 → 有警告条、不画假恢复按钮；
 *   [4] 无控制台错误。
 *
 * 运行：npm run build && node scripts/verify-permission-rules-error-ui.mjs
 */
import { createServer } from 'node:http';
import { readFile, mkdir } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { chromium } from 'playwright-core';
import { gotoReady } from './lib/goto-ready.mjs';
import { resolveChromePath } from './lib/chrome.mjs';

const ROOT = process.cwd();
const DIST = join(ROOT, 'dist');
const OUT = join(ROOT, '.render-check', 'permission-rules-error');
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

const GOOD_RULES = [
  { tool: 'Bash', match: 'git push', decision: 'deny', note: '不许推' },
  { tool: 'Write', decision: 'allow' },
];
const AGENTS = [
  {
    id: 'workbuddy', name: 'WorkBuddy', vendor: '腾讯', kind: 'sdk', icon: 'workbuddy',
    color: '#0EC8A9', description: '通用编码与自动化助手', capabilities: ['chat', 'code'],
    eventCapabilities: ['thinking', 'tool', 'permission'],
    status: { availability: 'ready', version: '2.4.1' },
    permissionSupport: { enforced: ['default', 'acceptEdits', 'plan', 'bypassPermissions'] },
  },
];
const MODELS = [{ modelId: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5', description: '均衡' }];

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
const consoleErrors = [];

/**
 * @param {'error'|'ok'} loadStatus
 * @param {boolean} backupAvailable
 */
async function newPage(loadStatus, backupAvailable) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
  const page = await ctx.newPage();
  page.on('console', m => { if (m.type() === 'error') consoleErrors.push(m.text()); });
  page.on('pageerror', e => consoleErrors.push(String(e)));
  const restores = [];
  let state = { loadStatus, backupAvailable, rules: loadStatus === 'ok' ? [] : [] };

  await ctx.route('**/api/**', async route => {
    const req = route.request();
    const url = req.url();
    const json = o => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(o) });
    if (url.includes('/api/permission-rules/restore')) {
      try { restores.push(req.postDataJSON()); } catch { restores.push(null); }
      state = { loadStatus: 'ok', backupAvailable: true, rules: GOOD_RULES };
      return json({ ok: true, rules: GOOD_RULES });
    }
    if (url.includes('/api/permission-rules')) {
      if (req.method() === 'GET') {
        return json({
          rules: state.rules,
          note: '内置分类器不接受自定义',
          path: 'data/permission-rules.json',
          loadStatus: state.loadStatus,
          ...(state.loadStatus === 'error' ? { error: 'Unexpected token } in JSON' } : {}),
          backupAvailable: state.backupAvailable,
        });
      }
      return json({ ok: true, rules: [] });
    }
    if (url.includes('/api/permission-grants')) return json({ grants: [] });
    if (/\/api\/agents(\?|$)/.test(url)) return json({ agents: AGENTS });
    if (/\/api\/models/.test(url)) return json({ models: MODELS });
    if (/\/api\/sessions/.test(url)) return json({ sessions: [] });
    return json({});
  });

  await gotoReady(page, base + '/settings');
  await page.waitForSelector('[data-settings-modal]', { timeout: 8000 });
  await page.locator('[data-settings-section="permission"]').first().click();
  await page.waitForSelector('[data-permission-rules-panel]', { timeout: 8000 });
  await page.waitForTimeout(250);
  return { ctx, page, restores };
}

try {
  // ── [1] 损坏 + 有备份：警告条、恢复按钮与真恢复链路 ──────────────────
  {
    const { ctx, page, restores } = await newPage('error', true);
    const warn = page.locator('[data-permission-rules-error]');
    eq(await warn.count(), 1, '损坏态：异常警告条渲染');
    const text = await warn.innerText();
    ok(text.includes('读取失败') && text.includes('未生效'), '警告条明确说明配置失败且规则未生效', text);
    ok(text.includes('Unexpected token'), '警告条带上具体错误摘要', text);
    eq(await page.locator('[data-permission-rules-restore]').count(), 1, '有备份：恢复按钮出现');
    await page.screenshot({ path: join(OUT, 'error-with-backup.png'), fullPage: false });

    await page.locator('[data-permission-rules-restore]').click();
    await page.waitForTimeout(350);
    eq(restores.length, 1, '点恢复：发出一次 POST /api/permission-rules/restore');
    eq(await page.locator('[data-permission-rules-error]').count(), 0, '恢复后：异常警告条消失');
    eq(await page.locator('[data-permission-rule]').count(), GOOD_RULES.length, '恢复后：规则列表出现备份内容');
    await ctx.close();
  }

  // ── [2] 正常 + 空规则：无警告条，显示空态 ────────────────────────────
  {
    const { ctx, page } = await newPage('ok', false);
    eq(await page.locator('[data-permission-rules-error]').count(), 0, '正常空规则：不误报异常警告条');
    eq(await page.locator('[data-permission-rules-restore]').count(), 0, '正常空规则：不画恢复按钮');
    ok(await page.getByText('还没有自定义规则', { exact: false }).count() > 0, '正常空规则：显示空态文案');
    await ctx.close();
  }

  // ── [3] 损坏 + 无备份：警告条在，不画假恢复按钮 ──────────────────────
  {
    const { ctx, page } = await newPage('error', false);
    eq(await page.locator('[data-permission-rules-error]').count(), 1, '损坏无备份：警告条仍在');
    eq(await page.locator('[data-permission-rules-restore]').count(), 0, '损坏无备份：不画不可用的恢复按钮');
    await ctx.close();
  }

  eq(consoleErrors, [], '无控制台错误');
} finally {
  await browser.close();
  server.close();
}

console.log(`\n${failures.length ? '❌' : '✅'} 权限规则损坏异常态 UI：${checks.total - failures.length}/${checks.total} 通过\n`);
if (failures.length) {
  for (const f of failures) console.error(`  · ${f}`);
  console.error('');
  process.exit(1);
}
process.exit(0);
