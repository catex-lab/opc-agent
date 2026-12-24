/**
 * 「模型通道」设置分区（API-KEY-CHANNEL-DESIGN-V2 第一期 + 第二期写配置确认）浏览器闸门。
 *
 * 守六件事（真实 dist + Playwright，非静态字符串）：
 *   1. 设置导航里「模型通道」位于「登录配置」与「模型清单」之间，点击可进入；
 *   2. 通道卡片渲染：掩码 Key（不含明文）、逐家同步状态（成功 / 不支持+原因）、
 *      存储状态如实标注；
 *   3. 添加表单：17 家 Agent 卡片，协议不匹配 / 写配置类 / 不支持类实时置灰并写明原因，
 *      切换协议后资格跟着变（chat → anthropic）；
 *   4. 「全部 Agent」默认关，打开后出现风险提示且所有卡片锁定；
 *   5. 工具 Key 独立分区渲染；
 *   6. 浅色 / 深色两套主题都渲染正常、无控制台错误，并各出一张真实渲染图。
 *
 * 运行：node scripts/verify-model-channels-ui.mjs（需先 npm run build）
 */
import { createServer } from 'node:http';
import { readFile, mkdir } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { chromium } from 'playwright-core';
import { resolveChromePath } from './lib/chrome.mjs';

const ROOT = process.cwd();
const DIST = join(ROOT, 'dist');
const OUT = join(ROOT, '.render-check', 'model-channels');
const CHROME = resolveChromePath();

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
};

let pass = 0;
let fail = 0;
const ok = (cond, name, extra = '') => {
  if (cond) { pass++; console.log(`  ✓ ${name}${extra ? `  [${extra}]` : ''}`); }
  else { fail++; console.log(`  ✗ ${name}${extra ? `  [${extra}]` : ''}`); }
};

// ── 夹具 ────────────────────────────────────────────────────────────────
const AGENTS = [{
  id: 'workbuddy', name: 'WorkBuddy', vendor: 'v', kind: 'sdk', icon: 'workbuddy',
  color: '#0EC8A9', description: 'x', capabilities: ['chat'],
  status: { availability: 'ready', version: '1' },
}];
const now = Date.now();
const CHANNELS = [
  {
    id: 'ch-1', name: '商汤通道', preset: 'sensenova', protocols: ['chat'],
    baseUrl: 'https://token.sensenova.cn/v1', maskedKey: 'sk-cha****7890', hasKey: true,
    models: ['sensenova-6.8-flash'], scope: { mode: 'selected', agents: ['workbuddy', 'claude'] },
    createdAt: now - 60000, updatedAt: now,
    effectiveAgents: ['workbuddy'],
    sync: [
      {
        agentId: 'workbuddy', status: 'synced', scope: 'opc-only', via: 'inject',
        note: 'unverified-env', env: ['CODEBUDDY_API_KEY', 'CODEBUDDY_BASE_URL'],
      },
      { agentId: 'claude', status: 'unsupported', reason: 'protocol-mismatch' },
    ],
  },
];
const TOOL_KEYS = [{
  id: 'tk-1', name: 'Gemini 生图', envName: 'GEMINI_API_KEY',
  maskedKey: 'sk-too****5678', hasKey: true,
  scope: { mode: 'selected', agents: ['qwen'] },
  createdAt: now - 30000, updatedAt: now,
}];
const STORE = {
  channels: CHANNELS,
  toolKeys: TOOL_KEYS,
  storage: { mode: 'encrypted', encrypted: true, backend: 'test', reason: null, migrationError: null },
};

// ── 静态服务 ────────────────────────────────────────────────────────────
const server = createServer(async (req, res) => {
  const url = (req.url || '/').split('?')[0];
  let file = join(DIST, url === '/' ? 'index.html' : url);
  let body;
  try { body = await readFile(file); }
  catch { file = join(DIST, 'index.html'); body = await readFile(file); }
  res.writeHead(200, { 'Content-Type': MIME[extname(file)] || 'application/octet-stream' });
  res.end(body);
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
await mkdir(OUT, { recursive: true });

const browser = await chromium.launch({ executablePath: CHROME, headless: true });

async function newPage({ dark = false } = {}) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
  await ctx.addInitScript(d => {
    try { localStorage.setItem('theme', d ? 'dark' : 'light'); } catch { /* 存储被禁 */ }
  }, dark);
  const calls = [];
  await ctx.route('**/api/**', async route => {
    const url = route.request().url();
    const method = route.request().method();
    const postData = route.request().postData() || '';
    calls.push({ url, method, postData });
    const json = o => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(o) });
    if (/\/api\/model-channels\/write-plan\/confirm$/.test(url)) return json({ channel: { id: 'ch-new' } });
    if (/\/api\/model-channels\/write-plan$/.test(url) && method === 'POST') {
      return json({
        channelId: '', refEnvName: 'OPC_CHANNEL_KEY_<保存后生成>',
        targets: [{
          agentId: 'opencode', protocol: 'chat', format: 'jsonc',
          file: 'C:\\sandbox\\opencode.jsonc', exists: false,
          refEnvName: 'OPC_CHANNEL_KEY_<保存后生成>',
        }],
      });
    }
    if (/\/api\/model-channels(\?|$)/.test(url)) return method === 'GET' ? json(STORE) : json({ channel: { id: 'ch-new' } });
    if (/\/api\/agents(\/probe)?(\?|$)/.test(url)) return json({ agents: AGENTS });
    if (/\/api\/models/.test(url)) return json({ models: [{ modelId: 'm', name: 'Sonnet 4.5' }] });
    if (/\/api\/check-login/.test(url)) return json({ isLoggedIn: false, envConfigured: false, cliConfigured: false });
    if (/\/api\/user-profile/.test(url)) return json({ nickname: '', avatar: '' });
    if (/\/api\/sessions/.test(url)) return json({ sessions: [] });
    return json({});
  });
  const page = await ctx.newPage();
  const errors = [];
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', e => errors.push(String(e)));
  return { ctx, page, errors, calls };
}

const shots = {};

// ── [1] 浅色：导航位置 / 通道卡片 / 同步状态 / 工具 Key ──────────────────
{
  console.log('\n[1] 浅色：导航位置 + 通道卡片 + 逐家同步状态 + 工具 Key');
  const { ctx, page, errors } = await newPage({ dark: false });
  await page.goto(base + '/settings?section=channel', { waitUntil: 'networkidle' });
  await page.waitForTimeout(1400);

  const nav = await page.evaluate(() =>
    [...document.querySelectorAll('[data-settings-section]')].map(el => ({
      key: el.getAttribute('data-settings-section') || '',
      label: (el.querySelector('span')?.textContent || el.textContent || '').trim(),
      active: el.getAttribute('aria-current') === 'page',
    }))
  );
  // 方案 B（2026-12-23）：登录配置/模型通道/模型清单三合一为「模型与连接」，
  // 通道内容在其中的「API 通道」分段。导航只剩 connection 一项；深链
  // ?section=channel 兼容映射到该分段，内层 data-settings-panel="channel" 仍在。
  const iConn = nav.findIndex(n => n.key === 'connection' || n.label === '模型与连接');
  ok(iConn >= 0, '导航：「模型与连接」分区存在', nav.map(n => n.label).join(' | '));
  ok(nav[iConn]?.active === true, '导航：「模型与连接」处于选中态');
  const tabs = await page.evaluate(() => ({
    bar: !!document.querySelector('[data-connection-tabs]'),
    active: document.querySelector('[data-connection-tab][aria-selected="true"]')?.getAttribute('data-connection-tab') || '',
    labels: [...document.querySelectorAll('[data-connection-tab]')].map(b => (b.textContent || '').trim()),
  }));
  ok(tabs.bar && tabs.active === 'channel', '分段条存在且深链落在「API 通道」分段', `active=${tabs.active}`);
  ok(tabs.labels.length === 3, '分段条三段齐全（官方登录 / API 通道 / 模型目录）', tabs.labels.join(' | '));

  const pageInfo = await page.evaluate(() => {
    const root = document.querySelector('[data-model-channels]');
    const card = document.querySelector('[data-channel-card="ch-1"]');
    const storage = document.querySelector('[data-channel-storage]');
    const sync = [...document.querySelectorAll('[data-channel-sync-agent]')].map(el => ({
      agent: el.getAttribute('data-channel-sync-agent'),
      status: el.getAttribute('data-sync-status'),
      text: (el.textContent || '').trim(),
    }));
    const badges = [...document.querySelectorAll('.tc-channel-badge')].map(el => ({
      cls: el.className,
      color: getComputedStyle(el).color,
      bg: getComputedStyle(el).backgroundColor,
    }));
    return {
      hasRoot: !!root,
      cardText: card ? (card.textContent || '') : '',
      storage: storage ? { mode: storage.getAttribute('data-channel-storage'), text: (storage.textContent || '').trim() } : null,
      sync,
      badges,
      toolCard: (document.querySelector('[data-tool-key-card="tk-1"]')?.textContent || ''),
      formOpen: !!document.querySelector('[data-channel-form]'),
    };
  });

  ok(pageInfo.hasRoot, '页面：模型通道分区已渲染');
  ok(pageInfo.cardText.includes('商汤通道'), '通道卡片：显示名称');
  ok(pageInfo.cardText.includes('sk-cha****7890'), '通道卡片：只显示掩码 Key');
  ok(!pageInfo.cardText.includes('sk-channel-secret'), '通道卡片：不出现明文 Key');
  ok(pageInfo.cardText.includes('https://token.sensenova.cn/v1'), '通道卡片：显示接口地址');
  ok(pageInfo.cardText.includes('sensenova-6.8-flash'), '通道卡片：显示模型名');
  ok(pageInfo.storage?.mode === 'encrypted', '存储状态：锚点标注 encrypted', pageInfo.storage?.mode || 'missing');
  ok(/加密存储/.test(pageInfo.storage?.text || ''), '存储状态：文案说明已加密存储');

  const wbSync = pageInfo.sync.find(s => s.agent === 'workbuddy');
  const claudeSync = pageInfo.sync.find(s => s.agent === 'claude');
  ok(wbSync?.status === 'synced', '同步状态：WorkBuddy 显示为已同步', wbSync?.status || 'missing');
  ok(/仅 OPC 内/.test(wbSync?.text || '') && /官方口径未核实/.test(wbSync?.text || ''),
    '同步状态：WorkBuddy 明说仅 OPC 内 + 官方口径未核实', wbSync?.text || '');
  ok(claudeSync?.status === 'unsupported', '同步状态：协议不匹配的 Claude 显示为未同步', claudeSync?.status || 'missing');
  ok(/未同步/.test(claudeSync?.text || '') && /Anthropic/.test(claudeSync?.text || ''),
    '同步状态：未同步写明原因（需要 Anthropic 协议）', claudeSync?.text || '');
  ok(pageInfo.toolCard.includes('GEMINI_API_KEY') && pageInfo.toolCard.includes('sk-too****5678'),
    '工具 Key：独立卡片显示变量名与掩码');
  ok(!pageInfo.formOpen, '默认态：表单未展开');

  // 徽标颜色来自令牌（浅色下成功绿与警示橙可区分，不是同一个写死色）
  const okBadge = pageInfo.badges.find(b => /--ok/.test(b.cls));
  const warnBadge = pageInfo.badges.find(b => /--warn/.test(b.cls));
  ok(!!okBadge && !!warnBadge && okBadge.color !== warnBadge.color,
    '令牌：成功徽标与警示徽标颜色不同（走语义令牌）', `${okBadge?.color} vs ${warnBadge?.color}`);

  await page.screenshot({ path: join(OUT, 'channel-page-light.png') });
  shots.light = { okColor: okBadge?.color, bg: await page.evaluate(() => getComputedStyle(document.body).backgroundColor) };
  ok(errors.length === 0, '浅色：无控制台错误', errors.slice(0, 2).join(' | ') || 'clean');
  await ctx.close();
}

// ── [2] 添加表单：17 家资格、协议切换实时置灰、全部开关 ──────────────────
{
  console.log('\n[2] 添加表单：17 家作用域勾选 + 协议筛选 + 全部 Agent 开关');
  const { ctx, page, errors } = await newPage({ dark: false });
  await page.goto(base + '/settings?section=channel', { waitUntil: 'networkidle' });
  await page.waitForTimeout(1200);

  await page.locator('[data-channel-add]').click();
  await page.waitForTimeout(500);

  const form = await page.evaluate(() => {
    const cards = [...document.querySelectorAll('[data-channel-agent]')].map(el => ({
      id: el.getAttribute('data-channel-agent'),
      disabled: el.getAttribute('data-disabled'),
      selected: el.getAttribute('data-selected'),
      reason: el.querySelector('[data-channel-reason]')?.textContent?.trim() || '',
      text: (el.textContent || '').trim(),
    }));
    const sel = document.querySelector('[data-channel-scope-all] input[type="checkbox"], [data-channel-scope-all]');
    return {
      cards,
      hasForm: !!document.querySelector('[data-channel-form]'),
      warn: !!document.querySelector('[data-channel-scope-warn]'),
      scopeAllChecked: sel ? (sel.checked ?? sel.getAttribute('aria-checked')) : null,
      saveDisabled: document.querySelector('[data-channel-save]')?.disabled ?? null,
    };
  });

  ok(form.hasForm, '表单：点「添加通道」后展开');
  ok(form.cards.length === 21, '表单：作用域列出 21 家 Agent', String(form.cards.length));
  const byId = Object.fromEntries(form.cards.map(c => [c.id, c]));
  ok(byId.workbuddy?.disabled === '0', '默认 chat 协议：WorkBuddy 可勾选');
  ok(byId.qwen?.disabled === '0', '默认 chat 协议：Qwen Code 可勾选');
  ok(byId.claude?.disabled === '1' && /Anthropic/.test(byId.claude?.reason || ''),
    '默认 chat 协议：Claude Code 置灰并写明需要 Anthropic 协议', byId.claude?.reason || '');
  ok(byId.codex?.disabled === '1' && /Responses/.test(byId.codex?.reason || ''),
    '默认 chat 协议：Codex 置灰并写明需要 Responses 协议', byId.codex?.reason || '');
  ok(byId.opencode?.disabled === '0' && /写配置/.test(byId.opencode?.text || ''),
    '第二期：chat 协议下 OpenCode 可勾选并标明写配置', byId.opencode?.text || '');
  ok(byId.antigravity?.disabled === '1' && /Gemini/.test(byId.antigravity?.reason || ''),
    'Antigravity：置灰并写明只认 Gemini 格式', byId.antigravity?.reason || '');
  ok(byId.cursor?.disabled === '1' && /自家设置/.test(byId.cursor?.reason || ''),
    'Cursor CLI：置灰并写明去自家设置', byId.cursor?.reason || '');
  ok(byId.qoder?.disabled === '1' && /向导/.test(byId.qoder?.reason || ''),
    'Qoder：置灰并写明去自家向导', byId.qoder?.reason || '');
  ok(byId['devin-cli']?.disabled === '1' && /托管/.test(byId['devin-cli']?.reason || ''),
    'Devin CLI：置灰并写明模型全托管', byId['devin-cli']?.reason || '');
  // 2026-12-24 四家 ACP 新入表：默认 chat 下三家可勾、MiniMax（仅 anthropic）置灰
  for (const id of ['copilot-cli', 'codebuddy-code', 'mimo-code']) {
    ok(byId[id]?.disabled === '0', `新增四家：${id} 在默认 chat 协议下可勾选`, JSON.stringify(byId[id]));
  }
  ok(byId['minimax-code']?.disabled === '1' && /Anthropic/.test(byId['minimax-code']?.reason || ''),
    '新增四家：minimax-code 默认 chat 下因协议不匹配置灰写明 Anthropic', byId['minimax-code']?.reason || '');
  ok(form.warn === false, '「全部 Agent」默认关（无风险横幅）');

  // 空表单点保存：不静默提交，明确报错且表单保持打开
  await page.locator('[data-channel-save]').click();
  await page.waitForTimeout(300);
  const emptySave = await page.evaluate(() => ({
    error: (document.querySelector('[data-channel-error]')?.textContent || '').trim(),
    stillOpen: !!document.querySelector('[data-channel-form]'),
  }));
  ok(/通道名称/.test(emptySave.error), '空表单保存：明确提示缺通道名称', emptySave.error || '无提示');
  ok(emptySave.stillOpen, '空表单保存：表单保持打开（不误关）');

  // 切换协议：勾上 anthropic → Claude 变可勾；取消 chat → WorkBuddy 变置灰
  await page.locator('[data-channel-protocol-toggle="anthropic"]').click();
  await page.waitForTimeout(300);
  const afterAdd = await page.evaluate(() =>
    [...document.querySelectorAll('[data-channel-agent]')].map(el => ({
      id: el.getAttribute('data-channel-agent'),
      disabled: el.getAttribute('data-disabled'),
      reason: el.querySelector('[data-channel-reason]')?.textContent?.trim() || '',
    }))
  );
  const claudeAfter = afterAdd.find(c => c.id === 'claude');
  ok(claudeAfter?.disabled === '0', '协议切换：加上 Anthropic 后 Claude Code 可勾选');

  await page.locator('[data-channel-protocol-toggle="chat"]').click();
  await page.waitForTimeout(300);
  const afterRemoveChat = await page.evaluate(() =>
    [...document.querySelectorAll('[data-channel-agent]')].map(el => ({
      id: el.getAttribute('data-channel-agent'),
      disabled: el.getAttribute('data-disabled'),
      reason: el.querySelector('[data-channel-reason]')?.textContent?.trim() || '',
    }))
  );
  const wbAfter = afterRemoveChat.find(c => c.id === 'workbuddy');
  ok(wbAfter?.disabled === '1' && /Chat Completions/.test(wbAfter?.reason || ''),
    '协议切换：取消 chat 后 WorkBuddy 变置灰并写明原因', wbAfter?.reason || '');

  // 全部 Agent 开关：打开先出警示，且卡片全锁
  const sw = page.locator('[data-channel-scope-all]').first();
  await sw.click();
  await page.waitForTimeout(400);
  const allOn = await page.evaluate(() => ({
    warn: !!document.querySelector('[data-channel-scope-warn]'),
    warnText: (document.querySelector('[data-channel-scope-warn]')?.textContent || '').trim(),
    locked: [...document.querySelectorAll('[data-channel-agent]')].every(el => el.getAttribute('data-disabled') === '1'),
  }));
  ok(allOn.warn && /记在它头上|账/.test(allOn.warnText), '「全部 Agent」：打开后出现风险提示', allOn.warnText.slice(0, 30));
  ok(allOn.locked, '「全部 Agent」：打开后 17 家卡片全部锁定（不再逐个勾）');

  await page.screenshot({ path: join(OUT, 'channel-form-light.png') });
  ok(errors.length === 0, '表单：无控制台错误', errors.slice(0, 2).join(' | ') || 'clean');
  await ctx.close();
}

// ── [3] 深色：同一套令牌跟着主题走 ────────────────────────────────────
{
  console.log('\n[3] 深色：页面正常渲染且配色随主题切换');
  const { ctx, page, errors } = await newPage({ dark: true });
  await page.goto(base + '/settings?section=channel', { waitUntil: 'networkidle' });
  await page.waitForTimeout(1400);

  const info = await page.evaluate(() => {
    const card = document.querySelector('[data-channel-card="ch-1"]');
    const badge = document.querySelector('.tc-channel-badge--ok');
    const agent = document.querySelector('[data-channel-agent]');
    const bodyBg = getComputedStyle(document.body).backgroundColor;
    // 把 --td-success-color 交给浏览器解析成 rgb(...)，与徽标计算色同口径比对
    const probe = document.createElement('div');
    probe.style.color = 'var(--td-success-color)';
    probe.style.position = 'absolute';
    probe.style.opacity = '0';
    document.body.appendChild(probe);
    const successToken = getComputedStyle(probe).color;
    probe.remove();
    return {
      cardText: card ? (card.textContent || '') : '',
      badgeColor: badge ? getComputedStyle(badge).color : null,
      badgeBg: badge ? getComputedStyle(badge).backgroundColor : null,
      cardBg: card ? getComputedStyle(card).backgroundColor : null,
      bodyBg,
      successToken,
      agentVisible: !!agent,
    };
  });
  ok(info.cardText.includes('商汤通道'), '深色：通道卡片正常渲染');
  ok(!!info.badgeColor && !!info.badgeBg, '深色：状态徽标有前景与底色（不是透明）');
  ok(info.bodyBg !== shots.light.bg, '深色：主题真的切换了（body 背景与浅色不同）', `${info.bodyBg} vs ${shots.light.bg}`);
  ok(info.badgeColor === info.successToken, '深色：成功徽标前景 === --td-success-color 令牌解析值（不是写死色）',
    `${info.badgeColor} vs ${info.successToken}`);
  ok(info.badgeColor === shots.light.okColor, '双主题：成功徽标前景一致（同一语义令牌值，不随主题漂移）',
    `${info.badgeColor} vs ${shots.light.okColor}`);

  await page.screenshot({ path: join(OUT, 'channel-page-dark.png') });
  ok(errors.length === 0, '深色：无控制台错误', errors.slice(0, 2).join(' | ') || 'clean');
  await ctx.close();
}

// ── [4] 深色表单一张（留档）──────────────────────────────────────────
{
  const { ctx, page } = await newPage({ dark: true });
  await page.goto(base + '/settings?section=channel', { waitUntil: 'networkidle' });
  await page.waitForTimeout(1200);
  await page.locator('[data-channel-add]').click();
  await page.waitForTimeout(500);
  await page.screenshot({ path: join(OUT, 'channel-form-dark.png') });
  await ctx.close();
}

// ── [5] 第二期：写配置授权确认面板 ──────────────────────────────────────
{
  console.log('\n[5] 写配置授权：保存前确认面板 + 确认后才提交授权');
  const { ctx, page, errors, calls } = await newPage({ dark: false });
  await page.goto(base + '/settings?section=channel', { waitUntil: 'networkidle' });
  await page.waitForTimeout(1000);
  await page.locator('[data-channel-add]').click();
  await page.locator('[data-channel-name] input').first().fill('沙箱通道');
  await page.locator('[data-channel-base-url] input').first().fill('https://sandbox.example.com/v1');
  await page.locator('[data-channel-api-key] input').first().fill('sk-sandbox-ui-only-1234567890'); // secret-scan:ignore 浏览器夹具假 Key，不是真实凭据
  await page.locator('[data-channel-manual-model] input').first().fill('sandbox-model');
  await page.locator('[data-channel-add-model]').click();
  await page.locator('[data-channel-agent="opencode"] .t-checkbox').first().click();

  await page.locator('[data-channel-save]').click();
  await page.waitForTimeout(500);
  const confirmPanel = await page.evaluate(() => {
    const panel = document.querySelector('[data-channel-write-confirm]');
    return {
      visible: !!panel,
      text: panel ? (panel.textContent || '') : '',
      targets: [...document.querySelectorAll('[data-channel-write-target]')].map(el => el.getAttribute('data-channel-write-target')),
      modalOpen: !!panel && !!document.querySelector('[data-channel-form]'),
    };
  });
  ok(confirmPanel.visible, '写配置：点保存后先出现授权确认面板');
  ok(confirmPanel.targets.includes('opencode'), '写配置：逐家列出将写文件的 Agent', confirmPanel.targets.join(','));
  ok(/opencode\.jsonc/.test(confirmPanel.text) && /OPC_CHANNEL_KEY_/.test(confirmPanel.text),
    '写配置：面板写明目标文件与变量名引用', confirmPanel.text.slice(0, 90));
  ok(!calls.some(c => /\/write-plan\/confirm$/.test(c.url)), '授权：未点确认前没有提交写入端点');
  await page.screenshot({ path: join(OUT, 'channel-write-confirm-light.png') });

  await page.locator('[data-channel-write-confirm] button').first().click();
  await page.waitForTimeout(250);
  ok(!(await page.locator('[data-channel-write-confirm]').count()), '写配置：取消后面板关闭（不写任何文件）');

  await page.locator('[data-channel-save]').click();
  await page.waitForTimeout(400);
  await page.locator('[data-channel-write-confirm-save]').click();
  await page.waitForTimeout(500);
  const confirmCall = calls.find(c => /\/write-plan\/confirm$/.test(c.url));
  ok(Boolean(confirmCall), '授权：确认后才提交写入端点');
  ok(Boolean(confirmCall && /"authorizeWriteFiles":true/.test(confirmCall.postData)), '授权：请求体带显式授权标志');
  ok(Boolean(confirmCall && /"opencode"/.test(confirmCall.postData)), '授权：请求体列出写入目标 opencode');
  ok(errors.length === 0, '写配置：无控制台错误', errors.slice(0, 2).join(' | ') || 'clean');
  await ctx.close();
}

// ── [6] 第二期：「全部 Agent」作用域也必须弹写配置授权确认 ────────────────
// 回归守卫：scope.mode='all' 时 scope.agents 为空数组，旧实现按 scope.agents
// 过滤写目标 ⇒ 算出空列表 ⇒ 不弹面板、不传授权标志，写配置类一家都没写。
{
  console.log('\n[6] 全部 Agent：写配置类仍触发授权确认面板并带全部写目标');
  const { ctx, page, errors, calls } = await newPage({ dark: false });
  await page.goto(base + '/settings?section=channel', { waitUntil: 'networkidle' });
  await page.waitForTimeout(1000);
  await page.locator('[data-channel-add]').click();
  await page.locator('[data-channel-name] input').first().fill('全量通道');
  await page.locator('[data-channel-base-url] input').first().fill('https://sandbox.example.com/v1');
  await page.locator('[data-channel-api-key] input').first().fill('sk-sandbox-ui-only-1234567890'); // secret-scan:ignore 浏览器夹具假 Key，不是真实凭据
  await page.locator('[data-channel-manual-model] input').first().fill('sandbox-model');
  await page.locator('[data-channel-add-model]').click();
  await page.locator('[data-channel-scope-all]').first().click();
  await page.waitForTimeout(300);

  await page.locator('[data-channel-save]').click();
  await page.waitForTimeout(500);
  const allPanel = await page.evaluate(() => ({
    visible: !!document.querySelector('[data-channel-write-confirm]'),
    text: (document.querySelector('[data-channel-write-confirm]')?.textContent || ''),
  }));
  ok(allPanel.visible, '全部 Agent：点保存后出现写配置授权确认面板');
  ok(!calls.some(c => /\/write-plan\/confirm$/.test(c.url)), '全部 Agent：未确认前没有提交写入端点');
  if (allPanel.visible) {
    await page.locator('[data-channel-write-confirm-save]').click();
    await page.waitForTimeout(500);
  }
  const allConfirm = calls.find(c => /\/write-plan\/confirm$/.test(c.url));
  ok(Boolean(allConfirm), '全部 Agent：确认后才提交写入端点');
  ok(Boolean(allConfirm && /"authorizeWriteFiles":true/.test(allConfirm.postData)), '全部 Agent：请求体带显式授权标志');
  let allTargets = [];
  try { allTargets = JSON.parse(allConfirm?.postData || '{}').writeTargets || []; } catch { /* 非法 JSON 由下一断言暴露 */ }
  ok(['opencode', 'qwen', 'grok'].every(id => allTargets.includes(id)),
    '全部 Agent：writeTargets 覆盖全部写配置类目标（含 qwen / grok）', allTargets.join(','));
  ok(errors.length === 0, '全部 Agent：无控制台错误', errors.slice(0, 2).join(' | ') || 'clean');
  await ctx.close();
}

await browser.close();
server.close();

console.log(`\n模型通道界面断言：${pass}/${pass + fail} 通过`);
if (fail > 0) {
  console.log('✗ 存在失败项');
  process.exit(1);
}
console.log(`✓ 渲染图已写入 ${OUT}`);
