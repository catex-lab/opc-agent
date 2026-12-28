/**
 * 模型枚举失败可见性：设置页 UI 闸门（2026-11-28）。
 *
 * 为什么要有这一层：`verify:model-catalog` 只证明服务端把 issues 算出来、
 * 放下发形状与前端源码里有钩子；「用户能不能在设置页看见」还隔着
 * 路由 → 组件 → 行渲染 → toast 四道。这里用 dist + route 夹具真打开
 * 设置页，点开行、点刷新，直接读 DOM 与 toast。
 *
 * 夹具故意做两组：带 issues 与不带 issues。只钉「有失败文案」时，
 * 把整块删掉也能绿；第二组必须证明没有失败项时不显示、不谎报。
 *
 * 运行：node scripts/verify-catalog-issues.mjs（需先 npm run build）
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

const ISSUES = {
  qoder: { reason: '未找到命令：qodercli', at: 1700000000000 },
  pi: { reason: '枚举超时（30 秒）：<path> no output', at: 1700000000000 },
};
const COUNTS = {
  opencode: 12, qoder: 0, 'qoder-cn': 0, codex: 3, cursor: 0, pi: 0,
};
// 后端现在按定义表下发全部接入 Agent；夹具也必须下发 agents，否则清单行数会少
const ROSTER = [
  { id: 'opencode', name: 'OpenCode' },
  { id: 'qoder', name: 'Qoder' },
  { id: 'qoder-cn', name: 'Qoder CN' },
  { id: 'codex', name: 'Codex' },
  { id: 'cursor', name: 'Cursor' },
  { id: 'pi', name: 'Pi' },
  { id: 'workbuddy', name: 'WorkBuddy' },
  { id: 'hermes', name: 'Hermes' },
  { id: 'deepseek-harness', name: 'DeepSeek Harness' },
];
let issuesOn = true;
let refreshCalls = 0;

const server = createServer(async (req, res) => {
  const url = (req.url || '/').split('?')[0];
  if (url.startsWith('/api/')) {
    const issues = issuesOn ? ISSUES : {};
    if (url === '/api/model-catalog') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ fetchedAt: 1700000000000, counts: COUNTS, issues, agents: ROSTER, workbuddyCount: 2 }));
      return;
    }
    if (url === '/api/model-catalog/refresh') {
      refreshCalls++;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        fetchedAt: Date.now(), counts: COUNTS, issues, agents: ROSTER, workbuddy: { count: 2 }, tookMs: 12,
      }));
      return;
    }
    if (/^\/api\/agents\/[^/]+\/models$/.test(url)) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ models: [{ modelId: 'codex/gpt-test', name: 'GPT Test' }] }));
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
await mkdir(OUT, { recursive: true });

const browser = await chromium.launch({ executablePath: CHROME, headless: true });
const TOASTS = `(() => [...document.querySelectorAll('.t-message, [class*="t-message"]')]
  .map(n => String(n.textContent || '').trim()).filter(Boolean))()`;

async function openModelsSection() {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  await page.goto(base + '/settings', { waitUntil: 'networkidle' });
  await page.waitForSelector('[data-settings-modal]', { timeout: 8000 });
  // 方案 B：模型清单并入「模型与连接」，切分段到「模型目录」。
  await page.locator('[data-settings-section="connection"]').first().click();
  await page.locator('[data-connection-tab="models"]').first().click();
  await page.waitForSelector('[data-model-catalog] [data-catalog-row="qoder"]', { timeout: 8000 });
  await page.waitForTimeout(300);
  return { ctx, page, errors };
}

async function refreshAndToast(page) {
  await page.locator('[data-model-catalog-refresh]').first().click();
  await page.waitForFunction(
    () => [...document.querySelectorAll('.t-message, [class*="t-message"]')]
      .some(n => String(n.textContent || '').includes('模型清单')),
    null,
    { timeout: 8000 }
  );
  await page.waitForTimeout(200);
  const toasts = await page.evaluate(TOASTS);
  return toasts.join(' | ');
}

console.log('\n[1] 带失败项：行内、展开区、刷新 toast 都要说清原因');
{
  issuesOn = true;
  const { ctx, page, errors } = await openModelsSection();

  // Agent 名不许被列宽截断。真读 scrollWidth/clientWidth，不钉 w-32 这类
  // 实现字面量：以后改档位只要还放得下就照样绿（A246）。
  const names = await page.evaluate(() =>
    [...document.querySelectorAll('[data-catalog-agent]')].map(el => ({
      id: el.getAttribute('data-catalog-agent'),
      text: String(el.textContent || '').trim(),
      title: el.getAttribute('data-tip') || '',
      clipped: el.scrollWidth > el.clientWidth + 1,
    }))
  );
  ok(names.length >= 9, '每行 Agent 名都有可测钩子', `${names.length} 行`);
  const clippedNames = names.filter(n => n.clipped).map(n => `${n.id}:${n.text}`);
  ok(clippedNames.length === 0, '所有 Agent 名在模型清单里完整显示', clippedNames.join(' | '));
  const dsh = names.find(n => n.id === 'deepseek-harness');
  ok(dsh?.text === 'DeepSeek Harness' && dsh.title === 'DeepSeek Harness',
    '最长内置名全文可见且有 title 兜底', JSON.stringify(dsh));
  // 配套肯定式：收窄错误摘要后，失败行的条数列不能被挤没。
  const qoderCountBox = await page.evaluate(() => {
    const el = document.querySelector('[data-catalog-count="qoder"]');
    return el
      ? { w: el.clientWidth, sw: el.scrollWidth, text: String(el.textContent || '').trim() }
      : null;
  });
  ok(!!qoderCountBox && qoderCountBox.w > 0 && qoderCountBox.sw <= qoderCountBox.w + 1,
    '错误行的条数列仍有足够宽度且文字不裁切', JSON.stringify(qoderCountBox));

  const qoderIssue = await page.locator('[data-catalog-issue="qoder"]').first().textContent().catch(() => '');
  const piIssue = await page.locator('[data-catalog-issue="pi"]').first().textContent().catch(() => '');
  const opencodeIssues = await page.locator('[data-catalog-issue="opencode"]').count();
  const qoderCount = await page.locator('[data-catalog-count="qoder"]').first().textContent();

  ok((qoderIssue || '').includes('未找到命令：qodercli'), '缺命令的 Agent 行内显示具体原因', String(qoderIssue).trim());
  ok((piIssue || '').includes('超时') && (piIssue || '').includes('30 秒'), '超时的 Agent 行内显示预算', String(piIssue).trim());
  ok((qoderCount || '').includes('0'), '失败行仍如实显示条数（不是把失败当「尚未枚举」）', String(qoderCount).trim());
  // 否定配肯定：成功的行不许挂假告警，同时上面已有两条肯定式证明钩子不是恒空。
  ok(opencodeIssues === 0, '成功枚举的行没有失败文案（不连带抹黑健康项）');

  await page.locator('[data-catalog-row="qoder"] button').first().click();
  await page.waitForSelector('[data-catalog-detail="qoder"]', { timeout: 5000 });
  const detail = await page.locator('[data-catalog-issue-detail="qoder"]').first().textContent().catch(() => '');
  ok((detail || '').includes('枚举失败') && (detail || '').includes('未找到命令'), '展开区同显失败原因（行内截断也能看全）');

  const before = refreshCalls;
  const toast = await refreshAndToast(page);
  ok(refreshCalls === before + 1, '刷新按钮真的发起 POST（不是假 toast）');
  ok(toast.includes('失败') && toast.includes('qodercli') && toast.includes('超时'), 'toast 同时点名两类失败项', toast.slice(0, 160));
  ok(errors.length === 0, '页面无运行时异常', errors.slice(0, 2).join(' / '));
  await ctx.close();
}

console.log('\n[2] 无失败项：不许显示失败文案，也不许 toast 谎报失败');
{
  issuesOn = false;
  const { ctx, page } = await openModelsSection();
  const anyIssue = await page.locator('[data-catalog-issue]').count();
  ok(anyIssue === 0, '全部成功时没有任何失败行（防止「整块删掉也算绿」）');
  const toast = await refreshAndToast(page);
  ok(toast.includes('模型清单已刷新'), '全成功时 toast 仍报刷新成功');
  ok(!toast.includes('失败'), '全成功时 toast 不谎报失败');
  await ctx.close();
}

console.log(`\n${fail ? '✗' : '✓'} 枚举失败可见性 UI：${pass}/${pass + fail} 通过`);
if (fail) {
  console.log('失败项：' + failures.join(' / '));
  await browser.close();
  server.close();
  process.exit(1);
}
await browser.close();
server.close();
process.exit(0);
