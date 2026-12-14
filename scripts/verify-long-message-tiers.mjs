/**
 * 用户长消息的三档呈现（2026-12-14，提交 bbf654a 的回归闸门）。
 *
 * ## 守的是什么
 *
 * 用户粘贴一条上千字的正文，旧实现里气泡没有高度上界：实测 1,434 字撑到
 * 815px，而消息区只有 561px —— **一条消息吃掉整块对话区**，Agent 的回复被
 * 挤到屏幕外。三档判据是「渲染后的行数」而不是字数，因为同样 800 字在宽屏
 * 12 行、窄栏 30 行，撑爆面板的是行数。
 *
 *   plain  ≤6 行    原样（绝大多数消息落这一档，零视觉变化）
 *   clamp  7–20 行  锁 6 行 + 底部渐隐 + 「展开全文 · N 字」
 *   card   >20 行   2 行摘要 + 文本卡，全文进右侧抽屉
 *
 * ## 为什么必须量高度而不是看 class
 *
 * `data-tier` 只说明组件「决定」用哪一档；真正的上界来自 CSS
 * （`max-height: calc(... * 6)` 与 `-webkit-line-clamp: 2`）。这两条任一被删，
 * class 还在、tier 还对，气泡照样撑爆。所以浏览器层同时量：
 *   ① tier 与行数属性；
 *   ② 实际 clientHeight 是否落在该档的行数上；
 *   ③ 内容是否真的溢出（scrollHeight > clientHeight），否则「没超」和
 *      「裁住了」看起来一样；
 *   ④ 两条**浏览器内负对照**：把裁剪内联摘掉，高度必须变大 —— 证明这条
 *      高度断言对 CSS 敏感，不是拿一个恒定值自我印证。
 *
 * ## 静态契约的反向探针
 *
 * 纯函数 `tierContract(css)` 直接吃 CSS 文本，三条探针各改坏一处（去掉
 * max-height / 去掉 mask / 把 2 行改成 3 行）都必须判红。只钉「有这个类」
 * 的断言在实现搬走后仍会绿，所以钉的是数值与三条裁剪属性的组合。
 *
 * 运行：node scripts/verify-long-message-tiers.mjs（需先 npm run build）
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

/* ── [A] 静态契约 ────────────────────────────────────────────── */
console.log('\n[A] 静态契约');

const css = await readFile(join(ROOT, 'src/index.css'), 'utf8');

/** 取一个规则块（选择器 + 花括号内），取不到返回空串。 */
function ruleBlock(text, selector) {
  const start = text.indexOf(selector);
  if (start < 0) return '';
  const open = text.indexOf('{', start);
  const close = text.indexOf('}', open);
  if (open < 0 || close < 0) return '';
  return text.slice(open + 1, close);
}

/**
 * 三档契约：
 *   ① clamp 档的高度上界必须是「6 行」算出来的，不能是魔法像素；
 *   ② clamp 档必须有底部渐隐（标准属性 + -webkit- 各一条：Chromium 认前者，
 *      Safari/旧 WebKit 认后者，只写一条在另一边就是不生效）；
 *   ③ card 档摘要锁 2 行；
 *   ④ 正文保留换行 —— 这是「按行数分档」这个判据的前提。
 *
 * 断言对象是三个**规则块**，不是整份 CSS：`white-space: pre-wrap` 在
 * `.opc-composer-url-mirror` 里也有一份，整份文本做 replace 会改到别处，
 * 探针于是「改了但没变红」（踩过：正则跑整块文本）。
 */
function tierContract(sheet) {
  const clipped = ruleBlock(sheet, '.tc-user-msg-body.is-clipped');
  const summary = ruleBlock(sheet, '.tc-user-msg-body.is-summary');
  const body = ruleBlock(sheet, '.tc-user-msg-body {');
  return /max-height:\s*calc\([^;]*\*\s*6\)/.test(clipped)
    && /overflow:\s*hidden/.test(clipped)
    // 行首锚定：不锚的话 `-webkit-mask-image` 也会命中 `mask-image` 这一条
    && /\n\s*mask-image:\s*linear-gradient/.test(clipped)
    && /\n\s*-webkit-mask-image:\s*linear-gradient/.test(clipped)
    && /-webkit-line-clamp:\s*2/.test(summary)
    && /-webkit-box-orient:\s*vertical/.test(summary)
    && /overflow:\s*hidden/.test(summary)
    && /\n\s*white-space:\s*pre-wrap/.test(body);
}

const CLIPPED = ruleBlock(css, '.tc-user-msg-body.is-clipped');
const SUMMARY = ruleBlock(css, '.tc-user-msg-body.is-summary');
const BODY = ruleBlock(css, '.tc-user-msg-body {');

/** 用三个（可能被改坏的）规则块重建一份最小样式表，探针只动被测块。 */
const sheetOf = (clipped, summary, body) =>
  `.tc-user-msg-body {${body}}\n.tc-user-msg-body.is-clipped {${clipped}}\n.tc-user-msg-body.is-summary {${summary}}`;

ok(!!CLIPPED && !!SUMMARY && !!BODY, 'A-0 三个规则块都取到了（取不到后面的断言没有意义）',
  JSON.stringify({ clipped: CLIPPED.length, summary: SUMMARY.length, body: BODY.length }));
ok(tierContract(css), 'A-1 三档契约成立（6 行上界由令牌算出 / 有渐隐 / 摘要锁 2 行 / 保留换行）');
ok(
  !tierContract(sheetOf(CLIPPED.replace(/max-height:\s*calc\([^;]*\* 6\);/, 'max-height: none;'), SUMMARY, BODY)),
  'A-2 反向探针：去掉 6 行上界必须判红',
  '没有上界就又回到「一条消息吃掉整块对话区」'
);
ok(
  !tierContract(sheetOf(CLIPPED.replace(/\n\s*(?:-webkit-)?mask-image:\s*linear-gradient[^;]*;/g, ''), SUMMARY, BODY)),
  'A-3 反向探针：去掉底部渐隐必须判红',
  '硬切会被读成「正文被截断了」'
);
ok(
  !tierContract(sheetOf(CLIPPED.replace(/\n\s*-webkit-mask-image:[^;]*;/, ''), SUMMARY, BODY)),
  'A-3b 反向探针：只留标准 mask-image、删掉 -webkit- 版必须判红',
  'Chromium 上就没了渐隐'
);
ok(
  !tierContract(sheetOf(CLIPPED, SUMMARY.replace('-webkit-line-clamp: 2;', '-webkit-line-clamp: 3;'), BODY)),
  'A-4 反向探针：摘要从 2 行改成 3 行必须判红'
);
ok(
  !tierContract(sheetOf(CLIPPED, SUMMARY, BODY.replace('white-space: pre-wrap;', 'white-space: normal;'))),
  'A-5 反向探针：去掉 pre-wrap 必须判红',
  '换行被压平后「N 行」的判定失去意义'
);

/* ── 夹具：三种长度的用户消息 ─────────────────────────────────── */
const AGENTS = [
  {
    id: 'hermes', name: 'Hermes', vendor: 'Nous Research', kind: 'acp', icon: 'hermes',
    color: '#5F5E5A', description: '多 provider 网关型 Agent',
    capabilities: ['chat'], status: { availability: 'ready' },
  },
];
const SID = 's-tiers';
const SESSION = {
  id: SID, title: 'Hermes', kind: 'direct', agent_id: 'hermes', agent_ids: null,
  model: '', orchestration: null, created_at: new Date().toISOString(),
};

/* 每行都短到不会折行，于是「行数」= 行数组长度，档位可预期。
   12 行落在 clamp（7–20），34 行落在 card（>20）。 */
const lineOf = i => `第 ${i} 行：这是一段用来凑行数的正文。`;
const SHORT = '收到，谢谢。';
const MID = Array.from({ length: 12 }, (_, i) => lineOf(i + 1)).join('\n');
const LONG = Array.from({ length: 34 }, (_, i) => lineOf(i + 1)).join('\n');

const now = Date.now();
const MESSAGES = [
  { id: 'u-short', session_id: SID, role: 'user', content: SHORT, created_at: new Date(now - 3e4).toISOString() },
  { id: 'u-mid', session_id: SID, role: 'user', content: MID, created_at: new Date(now - 2e4).toISOString() },
  { id: 'u-long', session_id: SID, role: 'user', content: LONG, created_at: new Date(now - 1e4).toISOString() },
];

const server = createServer(async (req, res) => {
  const p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  let file = join(DIST, p === '/' ? 'index.html' : p), body;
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
  console.log('\n[B] 浏览器实测');
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 860 } });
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
  page.on('pageerror', e => errors.push(String(e)));
  await gotoReady(page, `${base}/chat/${SID}`);
  // 三档是在 layout effect 里量的，data-tier 从 measure 落到真值才算就绪
  await page.waitForFunction(
    () => [...document.querySelectorAll('[data-tier]')].length >= 3
      && ![...document.querySelectorAll('[data-tier]')].some(el => el.getAttribute('data-tier') === 'measure'),
    null,
    { timeout: 8000 }
  );

  const snap = () => page.evaluate(() => {
    const pick = id => {
      const host = document.querySelector(`[data-message-id="${id}"]`);
      if (!host) return null;
      const body = host.querySelector('[data-tier]');
      if (!body) return null;
      const cs = getComputedStyle(body);
      const more = host.querySelector('.tc-user-msg-more');
      const card = host.querySelector('.tc-user-msg-card');
      return {
        tier: body.getAttribute('data-tier'),
        lines: Number(body.getAttribute('data-lines') || 0),
        height: body.clientHeight,
        scrollHeight: body.scrollHeight,
        lh: parseFloat(cs.lineHeight),
        mask: cs.maskImage,
        clamp: cs.webkitLineClamp,
        text: body.textContent,
        clipped: body.classList.contains('is-clipped'),
        summary: body.classList.contains('is-summary'),
        more: more ? { text: more.textContent, expanded: more.getAttribute('aria-expanded') } : null,
        card: card ? { text: card.textContent } : null,
      };
    };
    return { short: pick('u-short'), mid: pick('u-mid'), long: pick('u-long') };
  });

  let s = await snap();
  ok(!!s.short && !!s.mid && !!s.long, 'B-1 三条夹具消息都渲染出了正文节点', JSON.stringify({ short: !!s.short, mid: !!s.mid, long: !!s.long }));
  if (!s.short || !s.mid || !s.long) throw new Error('夹具没渲染，后面的断言没有意义');

  /* ── plain 档：≤6 行原样，一个多余控件都不许有 ── */
  ok(s.short.tier === 'plain', 'B-2 1 行消息落在 plain 档', s.short.tier);
  ok(!s.short.more && !s.short.card, 'B-3 plain 档没有「展开全文」也没有文本卡', JSON.stringify({ more: !!s.short.more, card: !!s.short.card }));
  ok(Math.abs(s.short.height - s.short.lh) <= 2, 'B-4 plain 档高度 = 1 行', `${s.short.height}px / 行高 ${s.short.lh}px`);

  /* ── clamp 档：锁 6 行 + 渐隐 + 展开 ── */
  ok(s.mid.tier === 'clamp', 'B-5 12 行消息落在 clamp 档', s.mid.tier);
  ok(s.mid.clipped === true, 'B-6 clamp 档收起态挂着 is-clipped');
  ok(Math.abs(s.mid.height - 6 * s.mid.lh) <= 2, 'B-7 clamp 档高度锁在 6 行', `${s.mid.height}px / 6×${s.mid.lh}=${6 * s.mid.lh}px`);
  ok(s.mid.scrollHeight > s.mid.height + 2, 'B-8 clamp 档内容确实溢出（不是本来就短）', `scrollHeight ${s.mid.scrollHeight} > 可视 ${s.mid.height}`);
  ok(/linear-gradient/.test(s.mid.mask), 'B-9 clamp 档底部有渐隐', s.mid.mask);
  ok(s.mid.text === MID, 'B-10 clamp 档正文逐字保留（裁剪只发生在视觉层）', `${s.mid.text.length} 字 vs 夹具 ${MID.length} 字`);
  ok(!!s.mid.more && s.mid.more.expanded === 'false', 'B-11 clamp 档有「展开全文」且初始 aria-expanded=false', s.mid.more && s.mid.more.text.trim());
  ok(/\d/.test(s.mid.more?.text ?? ''), 'B-12 展开按钮上写了字数', (s.mid.more?.text ?? '').trim());

  /* ── card 档：2 行摘要 + 文本卡 ── */
  ok(s.long.tier === 'card', 'B-13 34 行消息落在 card 档', s.long.tier);
  ok(s.long.summary === true, 'B-14 card 档挂着 is-summary');
  ok(Math.abs(s.long.height - 2 * s.long.lh) <= 2, 'B-15 card 档摘要锁 2 行', `${s.long.height}px / 2×${s.long.lh}=${2 * s.long.lh}px`);
  ok(s.long.scrollHeight > s.long.height + 2, 'B-16 card 档摘要确实被裁（全文没全铺出来）', `scrollHeight ${s.long.scrollHeight} > 可视 ${s.long.height}`);
  ok(!!s.long.card, 'B-17 card 档有文本卡入口', s.long.card && s.long.card.text.trim());
  ok(s.long.height < s.mid.height, 'B-18 三档高度上界有序：card(2 行) < clamp(6 行)', `${s.long.height}px < ${s.mid.height}px`);

  /* ── 交互：展开 / 收起 ── */
  await page.click('[data-message-id="u-mid"] .tc-user-msg-more');
  await page.waitForTimeout(150);
  const expanded = await snap();
  ok(expanded.mid.clipped === false, 'B-19 点「展开全文」后解除裁剪');
  ok(expanded.mid.more?.expanded === 'true', 'B-20 展开后 aria-expanded=true');
  ok(expanded.mid.height > 6 * expanded.mid.lh + 2, 'B-21 展开后高度真的长开（不再锁 6 行）', `${expanded.mid.height}px`);
  ok(!/linear-gradient/.test(expanded.mid.mask), 'B-22 展开后渐隐消失（否则末行仍像被截断）', expanded.mid.mask);

  await page.click('[data-message-id="u-mid"] .tc-user-msg-more');
  await page.waitForTimeout(150);
  const collapsed = await snap();
  ok(collapsed.mid.clipped === true && Math.abs(collapsed.mid.height - 6 * collapsed.mid.lh) <= 2, 'B-23 再点一次回到 6 行收起态', `${collapsed.mid.height}px`);

  /* ── 交互：抽屉开合 + Esc + 焦点 ── */
  await page.click('[data-message-id="u-long"] .tc-user-msg-card');
  await page.waitForSelector('.tc-longmsg-drawer', { timeout: 5000 });
  const drawer = await page.evaluate(() => {
    const d = document.querySelector('.tc-longmsg-drawer');
    const body = document.querySelector('.tc-longmsg-body');
    const close = document.querySelector('.tc-longmsg-close');
    return {
      text: body ? body.textContent : '',
      active: document.activeElement ? document.activeElement.className : '',
      closeLabel: close ? close.getAttribute('aria-label') : '',
      modal: d ? d.getAttribute('aria-modal') : '',
    };
  });
  ok(drawer.text === LONG, 'B-24 抽屉里是全文（逐字一致）', `${drawer.text.length} 字 vs 夹具 ${LONG.length} 字`);
  ok(drawer.modal === 'true', 'B-25 抽屉声明 aria-modal=true');
  ok(String(drawer.active).includes('tc-longmsg-close'), 'B-26 打开后焦点落在关闭键（不是留在正文里）', drawer.active);
  ok(!!drawer.closeLabel, 'B-27 关闭键有可读标签', drawer.closeLabel);

  await page.keyboard.press('Escape');
  await page.waitForTimeout(150);
  ok((await page.locator('.tc-longmsg-drawer').count()) === 0, 'B-28 Esc 关掉抽屉');

  /* ── 浏览器内负对照：把裁剪摘掉，高度必须变大 ──
     这两条是给上面 B-7 / B-15 做的敏感度自证：如果高度断言只是读到某个
     恒定值，摘掉 CSS 也不会变 —— 那种断言等于没写。 */
  const probe = await page.evaluate(async () => {
    const wait = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    const midBody = document.querySelector('[data-message-id="u-mid"] [data-tier]');
    const longBody = document.querySelector('[data-message-id="u-long"] [data-tier]');
    const before = { mid: midBody.clientHeight, long: longBody.clientHeight };
    midBody.style.maxHeight = 'none';
    midBody.style.maskImage = 'none';
    longBody.style.webkitLineClamp = 'unset';
    await wait();
    const after = { mid: midBody.clientHeight, long: longBody.clientHeight };
    midBody.style.maxHeight = '';
    midBody.style.maskImage = '';
    longBody.style.webkitLineClamp = '';
    await wait();
    const restored = { mid: midBody.clientHeight, long: longBody.clientHeight };
    return { before, after, restored };
  });
  ok(probe.after.mid > probe.before.mid + 2, 'B-29 负对照：摘掉 max-height 后 clamp 档变高（高度断言对 CSS 敏感）', `${probe.before.mid}px → ${probe.after.mid}px`);
  ok(probe.after.long > probe.before.long + 2, 'B-30 负对照：摘掉 line-clamp 后摘要变高（2 行是真的裁出来的）', `${probe.before.long}px → ${probe.after.long}px`);
  ok(probe.restored.mid === probe.before.mid && probe.restored.long === probe.before.long, 'B-31 负对照还原后高度回到原值', JSON.stringify(probe.restored));

  await page.screenshot({ path: join(OUT, 'long-message-tiers.png'), fullPage: false });
  ok(errors.length === 0, 'B-32 全程零 pageerror', errors.join(' | '));
} finally {
  await browser.close();
  server.close();
}

console.log('');
if (failures.length > 0) {
  console.log(`✗ ${failures.length} 项失败（共 ${checks} 项）：\n`);
  failures.forEach((f, i) => console.log(`  ${i + 1}. ${f}`));
  process.exit(1);
}
console.log(`✓ ${checks}/${checks} 全部通过`);
