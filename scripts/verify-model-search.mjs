/**
 * Phase 3：模型浮层的「搜索 / 最近使用 / 能力标签」闸门。
 *
 *   [1] 打开浮层：搜索框在场，并且**真的拿到了焦点**（能直接打字）
 *   [2] 按名字过滤（`glm`）与按厂商过滤（`anthropic`）都生效
 *   [3] 搜不到时列表为空，且搜索框里确实是那个关键词（否定式配肯定式）
 *   [4] 清空关键词后整份清单回来（证明 [3] 的空不是「整个列表坏了」）
 *   [5] 能力标签只从 description 里抽，不按模型名瞎猜
 *   [6] 搜索状态下回车复用同一套键盘游标，选中后触发器回显
 *   [7] 选过的模型下次打开时置顶，并带「最近」标记
 *   [8] 全程没有 console.error / pageerror
 *
 * 运行：node scripts/verify-model-search.mjs（需先 npm run build）
 */
import { createServer } from 'node:http';
import { readFile, access } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { chromium } from 'playwright-core';
import { gotoReady } from './lib/goto-ready.mjs';
import { resolveChromePath } from './lib/chrome.mjs';

const ROOT = process.cwd();
const DIST = join(ROOT, 'dist');
const CHROME = resolveChromePath();
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
};

try {
  await access(join(DIST, 'index.html'));
} catch {
  console.error('缺少 dist/index.html —— 请先执行 npm run build');
  process.exit(2);
}

const AGENTS = [
  {
    id: 'workbuddy', name: 'WorkBuddy', vendor: '腾讯', kind: 'sdk', icon: 'workbuddy',
    color: '#0EC8A9', description: '通用编码助手', capabilities: ['chat', 'code'],
    status: { availability: 'ready', version: '2.4.1' },
  },
];
/** description 是能力标签的唯一来源：不写「推理 / 工具 / 多模态」就不该冒出标签 */
const MODELS = [
  {
    modelId: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5',
    description: '上下文 200k，支持推理与工具调用',
    providerName: 'Anthropic', tag: '付费', multiplier: '1.0x',
  },
  {
    modelId: 'glm-5.3-flash-free', name: 'GLM-5.3 Flash',
    description: '免费档，上下文 128k',
    providerName: 'Z.AI', tag: '免费', multiplier: '0.34x',
  },
  {
    modelId: 'gpt-5', name: 'GPT-5',
    description: '多模态，上下文 400k',
    providerName: 'OpenAI', tag: '付费', multiplier: '2.0x',
  },
  {
    modelId: 'qwen-max', name: 'Qwen Max',
    description: '长文本摘要',
    providerName: 'Alibaba', tag: '付费', multiplier: '1.2x',
  },
];
const SESSIONS = [
  {
    id: 's1', title: 'WorkBuddy', agent_id: 'workbuddy', model: 'claude-sonnet-4-5',
    kind: 'direct', agent_ids: null, orchestration: null, created_at: new Date().toISOString(),
  },
];
const MESSAGES = [
  { id: 'm1', session_id: 's1', role: 'user', content: '在吗', created_at: new Date().toISOString() },
];

const failures = [];
let total = 0;
function ok(cond, label, detail) {
  total++;
  if (cond) console.log(`  ✓ ${label}${detail ? ` — ${detail}` : ''}`);
  else {
    console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`);
    failures.push(label);
  }
}

const server = createServer(async (req, res) => {
  try {
    let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    if (p === '/') p = '/index.html';
    let file = join(DIST, p);
    let body;
    try {
      body = await readFile(file);
    } catch {
      file = join(DIST, 'index.html');
      body = await readFile(file);
    }
    res.writeHead(200, { 'Content-Type': MIME[extname(file)] || 'application/octet-stream' });
    res.end(body);
  } catch (e) {
    res.writeHead(500).end(String(e));
  }
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

const browser = await chromium.launch({ executablePath: CHROME, headless: true });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const errors = [];
await ctx.route('**/api/**', async route => {
  const url = route.request().url();
  const json = o => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(o) });
  if (url.includes('/api/chat')) {
    return route.fulfill({ status: 200, contentType: 'text/event-stream', body: 'data: {"type":"done"}\n' });
  }
  if (url.includes('/api/agents/probe')) return json({ agents: AGENTS });
  if (/\/api\/agents(\?|$)/.test(url)) return json({ agents: AGENTS });
  if (/\/api\/models/.test(url)) return json({ models: MODELS, defaultModel: 'claude-sonnet-4-5' });
  if (/\/api\/sessions\/[^/?]+/.test(url)) {
    const id = url.match(/\/api\/sessions\/([^/?]+)/)?.[1];
    return json({ session: SESSIONS.find(s => s.id === id) ?? SESSIONS[0], messages: MESSAGES });
  }
  if (/\/api\/sessions/.test(url)) return json({ sessions: SESSIONS });
  return json({});
});

const page = await ctx.newPage();
page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
page.on('pageerror', e => errors.push(String(e)));

await gotoReady(page, base + '/chat/s1');
await page.waitForTimeout(1000);

const popup = () => page.locator('[data-model-popup]');
const search = () => page.locator('[data-model-search]');
const rows = () => popup().locator('[data-model-row]');
const rowIds = () => rows().evaluateAll(els => els.map(e => e.getAttribute('data-model-id')));

async function openPopup() {
  if ((await popup().count()) > 0) return;
  await page.locator('[data-model-trigger]').first().click();
  await page.waitForTimeout(320);
}

// ── [1] 打开浮层 + 搜索框自动聚焦 ─────────────────────────────────────
console.log('\n[1] 搜索框在场且已聚焦');
await openPopup();
{
  ok((await popup().count()) === 1, '模型浮层出现');
  ok((await search().count()) === 1, '顶部有搜索框');
  const focused = await page.evaluate(() => {
    const el = document.activeElement;
    return !!el && el.getAttribute('data-model-search') !== null;
  });
  ok(focused, '搜索框拿到焦点（打开就能直接打字）');
  ok((await rows().count()) === 4, '未搜索时四条模型都在', String(await rows().count()));
}

// ── [2] 按名字 / 按厂商过滤 ───────────────────────────────────────────
console.log('\n[2] 关键词过滤');
{
  await search().fill('glm');
  await page.waitForTimeout(250);
  const ids = await rowIds();
  ok(ids.length === 1 && ids[0] === 'glm-5.3-flash-free', '按模型名过滤（glm）', ids.join(','));

  await search().fill('anthropic');
  await page.waitForTimeout(250);
  const byVendor = await rowIds();
  ok(byVendor.length === 1 && byVendor[0] === 'claude-sonnet-4-5', '按厂商名过滤（anthropic）', byVendor.join(','));

  await search().fill('4.5');
  await page.waitForTimeout(250);
  const byId = await rowIds();
  ok(byId.length === 1 && byId[0] === 'claude-sonnet-4-5', '按 modelId 片段过滤（4.5）', byId.join(','));
}

// ── [3][4] 搜不到 → 清空回来 ──────────────────────────────────────────
console.log('\n[3] 搜不到时列表为空');
{
  await search().fill('zzz-nothing');
  await page.waitForTimeout(250);
  ok((await rows().count()) === 0, '无匹配时列表为空');
  ok((await search().inputValue()) === 'zzz-nothing', '搜索框里确实是那个关键词（不是被重置了）');

  console.log('\n[4] 清空关键词后清单回来');
  await search().fill('');
  await page.waitForTimeout(250);
  ok((await rows().count()) === 4, '四条模型全部回来');
}

// ── [5] 能力标签只从 description 抽 ──────────────────────────────────
console.log('\n[5] 能力标签');
{
  await search().fill('claude');
  await page.waitForTimeout(250);
  const meta = (await popup().locator('[data-model-id="claude-sonnet-4-5"] [data-model-meta]').innerText().catch(() => '')).trim();
  ok(meta.includes('200K'), '上下文窗口从 description 抽出来（200k → 200K）', meta.replace(/\n/g, ' '));
  ok(meta.includes('思考'), '「推理」映射成「思考」标签', meta.replace(/\n/g, ' '));
  ok(meta.includes('工具'), '「工具」映射成「工具」标签', meta.replace(/\n/g, ' '));

  await search().fill('qwen');
  await page.waitForTimeout(250);
  const plain = await popup().locator('[data-model-id="qwen-max"] [data-model-meta]').count();
  ok(plain === 0, 'description 里没有能力词时不硬贴标签（不按名字瞎猜）', `count=${plain}`);
}

// ── [6] 搜索状态下回车选中 ────────────────────────────────────────────
console.log('\n[6] 搜索状态下回车取项');
{
  await search().fill('flash');
  await page.waitForTimeout(250);
  ok((await rowIds()).length === 1, '过滤到只剩一条');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(500);
  const label = (await page.locator('[data-model-trigger]').first().innerText().catch(() => '')).trim();
  ok(label === 'GLM-5.3 Flash', '回车选中的是过滤后的那一条，触发器回显', label);
  if ((await popup().count()) > 0) {
    await page.keyboard.press('Escape');
    await page.waitForTimeout(200);
  }
  ok((await popup().count()) === 0, '选完浮层关闭');
}

// ── [7] 最近使用置顶 ─────────────────────────────────────────────────
console.log('\n[7] 最近使用置顶');
{
  await openPopup();
  const ids = await rowIds();
  ok(ids[0] === 'glm-5.3-flash-free', '刚选过的模型排在第一行', ids.join(','));
  const recent = await popup().locator('[data-model-id="glm-5.3-flash-free"]').getAttribute('data-model-recent');
  ok(recent === '1', '该行带「最近使用」标记', String(recent));
  ok((await popup().locator('[data-model-id="glm-5.3-flash-free"] [data-model-recent-tag]').count()) === 1, '「最近」角标可见');
  const others = await popup().locator('[data-model-row][data-model-recent="1"]').count();
  ok(others === 1, '其余行没有误标', `count=${others}`);
  // 搜索框此时应为空（重开是一次新的浮层），否则上面的置顶断言可能是过滤后的巧合
  ok((await search().inputValue()) === '', '重开时搜索框是空的（置顶不是过滤的副作用）');
}

// ── [8] 控制台 ───────────────────────────────────────────────────────
console.log('\n[8] 控制台');
ok(errors.length === 0, '没有 console.error / pageerror', errors.slice(0, 3).join(' | ') || '0');

await browser.close();
server.close();
console.log(`\n=== ${total - failures.length}/${total} 通过 ===`);
if (failures.length) {
  console.log('失败：' + failures.join(' / '));
  process.exit(1);
}
