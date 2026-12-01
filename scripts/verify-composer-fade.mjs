/**
 * 输入浮层上方的柔和淡出（2026-12-02，对齐 WorkBuddy）。
 *
 * ## 守的是什么
 *
 * 用户报的是输入框上方那条「生硬的半透明带」：正文从输入卡底下滚过时，
 * 被一条边界笔直的毛玻璃板硬切掉；有附件时板子变高、硬边跟着上移，
 * 割裂感更明显。WorkBuddy 的对照图是正文柔和淡入浮层，没有那条线。
 *
 * 根因不是渐变写错，而是 **`backdrop-filter` 不吃元素自身的背景 alpha**：
 * 旧 `.tcv2-inputwrap::before` 背景是渐变的，模糊却从伪元素顶边第一像素
 * 就满强度 ⇒ 顶边成为硬切线；旧斜坡还极陡（0%→6% 就 10%，14% 到 38%），
 * 在 ~150px 浮层上只有 9~21px 过渡，肉眼就是一条线。
 *
 * 修法是给伪元素加 `mask-image`：mask 作用于**最终光栅结果**（含
 * backdrop-filter），模糊与着色一起淡入。浮层高度本来就由现成的
 * ResizeObserver（inputHeight）实测，附件行出现时自动跟着长高。
 *
 * ## 为什么断言写成这样
 *
 * - 只断言「有 ::before」会两边都绿 —— 旧实现也有。必须钉 **mask 存在**
 *   且 **模糊仍在**（不能靠整个删掉遮罩蒙混过关）。
 * - 旧斜坡的 6% / 14% 是硬边的直接来源，钉一条反向断言防改回去。
 * - 「附件出现时自适应」必须真插一行再量尺寸；只读 CSS 常量证明不了。
 * - 明暗两主题都跑：mask 是主题无关的，写死色值的回归要能被抓到。
 *
 * 运行：node scripts/verify-composer-fade.mjs（需先 npm run build）
 */
import { createServer } from 'node:http';
import { readFile, mkdir, access } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { chromium } from 'playwright-core';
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
const start = css.indexOf('.tcv2-inputwrap::before');
const block = start < 0 ? '' : css.slice(start, css.indexOf('\n}', start) + 2);
ok(start >= 0, 'A-1 找到 .tcv2-inputwrap::before');
ok(/mask-image:\s*linear-gradient/.test(block), 'A-2 遮罩带渐隐 mask（模糊也跟着淡入）');
ok(/transparent 0%/.test(block), 'A-3 mask 从透明起步（顶边不能突然满强度）');
ok(/backdrop-filter:\s*blur\(/.test(block), 'A-4 模糊仍在（不许靠整个删掉蒙混过关）');
ok(!/transparent 0%,\s*\n?\s*color-mix\([^)]*10%/.test(block), 'A-5 旧陡坡（0%→6% 到 10%）已移除');

/* ── 夹具 ────────────────────────────────────────────────────── */
const AGENTS = [
  {
    id: 'hermes', name: 'Hermes', vendor: 'Nous Research', kind: 'acp', icon: 'hermes',
    color: '#5F5E5A', description: '多 provider 网关型 Agent',
    capabilities: ['chat'], status: { availability: 'ready' },
  },
];
const SID = 's-fade';
const SESSION = {
  id: SID, title: 'Hermes', agent_id: 'hermes', kind: 'direct',
  agent_ids: null, orchestration: null, model: '', created_at: new Date().toISOString(),
};
/* 正文要足够长，才能真的从浮层底下滚过去 —— 短内容下任何遮罩都看不出差别 */
const MESSAGES = Array.from({ length: 14 }, (_, i) => ({
  id: `m${i}`,
  role: i % 2 === 0 ? 'user' : 'assistant',
  content: `第 ${i + 1} 段：${'这是一段用来把滚动区填满的正文，模拟真实对话里长回答从输入浮层底下滚过去的效果。'.repeat(3)}`,
  author_agent_id: i % 2 === 0 ? null : 'hermes',
  created_at: new Date(Date.now() - (14 - i) * 1000).toISOString(),
}));

try {
  await access(join(DIST, 'index.html'));
} catch {
  console.error('缺少 dist/index.html，先 npm run build');
  process.exit(2);
}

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

for (const theme of ['light', 'dark']) {
  console.log(`\n[B/${theme}] 浏览器实测`);
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  await ctx.addInitScript(t => localStorage.setItem('theme', t), theme);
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
  await page.goto(`${base}/chat/${SID}`, { waitUntil: 'networkidle' });
  await page.waitForSelector('.tcv2-inputwrap', { timeout: 8000 });
  await page.waitForTimeout(1200);

  const probe = await page.evaluate(() => {
    const wrap = document.querySelector('.tcv2-inputwrap');
    const scroll = document.querySelector('[data-chat-scroll]');
    const cs = getComputedStyle(wrap, '::before');
    return {
      pageOpen: document.querySelectorAll('[data-msg-list]').length > 0,
      mask: cs.maskImage || cs.webkitMaskImage || '',
      filter: cs.backdropFilter || cs.webkitBackdropFilter || '',
      wrapH: wrap.getBoundingClientRect().height,
      padBottom: scroll ? getComputedStyle(scroll).paddingBottom : '',
    };
  });
  ok(probe.pageOpen, `${theme}: 页面真的打开了（不是白屏）`);
  /* computed style 会把 `transparent` 序列化成 `rgba(0, 0, 0, 0)` ——
     只读 `transparent` 字面量会假红（本脚本首轮就踩了）。 */
  ok(/linear-gradient/.test(probe.mask) && /rgba\(0, 0, 0, 0\)|transparent/.test(probe.mask),
    `${theme}: ::before 的计算样式里 mask 渐变生效`, probe.mask.slice(0, 90));
  ok(/blur\(/.test(probe.filter), `${theme}: 模糊仍在`, probe.filter);

  await page.screenshot({ path: join(OUT, `composer-fade-${theme}-plain.png`) });

  /* 滚到中间：只有正文真的从浮层上缘底下穿过去时，才能判断那条边是硬的
     还是柔和的。停在底部时那里是留白，任何实现看着都没问题（假绿）。 */
  await page.evaluate(() => {
    const scroll = document.querySelector('[data-chat-scroll]');
    if (scroll) scroll.scrollTop = scroll.scrollHeight * 0.62;
  });
  await page.waitForTimeout(500);
  await page.screenshot({ path: join(OUT, `composer-fade-${theme}-scrolled.png`) });

  /* 插一排假的附件行，模拟「有附件占用位置」：wrapper 应变高，且滚动区
     的底部留白跟着涨 —— 这才叫自适应，而不是写死一个高度。 */
  const before = await page.evaluate(() => {
    const wrap = document.querySelector('.tcv2-inputwrap');
    const scroll = document.querySelector('[data-chat-scroll]');
    return {
      h: wrap.getBoundingClientRect().height,
      pad: parseFloat(getComputedStyle(scroll).paddingBottom),
    };
  });
  await page.evaluate(() => {
    const fake = document.createElement('div');
    fake.className = 'tcv2-glassrow';
    fake.dataset.fakeAttachment = '1';
    fake.style.height = '56px';
    document.querySelector('.tcv2-inputwrap > .tc-chat-column').prepend(fake);
  });
  await page.waitForTimeout(600);
  const after = await page.evaluate(() => {
    const wrap = document.querySelector('.tcv2-inputwrap');
    const scroll = document.querySelector('[data-chat-scroll]');
    return {
      h: wrap.getBoundingClientRect().height,
      pad: parseFloat(getComputedStyle(scroll).paddingBottom),
      mask: getComputedStyle(wrap, '::before').maskImage ||
        getComputedStyle(wrap, '::before').webkitMaskImage || '',
    };
  });
  ok(after.h > before.h + 40, `${theme}: 附件行出现后浮层真的变高了`, `${before.h} → ${after.h}`);
  ok(after.pad > before.pad + 40, `${theme}: 滚动区留白随之自适应（不是写死高度）`, `${before.pad} → ${after.pad}`);
  ok(/linear-gradient/.test(after.mask), `${theme}: 变高后 mask 仍生效（渐变跟着伸长）`);
  await page.screenshot({ path: join(OUT, `composer-fade-${theme}-attachment.png`) });

  ok(errors.length === 0, `${theme}: 无页面运行时错误`, errors.slice(0, 2).join(' | '));
  await ctx.close();
}

await browser.close();
server.close();

console.log('');
if (failures.length > 0) {
  console.log(`✗ ${failures.length} 项失败（共 ${checks} 项）：`);
  failures.forEach((f, i) => console.log(`  ${i + 1}. ${f}`));
  process.exit(1);
}
console.log(`✓ ${checks}/${checks} 全部通过（composer-fade）`);
