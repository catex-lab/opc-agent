/**
 * 输入框按「卡片宽度」分四档排版（2026-12-14，提交 bb2a308 的回归闸门）。
 *
 * ## 守的是什么
 *
 * 输入区字号 / 行高过去跟**窗口宽度**走（`@media`），而输入卡本身是窄栏
 * （侧栏展开、群成员行、附件行都会压缩它）。于是同一个 1280px 窗口里，
 * 卡片被挤到 300px 时正文仍是 15px/25px —— 一行放不下几个字，换行密得像
 * 竖排。改成 CSS 容器查询后，判据是**卡片自己的内容宽度**：
 *
 *   <360px        14px / 22px
 *   360–519px     14px / 23px
 *   520–719px     15px / 24px
 *   ≥720px        15px / 25px
 *
 * ## 断言为什么要「按实际内容宽度反推期望」
 *
 * 硬编码「把容器设成 600px 就应该 15/24」是错的：`[data-chat-composer]` 自己
 * 带左右内边距，容器查询量的是**内容盒**。所以这里先量出真实内容宽度，
 * 再由同一张表推出该档字号/行高，与 computed style 比对 —— 既不依赖我猜的
 * 内边距，也能在令牌被改动时立刻红。
 *
 * ## 怎么证明它真的是「容器驱动」而不是「视口驱动」
 *
 * 同一个容器宽度在 900px 与 1600px 两个视口下各量一次，值必须完全一致。
 * 若哪天有人把它改回 `@media`，这条立刻红 —— 只钉「四档都出现过」是钉不住
 * 的（视口驱动也能出现四种值）。
 *
 * 运行：node scripts/verify-composer-container.mjs（需先 npm run build）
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

/** 四档规格：区间 → 字号令牌 / 行高令牌。改档位必须同时改这张表和 CSS。 */
const TIERS = [
  { cond: '(max-width: 359px)', font: 'narrow', lh: 'narrow' },
  { cond: '(min-width: 360px) and (max-width: 519px)', font: 'narrow', lh: 'medium' },
  { cond: '(min-width: 520px) and (max-width: 719px)', font: 'wide', lh: 'wide' },
  { cond: '(min-width: 720px)', font: 'wide', lh: 'xwide' },
];

/** 抽出所有 `@container opc-composer (...)` 块，条件归一化后建表。 */
function containerBlocks(sheet) {
  const out = [];
  const re = /@container\s+opc-composer\s*(\([^{]+\))\s*\{([^}]*)\}/g;
  let m;
  while ((m = re.exec(sheet))) {
    out.push({ cond: m[1].replace(/\s+/g, ' ').trim(), body: m[2] });
  }
  return out;
}

/**
 * 契约：
 *   ① 查询容器挂在 `[data-chat-composer]` 上，且 `container-type: inline-size`
 *      （没有它，@container 一个都不会生效，但静态看仍然「写得很像」）；
 *   ② 卡片自身要有默认档位：容器查询生效前（首帧 / 老浏览器）不能没有字号；
 *   ③ 四个区间齐全、互斥、首尾相接；
 *   ④ 每档把字号与行高都指向对应令牌（只改一个 = 行高与字号脱钩）。
 */
function containerContract(sheet) {
  const decl = sheet.match(/\[data-chat-composer\]\s*\{([^}]*)\}/);
  if (!decl) return false;
  if (!/container-type:\s*inline-size/.test(decl[1])) return false;
  if (!/container-name:\s*opc-composer/.test(decl[1])) return false;

  const card = sheet.match(/\[data-composer-card\]\s*\{([^}]*)\}/);
  if (!card) return false;
  if (!/--tc-composer-active-font-size:\s*var\(/.test(card[1])) return false;
  if (!/--tc-composer-active-line-height:\s*var\(/.test(card[1])) return false;

  const blocks = containerBlocks(sheet);
  if (blocks.length !== TIERS.length) return false;

  return TIERS.every(tier => {
    const hit = blocks.find(b => b.cond === tier.cond);
    if (!hit) return false;
    return new RegExp(`--tc-composer-active-font-size:\\s*var\\(--tc-composer-font-size-${tier.font}\\)`).test(hit.body)
      && new RegExp(`--tc-composer-active-line-height:\\s*var\\(--tc-composer-line-height-${tier.lh}\\)`).test(hit.body);
  });
}

const BLOCKS = containerBlocks(css);
const NARROW_BODY = BLOCKS[0]?.body ?? '';

ok(containerContract(css), 'A-1 四档容器查询契约成立（容器类型 + 默认档位 + 四区间 + 字号/行高成对映射）');

ok(
  !containerContract(css.replace('container-type: inline-size;', 'container-type: normal;')),
  'A-2 反向探针：摘掉 container-type 必须判红',
  '没有它 @container 一条都不生效，但静态看着仍然「写了四档」'
);
ok(
  !containerContract(css.replace('@container opc-composer (min-width: 720px) {', '@container opc-composer (min-width: 900px) {')),
  'A-3 反向探针：最宽档阈值 720→900 必须判红'
);
ok(
  !containerContract(css.replace(NARROW_BODY, NARROW_BODY.replace('font-size-narrow', 'font-size-wide'))),
  'A-4 反向探针：最窄档字号改成 wide 必须判红',
  '字号与行高必须成对，混档会出现 15px 配 22px 的挤行'
);
ok(
  !containerContract(css.replace('container-name: opc-composer;', 'container-name: opc-other;')),
  'A-5 反向探针：容器名改掉必须判红',
  '@container 找不到同名容器时静默不生效'
);
ok(
  !containerContract(css.replace(
    /(\[data-composer-card\]\s*\{[^}]*?)\n\s*--tc-composer-active-font-size:[^;]*;/,
    '$1'
  )),
  'A-6 反向探针：删掉卡片默认字号必须判红',
  '容器查询生效前那一帧会没有字号'
);

/* ── 夹具 ─────────────────────────────────────────────────────── */
const AGENTS = [
  {
    id: 'hermes', name: 'Hermes', vendor: 'Nous Research', kind: 'acp', icon: 'hermes',
    color: '#5F5E5A', description: '多 provider 网关型 Agent',
    capabilities: ['chat'], status: { availability: 'ready' },
  },
];
const SID = 's-composer-tier';
const SESSION = {
  id: SID, title: 'Hermes', kind: 'direct', agent_id: 'hermes', agent_ids: null,
  model: '', orchestration: null, created_at: new Date().toISOString(),
};
const MESSAGES = [
  { id: 'm1', session_id: SID, role: 'user', content: '输入框四档排版', created_at: new Date().toISOString() },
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

/** 由实际内容宽度反推该落在哪一档（与 CSS 的四条区间一一对应）。 */
function expectTier(contentWidth) {
  if (contentWidth < 360) return { fs: 14, lh: 22 };
  if (contentWidth < 520) return { fs: 14, lh: 23 };
  if (contentWidth < 720) return { fs: 15, lh: 24 };
  return { fs: 15, lh: 25 };
}

const TARGETS = [320, 360, 400, 460, 540, 620, 700, 760, 880, 1000];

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
  await page.waitForSelector('[data-chat-composer]', { timeout: 8000 });
  await page.waitForSelector('[data-composer-input]', { timeout: 8000 });

  /** 把容器强制成指定宽度，量内容宽度与输入框/装饰层的 computed 字号行高。 */
  const measureAt = target => page.evaluate(async w => {
    const host = document.querySelector('[data-chat-composer]');
    const prev = { width: host.style.width, flex: host.style.flex, minWidth: host.style.minWidth };
    // 容器在 flex 列里，不摘 flex 的话 width 会被拉伸覆盖，量到的永远是同一档
    host.style.flex = '0 0 auto';
    host.style.minWidth = '0';
    host.style.width = `${w}px`;
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));

    const cs = getComputedStyle(host);
    const contentWidth = host.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
    const ta = host.querySelector('[data-composer-input]');
    const mirror = host.querySelector('.opc-composer-url-mirror');
    const taCs = getComputedStyle(ta);
    const mkCs = mirror ? getComputedStyle(mirror) : null;

    /* 必须先把数值取成原始值，再恢复内联样式：
       `getComputedStyle()` 返回的是**活对象**，恢复宽度之后再去读
       `taCs.fontSize`，它会按恢复后的宽度重新解析 —— 于是每个采样点都读到
       「自然宽度那一档」（实测 15px/25px 十条全一样），断言全红但产品是对的。
       这个坑只在「改样式 → 量 → 还原」的函数里出现，静态断言看不出来。 */
    const measured = {
      target: w,
      contentWidth: Math.round(contentWidth * 10) / 10,
      fs: parseFloat(taCs.fontSize),
      lh: parseFloat(taCs.lineHeight),
      mirrorFs: mkCs ? parseFloat(mkCs.fontSize) : null,
      mirrorLh: mkCs ? parseFloat(mkCs.lineHeight) : null,
    };

    host.style.width = prev.width;
    host.style.flex = prev.flex;
    host.style.minWidth = prev.minWidth;

    return measured;
  }, target);

  /** 一个视口下扫完整组宽度，返回逐点结果。 */
  const sweep = async viewportWidth => {
    await page.setViewportSize({ width: viewportWidth, height: 860 });
    await page.waitForTimeout(120);
    const rows = [];
    for (const w of TARGETS) rows.push(await measureAt(w));
    return rows;
  };

  const first = await sweep(1280);
  ok(first.length === TARGETS.length, 'B-1 扫完 10 个容器宽度', `${first.length} 个采样点`);

  let tierMisses = 0;
  for (const row of first) {
    const want = expectTier(row.contentWidth);
    const hit = row.fs === want.fs && row.lh === want.lh;
    if (!hit) tierMisses++;
    ok(
      hit,
      `B-2 容器 ${row.target}px（内容 ${row.contentWidth}px）→ ${want.fs}px/${want.lh}px`,
      `实测 ${row.fs}px/${row.lh}px`
    );
  }
  ok(tierMisses === 0, 'B-3 十个采样点全部落在应得档位', `${tierMisses} 处不符`);

  const seen = new Set(first.map(r => `${r.fs}/${r.lh}`));
  ok(seen.size === 4, 'B-4 四档在实测中都出现过（采样覆盖全区间）', [...seen].join(' · '));

  const mirrorMismatch = first.filter(r => r.mirrorFs !== null && (r.mirrorFs !== r.fs || r.mirrorLh !== r.lh));
  ok(mirrorMismatch.length === 0, 'B-5 URL 装饰层与输入框共用同一组档位变量（否则下划线在换行处错位）',
    mirrorMismatch.map(r => `${r.target}px: ${r.mirrorFs}/${r.mirrorLh} vs ${r.fs}/${r.lh}`).join(' | '));

  /* ── 关键判别：容器驱动 ≠ 视口驱动 ──
     同一组容器宽度换两个视口再扫，逐点必须完全一致。改回 @media 的话
     这里会大面积不等（视口变了值就变），而「四档都出现过」那条仍然是绿的。 */
  const wide = await sweep(1600);
  const narrowView = await sweep(900);
  const driftWide = first.filter((r, i) => r.fs !== wide[i].fs || r.lh !== wide[i].lh);
  const driftNarrow = first.filter((r, i) => r.fs !== narrowView[i].fs || r.lh !== narrowView[i].lh);
  ok(driftWide.length === 0, 'B-6 视口 1280→1600 逐点不变（档位只认容器宽度）',
    driftWide.map(r => `${r.target}px`).join(' '));
  ok(driftNarrow.length === 0, 'B-7 视口 1280→900 逐点不变（同上，反向方向）',
    driftNarrow.map(r => `${r.target}px`).join(' '));

  await page.setViewportSize({ width: 1280, height: 860 });
  await page.waitForTimeout(120);
  await page.screenshot({ path: join(OUT, 'composer-container.png'), fullPage: false });
  ok(errors.length === 0, 'B-8 全程零 pageerror', errors.join(' | '));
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
