/**
 * 输入实底底栏（2026-12-02；脚本名沿用 composer-fade 以保持挂链位置不变）。
 *
 * ## 守的是什么
 *
 * 旧实现把输入区绝对定位成「玻璃浮层」，正文从它底下滚过，再用
 * `.tcv2-inputwrap::before` 的渐变 + blur 去遮字。实测这条遮罩顶部
 * 34% 被 mask 抹成全透明：群聊 `@` 成员 chip 恰好落在那一段，正文
 * 从 chip 缝隙与输入卡下缘露出来；余下部分底色只有 8~38%，blur
 * 只降细节不降对比度（项目 A27 自己的结论），灰影仍是字。
 *
 * 现在改成主流 IM 的**布局内实底底栏**：消息滚动区在底栏上沿结束，
 * 正文物理上进不了底栏；成员 chip / 附件行都坐在实底上。
 *
 * 底栏与正文同走**内容面**：两者相邻且同色，深色档才不会有 11 L* 的横带。
 * 抬升只属于附件行 / 输入卡（坐在底栏上的卡片），底栏自己不抬升。
 *
 * ## 断言结构
 *
 * - 静态契约钉「底栏参与布局 + 内容面实底 + 淡顶线 + 无渐隐伪元素」，
 *   并配反向探针（改回 absolute / 去掉实底 / 退回抬升面 / 加回顶线都必须判红）。
 * - 浏览器层在**群聊夹具**里量真实的几何：底栏上沿与滚动区下沿贴合、
 *   成员 chip 全部落在底栏内、底栏底色不透明、`elementFromPoint` 命中的
 *   都是底栏自己的节点。
 * - **明暗两档都量色阶差**：底栏与正文区的 ΔL* ≤ 3。上一轮只看浅色截图
 *   就判绿，而浅色 content/raised 恰好同为 #ffffff（ΔL*=0），深色差
 *   11.2 完全没被覆盖 —— 这条断言专堵这个假绿。
 * - 必须把正文滚到中间再量一次：停在底部时那里是留白，任何实现看着都好。
 * - 附件行插入后底栏应变高、滚动区被挤压变矮，且两者仍严丝合缝。
 *
 * 运行：node scripts/verify-composer-fade.mjs（需先 npm run build）
 */
import { createServer } from 'node:http';
import { readFile, mkdir, access } from 'node:fs/promises';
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
const chatSrc = await readFile(join(ROOT, 'src/pages/ChatPage.tsx'), 'utf8');
const footerStart = css.indexOf('.tcv2-inputwrap {');
const footerBlock = footerStart < 0 ? '' : css.slice(footerStart, css.indexOf('\n}', footerStart) + 2);

const fadeStart = css.indexOf('.tc-chat-fade-bottom {');
const fadeBlock = fadeStart < 0 ? '' : css.slice(fadeStart, css.indexOf('\n}', fadeStart) + 2);

/**
 * 底栏契约（2026-12-03 起）：
 *   ① 底栏**不叠第二层底色**（transparent）—— 底色由会话列提供，否则玻璃态下
 *      底栏比正文略浓，底部渐隐的终点与底栏对不上，出现一条淡接缝；
 *   ② 顶部分隔线不存在；
 *   ③ 旧的 ::before 遮罩不许回来；
 *   ④ 正文滚动区挂 `tc-chat-fade-bottom`，底部留白与渐隐同高（滚到底最后一行可读）。
 */
function isDockedFooter(block, fade, src) {
  return /background-color:\s*transparent/.test(block)
    && !/border(?:-top)?:\s*1px solid/.test(block)
    && !/\.tcv2-inputwrap::before/.test(css)
    && /ref=\{inputWrapRef\}[^>]*className="relative shrink-0"/.test(src)
    && !/paddingBottom:\s*inputHeight/.test(src)
    && !/absolute inset-x-0 bottom-0/.test(src)
    && /className="tc-chat-fade-bottom[^"]*"/.test(src)
    && /(^|\n)\s*mask-image:\s*linear-gradient/.test(fade)
    && /padding-bottom:\s*var\(--tc-chat-fade-h\)/.test(fade)
    && /--tc-chat-fade-h:\s*40px/.test(fade);
}
ok(isDockedFooter(footerBlock, fadeBlock, chatSrc), 'A-1 输入区是布局内底栏：不叠第二层底色、无分隔线，正文底部有渐隐');
ok(
  !isDockedFooter(footerBlock, fadeBlock, chatSrc.replace('className="relative shrink-0"', 'className="absolute inset-x-0 bottom-0 z-10"')),
  'A-2 反向探针：改回绝对浮层必须判红'
);
ok(
  !isDockedFooter(footerBlock, fadeBlock, chatSrc.replace('tc-chat-fade-bottom ', '')),
  'A-3 反向探针：去掉底部渐隐必须判红',
  '没有渐隐就又回到硬切'
);
ok(
  !isDockedFooter(footerBlock.replace('background-color: transparent', 'background-color: var(--tc-surface-content)'), fadeBlock, chatSrc),
  'A-4 反向探针：底栏重新叠一层内容面必须判红',
  '玻璃态下会与渐隐终点错色'
);
ok(
  !isDockedFooter(footerBlock.replace('  position: relative;', '  position: relative;\n  border-top: 1px solid var(--tc-edge);'), fadeBlock, chatSrc),
  'A-5 反向探针：加回顶部分隔线必须判红',
  '线会把底栏从正文里切出来'
);
ok(
  !isDockedFooter(footerBlock, fadeBlock.replace('  mask-image:', '  /* mask-image:'), chatSrc),
  'A-6 反向探针：去掉 mask 必须判红',
  '探针仍绿 = 渐隐断言没钉住'
);

/* ── 夹具：群聊 + 足够长的正文 ───────────────────────────────── */
const AGENTS = [
  {
    id: 'hermes', name: 'Hermes', vendor: 'Nous Research', kind: 'acp', icon: 'hermes',
    color: '#5F5E5A', description: '多 provider 网关型 Agent',
    capabilities: ['chat'], status: { availability: 'ready' },
  },
  {
    id: 'codex', name: 'Codex', vendor: 'OpenAI', kind: 'sdk', icon: 'codex',
    color: '#5F5E5A', description: '命令行 Agent',
    capabilities: ['chat'], status: { availability: 'ready' },
  },
];
const SID = 's-dock';
const SESSION = {
  // 服务端把 agent_ids 存成 JSON 字符串，前端 parseAgentIds 也只认字符串
  id: SID, title: 'Hermes, Codex', kind: 'group',
  agent_ids: JSON.stringify(['hermes', 'codex']),
  orchestration: 'dispatch', model: '', created_at: new Date().toISOString(),
};
const MESSAGES = Array.from({ length: 14 }, (_, i) => ({
  id: `m${i}`,
  role: i % 2 === 0 ? 'user' : 'assistant',
  content: `第 ${i + 1} 段：${'这是一段用来把滚动区填满的正文，模拟真实对话里长回答滚到输入底栏上沿的效果。'.repeat(3)}`,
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
  await gotoReady(page, `${base}/chat/${SID}`);
  await page.waitForSelector('.tcv2-inputwrap', { timeout: 8000 });
  await page.waitForSelector('[data-mention-name]', { timeout: 8000 });
  await page.waitForTimeout(800);

  const measure = () => page.evaluate(() => {
    const alpha = s => {
      const m = s.match(/rgba?\(([^)]+)\)/);
      if (!m) return 1;
      const parts = m[1].split(',').map(Number);
      return parts.length > 3 ? parts[3] : 1;
    };
    /* 相对亮度 → CIE L*。用于量化「底栏 vs 正文」的色阶差，不靠肉眼。
       阈值取 ΔL* ≤ 3：浅色档两者同为 #ffffff（Δ=0），深色档两者同为
       #151517（Δ=0）；退回 raised 时深色差 11.2 必须被这一条抓红。 */
    const luminance = s => {
      const m = s.match(/rgba?\(([^)]+)\)/);
      if (!m) return 0;
      const rgb = m[1].split(',').slice(0, 3).map(Number).map(v => v / 255)
        .map(v => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
      return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
    };
    const lstar = s => {
      const y = luminance(s);
      return y > 0.008856 ? 116 * Math.cbrt(y) - 16 : 903.3 * y;
    };
    const footer = document.querySelector('.tcv2-inputwrap');
    const scroll = document.querySelector('[data-chat-scroll]');
    const fr = footer.getBoundingClientRect();
    const sr = scroll.getBoundingClientRect();
    const cs = getComputedStyle(footer);
    const chips = [...document.querySelectorAll('[data-mention-name]')].map(c => c.getBoundingClientRect());
    const hits = [[0.5, 6], [0.5, fr.height / 2], [0.5, fr.height - 6]].map(([fx, dy]) => {
      const el = document.elementFromPoint(fr.left + fr.width * fx, fr.top + dy);
      return !!el && footer.contains(el);
    });
    /* 正文区的底色：滚动区自身可能是透明的，往上找到第一个有底色的祖先。
       取不到就记 null，让断言红在「量不到」而不是给一个假绿的数。 */
    const resolveBg = start => {
      for (let el = start; el && el !== document.documentElement; el = el.parentElement) {
        const bg = getComputedStyle(el).backgroundColor;
        if (alpha(bg) >= 0.99) return bg;
      }
      return null;
    };
    const effAlpha = start => {
      let inv = 1;
      for (let el = start; el && el !== document.documentElement; el = el.parentElement) {
        inv *= 1 - alpha(getComputedStyle(el).backgroundColor);
        if (1 - inv > 0.995) break;
      }
      return Number((1 - inv).toFixed(3));
    };
    const bodyBg = resolveBg(scroll);
    const footerBg = resolveBg(footer);
    const scrollCs = getComputedStyle(scroll);
    return {
      pageOpen: document.querySelectorAll('[data-msg-list]').length > 0,
      gap: fr.top - sr.bottom,
      ownAlpha: alpha(cs.backgroundColor),
      effAlpha: effAlpha(footer),
      borderTop: cs.borderTopWidth,
      borderColor: cs.borderTopColor,
      footerBg,
      bodyBg,
      deltaL: footerBg && bodyBg ? Math.abs(lstar(footerBg) - lstar(bodyBg)) : null,
      fadeMask: scrollCs.maskImage || scrollCs.webkitMaskImage,
      fadePad: scrollCs.paddingBottom,
      before: getComputedStyle(footer, '::before').content,
      chips: chips.length,
      chipsInside: chips.every(r => r.top >= fr.top - 1 && r.bottom <= fr.bottom + 1),
      hits,
      footerH: fr.height,
      scrollH: sr.height,
    };
  });

  const m0 = await measure();
  ok(m0.pageOpen, `${theme}: 页面真的打开了（不是白屏）`);
  ok(Math.abs(m0.gap) <= 2, `${theme}: 底栏上沿与滚动区下沿贴合`, `gap=${m0.gap.toFixed(1)}px`);
  ok(m0.ownAlpha === 0, `${theme}: 底栏不叠第二层底色（底色由会话列提供）`, `own alpha=${m0.ownAlpha}`);
  ok(m0.effAlpha >= 0.99, `${theme}: 底栏位置的有效底色不透明`, `eff alpha=${m0.effAlpha}`);
  ok(m0.borderTop === '0px', `${theme}: 底栏无顶部分隔线（与正文连成一片）`, m0.borderTop);
  ok(/linear-gradient/.test(m0.fadeMask || ''), `${theme}: 正文底部渐隐生效`, m0.fadeMask);
  ok(m0.fadePad === '40px', `${theme}: 底部留白与渐隐同高（滚到底最后一行可读）`, m0.fadePad);
  ok(!!m0.bodyBg, `${theme}: 正文区底色量得到（不是假绿）`, m0.bodyBg || 'null');
  ok(
    m0.deltaL !== null && m0.deltaL <= 3,
    `${theme}: 底栏与正文色阶差 ΔL* ≤ 3（深色横带/浅色白块都堵住）`,
    `ΔL*=${m0.deltaL === null ? 'null' : m0.deltaL.toFixed(2)} footer=${m0.footerBg} body=${m0.bodyBg}`
  );
  ok(m0.before === 'none', `${theme}: 旧的渐隐伪元素已移除`, m0.before);
  ok(m0.chips >= 2 && m0.chipsInside, `${theme}: 群聊成员 chip 全部坐在底栏内`, `${m0.chips} 颗`);
  ok(m0.hits.every(Boolean), `${theme}: 底栏内命中的都是底栏自己的节点`, JSON.stringify(m0.hits));
  await page.screenshot({ path: join(OUT, `composer-dock-${theme}-plain.png`) });

  /* 滚到中间：只有正文真的走到底栏上沿时才证明没有覆盖透字 */
  await page.evaluate(() => {
    const scroll = document.querySelector('[data-chat-scroll]');
    if (scroll) scroll.scrollTop = scroll.scrollHeight * 0.62;
  });
  await page.waitForTimeout(500);
  const m1 = await measure();
  ok(Math.abs(m1.gap) <= 2, `${theme}: 滚动中底栏仍与滚动区贴合`, `gap=${m1.gap.toFixed(1)}px`);
  ok(m1.chips >= 2 && m1.chipsInside && m1.hits.every(Boolean), `${theme}: 滚动中成员 chip 仍不透正文`);
  await page.screenshot({ path: join(OUT, `composer-dock-${theme}-scrolled.png`) });

  /* 插入附件行：底栏变高、滚动区被挤压变矮，二者仍严丝合缝 */
  await page.evaluate(() => {
    const fake = document.createElement('div');
    fake.className = 'tcv2-glassrow';
    fake.dataset.fakeAttachment = '1';
    fake.style.height = '56px';
    document.querySelector('.tcv2-inputwrap > .tc-chat-column').prepend(fake);
  });
  await page.waitForTimeout(600);
  const m2 = await measure();
  ok(m2.footerH > m0.footerH + 40, `${theme}: 附件行出现后底栏变高`, `${m0.footerH.toFixed(0)} → ${m2.footerH.toFixed(0)}`);
  ok(m2.scrollH < m0.scrollH - 30, `${theme}: 滚动区随之被挤压（不是加等高留白）`, `${m0.scrollH.toFixed(0)} → ${m2.scrollH.toFixed(0)}`);
  ok(Math.abs(m2.gap) <= 2, `${theme}: 变高后仍无缝`, `gap=${m2.gap.toFixed(1)}px`);
  await page.screenshot({ path: join(OUT, `composer-dock-${theme}-attachment.png`) });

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
console.log(`✓ ${checks}/${checks} 全部通过（composer-dock）`);
