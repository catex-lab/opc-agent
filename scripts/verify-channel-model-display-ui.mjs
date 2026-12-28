/**
 * 模型通道模型名展示 · 浏览器层闸门（2026-12-28）。
 *
 * 守「logo 后面那行模型名」不再出现通道引用乱码，并验证展示设计：
 *   - 通道模型显示**裸模型名** + 小「通道」徽标 + 悬停提示（含通道名）；
 *   - 旧会话的 grok 连字符引用、`m:…:u`、`custom-local:`、JSON 数组引用也全部解码；
 *   - 通道已从列表删掉（不在 configuredModels 里）时仍能结构化解码；
 *   - 自带模型不挂通道徽标，目录里的可读名保持原口径。
 *
 * 全离线：静态服务器托管 dist/ + Playwright 拦 /api/** 喂夹具。需先 npm run build。
 * 运行：node scripts/verify-channel-model-display-ui.mjs
 */
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { extname, join } from 'node:path';
import os from 'node:os';
import { chromium } from 'playwright-core';
import { resolveChromePath } from './lib/chrome.mjs';
import { gotoReady } from './lib/goto-ready.mjs';

const ROOT = process.cwd();
const DIST = join(ROOT, 'dist');
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
};

const CH_ID = 'ch-fae2ae557a07';
const AGENT = {
  id: 'copilot-cli', name: 'GitHub Copilot CLI', vendor: 'GitHub', kind: 'acp', icon: 'copilot',
  color: '#24292e', description: '测试', capabilities: ['chat'],
  status: { availability: 'ready', version: '1.0.0' },
  permissionSupport: { enforced: ['default'] },
};
const MODELS = [{ modelId: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5', description: '自带' }];
const CONFIGURED = [
  {
    id: `opc-${CH_ID}/sensenova-6.8-flash-lite`,
    label: 'sensenova-6.8-flash-lite',
    source: '模型通道 · 商汤 SenseNova',
    agentIds: ['copilot-cli'],
  },
];
const CASES = [
  { raw: `opc-${CH_ID}/sensenova-6.8-flash-lite`, label: 'sensenova-6.8-flash-lite', channel: '1', tag: true, tip: '商汤 SenseNova' },
  { raw: `m:opc-${CH_ID}:sensenova-6.9-flash:u`, label: 'sensenova-6.9-flash', channel: '1', tag: true },
  { raw: `opc-${CH_ID}-glm-5.3`, label: 'glm-5.3', channel: '1', tag: true },
  { raw: `["opc-${CH_ID}","kimi-k3"]`, label: 'kimi-k3', channel: '1', tag: true },
  { raw: 'custom-local:deepseek-v4.1-flash', label: 'deepseek-v4.1-flash', channel: '1', tag: true },
  { raw: 'claude-sonnet-4-5', label: 'Sonnet 4.5', channel: '0', tag: false },
];
const now = Date.now();
const MESSAGES = CASES.flatMap((c, i) => [
  { id: `u${i}`, session_id: 's1', role: 'user', content: `问 ${i}`, created_at: new Date(now + i * 2000 - 60000).toISOString() },
  {
    id: `a${i}`, session_id: 's1', role: 'assistant', content: `回答 ${i} 的正文内容。`, model: c.raw,
    author_agent_id: 'copilot-cli', created_at: new Date(now + i * 2000 - 50000).toISOString(),
    blocks: [{ id: `b${i}`, type: 'text', text: `回答 ${i} 的正文内容。`, state: 'done' }],
  },
]);
const SESSION = {
  id: 's1', title: '展示测试', agent_id: 'copilot-cli', model: `opc-${CH_ID}/sensenova-6.8-flash-lite`,
  kind: 'direct', agent_ids: null, orchestration: null, created_at: new Date(now - 60000).toISOString(),
};

const failures = [];
let total = 0;
function ok(cond, label, detail) {
  total++;
  if (cond) console.log(`  ✓ ${label}${detail ? ` — ${detail}` : ''}`);
  else { console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`); failures.push(label); }
}

if (!existsSync(join(DIST, 'index.html'))) {
  console.log('  ✗ 没有 dist/index.html —— 先跑 npm run build');
  process.exit(1);
}

const server = createServer(async (req, res) => {
  try {
    let p = decodeURIComponent(req.url.split('?')[0]);
    if (p === '/') p = '/index.html';
    let file = join(DIST, p);
    let body;
    try { body = await readFile(file); } catch { file = join(DIST, 'index.html'); body = await readFile(file); }
    res.writeHead(200, { 'Content-Type': MIME[extname(file)] || 'application/octet-stream' });
    res.end(body);
  } catch (e) { res.writeHead(500).end(String(e)); }
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

const browser = await chromium.launch({ executablePath: resolveChromePath(), headless: true });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
const page = await ctx.newPage();
const pageErrors = [];
page.on('pageerror', e => pageErrors.push(String(e)));

await ctx.route('**/api/**', route => {
  const url = route.request().url();
  const json = o => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(o) });
  if (/\/api\/agents\/[^/]+\/models/.test(url)) {
    return json({
      models: MODELS, configured: CONFIGURED, defaultModel: MODELS[0].modelId,
      source: 'catalog', selectable: true,
    });
  }
  if (url.includes('/api/chat')) return route.fulfill({ status: 200, contentType: 'text/event-stream', body: 'data: {"type":"done"}\n' });
  if (/\/api\/agents(\?|$)/.test(url)) return json({ agents: [AGENT] });
  if (/\/api\/sessions\/[^/]+$/.test(url)) return json({ session: SESSION, messages: MESSAGES });
  if (/\/api\/sessions/.test(url)) return json({ sessions: [SESSION] });
  return json({});
});

try {
  await gotoReady(page, `${base}/chat/s1`);
  await page.waitForSelector('[data-msg-header]', { timeout: 20000 });
  await page.waitForFunction(
    n => document.querySelectorAll('[data-msg-model]').length === n,
    CASES.length,
    { timeout: 15000 }
  );

  const snapshot = await page.evaluate(() => {
    const headers = [...document.querySelectorAll('[data-msg-model]')].map(el => ({
      raw: el.getAttribute('data-msg-model'),
      channelFlag: el.getAttribute('data-msg-model-channel'),
      tip: el.getAttribute('data-tip') || '',
      tagCount: el.querySelectorAll('[data-msg-channel-tag]').length,
      text: (el.textContent || '').replace(/^\s*·\s*/, '').replace(/通道\s*$/, ''),
      rect: el.getBoundingClientRect().width,
    }));
    const trigger = document.querySelector('[data-model-trigger]');
    return {
      headers,
      rows: document.querySelectorAll('[data-msg-header]').length,
      bodyText: document.body.innerText,
      triggerText: (trigger?.textContent || '').trim(),
    };
  });

  ok(snapshot.rows === CASES.length && snapshot.headers.length === CASES.length, `页面真打开且 ${CASES.length} 条模型标签全部渲染`, `rows=${snapshot.rows}`);
  ok(!snapshot.bodyText.includes('Something went wrong') && pageErrors.length === 0, '页面无 ErrorBoundary / 运行期报错', pageErrors.join(' | '));

  for (const c of CASES) {
    const got = snapshot.headers.find(h => h.raw === c.raw);
    ok(!!got, `模型标签存在：${c.raw.slice(0, 36)}`);
    if (!got) continue;
    ok(got.text === c.label, `显示裸模型名「${c.label}」（不带引用前缀）`, `实际「${got.text}」`);
    ok(got.channelFlag === c.channel && got.tagCount === (c.tag ? 1 : 0), `通道徽标判定正确（channel=${c.channel}）`, `flag=${got.channelFlag}, tags=${got.tagCount}`);
    ok(!/fae2ae557a07|custom-local|\["|opc ch/.test(got.text), `展示文本无乱码片段`);
    if (c.tip) ok(got.tip.includes(c.tip), '通道提示里带通道名称', got.tip);
  }
  ok(snapshot.triggerText === 'sensenova-6.8-flash-lite', '输入区模型按钮显示通道模型裸名', snapshot.triggerText);

  // 落一张临时截图供人工/复核目检（放系统临时目录，不进仓库）
  const shot = join(os.tmpdir(), 'opc-channel-model-display.png');
  await page.locator('[data-msg-list]').screenshot({ path: shot });
  console.log(`  · 截图：${shot}`);
} catch (e) {
  ok(false, '浏览器流程执行完成（无超时异常）', String(e));
} finally {
  await browser.close();
  server.close();
}

console.log(`\n汇总：${total - failures.length}/${total} 通过`);
if (failures.length) process.exit(1);
console.log('PASS verify:channel-model-display-ui');
