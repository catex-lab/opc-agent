/**
 * 群聊成员 chip 的在线状态点（2026-12-01）。
 *
 * ## 守的是什么
 *
 * 用户原话：「群聊里红框位置的 agent，如果 agent 在线显示绿色状态点，
 * 如果不在线则显示灰色状态点」。
 *
 * 那颗点**原来表达的是「是否已 @」**（`used ? brand : placeholder`），
 * 与 chip 的底色、文字色说的是同一件事 —— 三处重复，而「这个 Agent 现在
 * 能不能干活」这个更重要的信息反而没地方放。所以这次改的是**语义**，
 * 不是加一个装饰：
 *
 *   在线（`availability === 'ready'`）→ 绿色实心点
 *   其余（未登录 / 未安装 / 未探测…）→ 灰色空心点
 *   「已 @」仍由 chip 底色 + `aria-pressed` 表达，与点无关
 *
 * ## 为什么这条闸门必须存在（而不是顺手改改）
 *
 * 「点变绿了」这种断言太弱：把老代码的 `placeholder` 换成绿色常量也能过，
 * 而语义仍然是「是否已 @」。真正会咬人的是**解耦**：
 *
 *   - 点一下 chip（= 已 @），底色必须变（旧能力没丢）；
 *   - 同一时刻**点的颜色必须不变**（新语义没被旧逻辑污染）。
 *
 * 老实现在第二条上精确变红（点会从 placeholder 跳到 brand），这是本闸门
 * 的反向探针依据。只写「点在线成员后点是绿的」会两边都绿，等于没测。
 *
 * ## 假绿陷阱（写在这里防止后人改回去）
 *
 * 1. **不能只读 data 属性**。`data-mention-presence` 是我们自己写的，
 *    写成常量 `'online'` 也绿。颜色与形状必须从 computed style 读。
 * 2. **令牌值必须现读**，不能写死 `rgb(0, 168, 112)` —— 暗色主题下
 *    `--tc-status-dot-ok` 是 `#4FD3A2`，写死 hex 等于只测了亮色。
 * 3. **在线人数要跟头部互校**：头部 `（3 人 · 1 在线）` 与 chip 里绿点数量
 *    必须一致，否则说明两处各写了一套「在线」口径。
 *
 * 运行：node scripts/verify-mention-presence.mjs（需要先 npm run build）
 */
import { createServer } from 'node:http';
import { readFile, access } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { chromium } from 'playwright-core';
import { gotoReady } from './lib/goto-ready.mjs';
import { resolveChromePath } from './lib/chrome.mjs';

const ROOT = process.cwd();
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

/* ── [A] 静态契约：先看源码怎么写的 ───────────────────────────────
 *
 * 这一段能在浏览器之前抓到「改错文件」「两处各写一套」这类问题。
 * 但它单独绿不代表界面对 —— 所以 [B]/[C] 一段都不能少。
 */
console.log('\n[A] 静态契约');
// Phase 1 后成员 chip 的实现搬到 composer/ChatComposer.tsx；
// ChatInput.tsx 只剩一行重导出，继续读旧文件会让静态契约静默空转。
const composerSrc = await readFile(join(ROOT, 'src/components/composer/ChatComposer.tsx'), 'utf8');
const stripSrc = await readFile(join(ROOT, 'src/components/composer/GroupMemberStrip.tsx'), 'utf8');
const inputSrc = `${composerSrc}\n${stripSrc}`;
ok(/data-mention-presence/.test(stripSrc), 'A-1 chip 上有稳定锚点 data-mention-presence');
ok(
  /availability === 'ready'/.test(composerSrc),
  "A-2 在线判定读 availability === 'ready'（与头部同口径）"
);
ok(
  /AVAILABILITY_META/.test(inputSrc) && /StatusDot/.test(inputSrc),
  'A-3 状态点走 StatusDot + 令牌，不是手写 span + 裸色'
);
// 反向：chip 里不许再出现老写法的圆点（h-1.5 w-1.5 + placeholder 作点色）
ok(
  !/h-1\.5 w-1\.5 rounded-full/.test(inputSrc),
  'A-4 老的手写圆点已移除（否则两颗点会叠在一起）'
);
ok(
  /aria-pressed=\{used\}/.test(inputSrc) &&
    /backgroundColor: used \? 'var\(--td-brand-color-light\)'/.test(inputSrc),
  'A-5「已 @」仍由 aria-pressed + 底色表达（旧能力没丢）'
);

/* ── 夹具：三个成员，三种在线状态 ──────────────────────────────── */
const AGENTS = [
  {
    id: 'hermes', name: 'Hermes', vendor: 'Nous Research', kind: 'acp', icon: 'hermes',
    color: '#5F5E5A', description: '多 provider 网关型 Agent',
    capabilities: ['chat', 'code'],
    status: { availability: 'ready', version: '0.21.6' },
  },
  {
    id: 'opencode', name: 'OpenCode', vendor: 'SST', kind: 'cli', icon: 'opencode',
    color: '#10A37F', description: '多 provider CLI',
    capabilities: ['chat', 'code'],
    // 未安装 → 非在线
    status: { availability: 'not-installed' },
  },
  {
    id: 'cursor', name: 'Cursor', vendor: 'Anysphere', kind: 'cli', icon: 'cursor',
    color: '#000000', description: 'Cursor CLI',
    capabilities: ['chat', 'code'],
    // 未登录 → 也是非在线，但**不是同一个状态**：两种都要灰，不能只认 not-installed
    status: { availability: 'needs-auth' },
  },
];
const GID = 'grp-presence-1';
const SESSION = {
  id: GID, title: 'Hermes、OpenCode、Cursor', agent_id: null, kind: 'group',
  agent_ids: JSON.stringify(['hermes', 'opencode', 'cursor']), orchestration: 'dispatch',
  model: '', created_at: new Date().toISOString(),
};
const MESSAGES = [
  {
    id: 'u1', role: 'user', content: '你好',
    author_agent_id: null, created_at: new Date(Date.now() - 6e4).toISOString(),
  },
];

try {
  await access(join(ROOT, 'dist', 'index.html'));
} catch {
  console.error('缺少 dist/index.html，先 npm run build');
  process.exit(2);
}

const server = createServer(async (req, res) => {
  const p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  const f = p === '/' ? 'index.html' : p;
  let file = join(ROOT, 'dist', f), body;
  try {
    body = await readFile(file);
  } catch {
    file = join(ROOT, 'dist', 'index.html');
    body = await readFile(file);
  }
  res.writeHead(200, { 'Content-Type': MIME[extname(file)] || 'application/octet-stream' });
  res.end(body);
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

const browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });

await ctx.route('**/api/**', async route => {
  const url = route.request().url();
  const json = o => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(o) });
  if (/\/api\/agents\/[^/]+\/models/.test(url)) return json({ models: [] });
  if (url.includes('/api/agents/probe')) return json({ agents: AGENTS });
  if (/\/api\/agents(\?|$)/.test(url)) return json({ agents: AGENTS });
  if (/\/api\/models/.test(url)) return json({ models: [], defaultModel: null });
  if (/\/api\/sessions\/[^/]+$/.test(url)) {
    if (route.request().method() === 'PATCH') return json({ ok: true });
    return json({ session: SESSION, messages: MESSAGES });
  }
  if (/\/api\/sessions/.test(url)) return json({ sessions: [SESSION] });
  return json({});
});

const page = await ctx.newPage();
const errors = [];
page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
page.on('pageerror', e => errors.push(String(e)));

await gotoReady(page, `${base}/chat/${GID}`);
await page.waitForTimeout(2000);

const DEEP_TEXT = () => {
  const walk = (n, out) => {
    if (!n) return out;
    if (n.nodeType === 3) { const t = n.textContent.trim(); if (t) out.push(t); return out; }
    if (n.shadowRoot) walk(n.shadowRoot, out);
    for (const c of n.childNodes || []) walk(c, out);
    return out;
  };
  return walk(document.body, []).join(' ');
};

/* ── [B] 真实渲染 ──────────────────────────────────────────────── */
console.log('\n[B] 真实渲染');

// 先证明页面真的打开了：整条 UI 闸门全红的第一嫌疑是 ErrorBoundary（§29）
const pageText = await page.evaluate(DEEP_TEXT);
ok(/Hermes/.test(pageText), 'B-0 页面已渲染（能看到群成员名，不是白屏/错误边界）');

const chips = await page.evaluate(() => {
  const readToken = name => {
    const probe = document.createElement('div');
    probe.style.color = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
    document.body.appendChild(probe);
    const v = getComputedStyle(probe).color;
    probe.remove();
    return v;
  };
  const okToken = readToken('--tc-status-dot-ok');
  const mutedToken = readToken('--tc-status-muted');
  const out = [];
  for (const btn of document.querySelectorAll('[data-mention-name]')) {
    const dot = btn.querySelector('[data-status-dot]');
    const cs = dot ? getComputedStyle(dot) : null;
    const bcs = getComputedStyle(btn);
    const shape = dot ? dot.getAttribute('data-status-shape') : null;
    out.push({
      name: btn.getAttribute('data-mention-name'),
      presence: btn.getAttribute('data-mention-presence'),
      pressed: btn.getAttribute('aria-pressed'),
      bg: bcs.backgroundColor,
      /* 空心点的颜色画在**边框**上（backgroundColor 是 transparent），
         所以「这颗点是什么颜色」必须按形状取不同的属性 —— 只读
         backgroundColor 会把所有非在线点读成 rgba(0,0,0,0)，
         于是 B-5 永远红、且红得莫名其妙。 */
      dotColor: cs ? (shape === 'hollow' ? cs.borderTopColor : cs.backgroundColor) : null,
      dotBg: cs ? cs.backgroundColor : null,
      dotBorderWidth: cs ? cs.borderTopWidth : null,
      dotShape: shape,
      dotW: cs ? cs.width : null,
    });
  }
  return { okToken, mutedToken, chips: out };
});

ok(chips.chips.length === 3, 'B-1 三个成员 chip 都渲染了', chips.chips.length);

const byName = Object.fromEntries(chips.chips.map(c => [c.name, c]));
ok(byName.Hermes?.presence === 'online', 'B-2 在线成员（Hermes）标记为 online', byName.Hermes?.presence);
ok(
  byName.OpenCode?.presence === 'offline' && byName.Cursor?.presence === 'offline',
  'B-3 未安装 / 未登录两种非在线都标 offline',
  `${byName.OpenCode?.presence} / ${byName.Cursor?.presence}`
);

/* 颜色必须从令牌现读（陷阱 2）：写死 rgb 只测了亮色主题 */
ok(
  byName.Hermes?.dotColor === chips.okToken,
  'B-4 在线点是绿令牌色',
  `${byName.Hermes?.dotColor} vs ${chips.okToken}`
);
ok(
  byName.OpenCode?.dotColor === chips.mutedToken &&
    byName.Cursor?.dotColor === chips.mutedToken,
  'B-5 非在线点是灰令牌色（两种状态同色，不按状态分色）',
  `${byName.OpenCode?.dotColor} / ${byName.Cursor?.dotColor} vs ${chips.mutedToken}`
);

/* 形状：实心 vs 空心 —— 色弱用户靠它区分（StatusDot 的既有语言） */
ok(byName.Hermes?.dotShape === 'solid', 'B-6 在线点是实心', byName.Hermes?.dotShape);
ok(
  byName.OpenCode?.dotShape === 'hollow' && byName.Cursor?.dotShape === 'hollow',
  'B-7 非在线点是空心（不只靠颜色区分）',
  `${byName.OpenCode?.dotShape} / ${byName.Cursor?.dotShape}`
);

/* 头部与 chip 的「在线」口径必须一致（陷阱 3） */
const greenCount = chips.chips.filter(c => c.presence === 'online').length;
const headerSays = /（3 人 · (\d+) 在线）/.exec(pageText);
ok(!!headerSays, 'B-8 头部显示「3 人 · N 在线」', headerSays?.[0]);
ok(
  !!headerSays && Number(headerSays[1]) === greenCount,
  'B-9 头部在线数 == chip 里绿点数量（两处同一口径）',
  `头部 ${headerSays?.[1]} / chip ${greenCount}`
);

/* ── [C] 解耦：点颜色只由在线状态决定，与「是否已 @」无关 ───────── */
console.log('\n[C] 解耦：在线点 ≠ 已 @ 指示');
const chipHermes = page.locator('button[data-mention-name="Hermes"]');
const ta = page.locator('textarea').first();
const before = await chipHermes.evaluate(el => {
  const dot = el.querySelector('[data-status-dot]');
  return { bg: getComputedStyle(el).backgroundColor, dot: getComputedStyle(dot).backgroundColor };
});
await chipHermes.click();
await page.waitForTimeout(250);
const after = await chipHermes.evaluate(el => {
  const dot = el.querySelector('[data-status-dot]');
  return {
    bg: getComputedStyle(el).backgroundColor,
    dot: getComputedStyle(dot).backgroundColor,
    pressed: el.getAttribute('aria-pressed'),
  };
});
/* 发送框是 web component，正文在 shadow root 里 —— `document.querySelector
   ('textarea')` 穿不过去，会读到 null → 空串（首轮实测就在这里假红）。
   必须走 Playwright 的 locator，它默认穿透 open shadow root。 */
const afterText = await ta.inputValue().catch(() => '');
ok(after.pressed === 'true', 'C-1 点击后 chip 变为已 @（aria-pressed）', after.pressed);
ok(/@Hermes/.test(afterText), 'C-2 点击后正文里插入了 @Hermes', JSON.stringify(afterText));
ok(after.bg !== before.bg, 'C-3 已 @ 时 chip 底色变了（旧能力仍在）', `${before.bg} → ${after.bg}`);
/* 这一条是本闸门的心脏：老实现在这里会从 placeholder 跳到 brand */
ok(
  after.dot === before.dot,
  'C-4 已 @ 前后点的颜色不变（在线状态与「已 @」解耦）',
  `${before.dot} → ${after.dot}`
);

await chipHermes.click();
await page.waitForTimeout(250);
const restored = await chipHermes.evaluate(el => ({
  pressed: el.getAttribute('aria-pressed'),
  bg: getComputedStyle(el).backgroundColor,
}));
ok(restored.pressed === 'false', 'C-5 再点一次取消 @', restored.pressed);
ok(restored.bg === before.bg, 'C-6 取消后底色回到未选', `${restored.bg}`);

/* 离线成员不是禁用控件：用户可以 @ 一个未登录的 Agent（发出去会明确报错，
   但「点不动」是另一种更糟的体验 —— 用户不知道是禁用还是坏了） */
const chipCursor = page.locator('button[data-mention-name="Cursor"]');
const cursorDisabled = await chipCursor.evaluate(el => el.disabled);
ok(cursorDisabled === false, 'C-7 离线成员的 chip 仍可点击（不是假控件）', cursorDisabled);
await chipCursor.click();
await page.waitForTimeout(250);
const cursorText = await page.locator('textarea').first().inputValue().catch(() => '');
ok(/@Cursor/.test(cursorText), 'C-8 离线成员也能被 @ 上', JSON.stringify(cursorText));

ok(errors.length === 0, 'D-1 全程无页面运行时错误', errors.slice(0, 2).join(' | '));

/* ── 结果 ──────────────────────────────────────────────────────── */
await browser.close();
server.close();

console.log('');
if (failures.length > 0) {
  console.log(`✗ ${failures.length} 项失败（共 ${checks} 项）：`);
  failures.forEach((f, i) => console.log(`  ${i + 1}. ${f}`));
  process.exit(1);
}
console.log(`✓ ${checks}/${checks} 全部通过（mention-presence）`);
