/**
 * 能力档（P2）的界面验证：资料页必须把「声明」和「观测」分开显示。
 *
 * 为什么必须用浏览器实测：这一行字的意义全在「用户能不能看见」。
 * 后端把 observed 算对了、接口把它带回来了，只要资料页不渲染或者
 * 字号掉回浏览器默认值，「清单说它有思考、实际一次没给过」这件事
 * 对用户仍然是不存在的。
 *
 * 三份夹具刻意覆盖三种状态：
 *   [1] 声明 3 项、观测到 2 项      → 每个 chip 带 data-observed，正文列出实际给出的
 *   [2] 声明了、最近一次一项都没出现 → 明说「一项都没出现」，不是留空
 *   [3] 还没跑过（没有观测记录）     → **不写** data-observed、不显示那一行
 *                                      （「不知道」不能画成「观察到 0 项」）
 *
 * 运行：node scripts/verify-a126-capability-ui.mjs（需先 npm run build）
 */
import { createServer } from 'node:http';
import { readFile, mkdir } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { chromium } from 'playwright-core';

const ROOT = process.cwd();
const DIST = join(ROOT, 'dist');
const OUT = join(ROOT, '.render-check', 'a126');
import { resolveChromePath } from './lib/chrome.mjs';
const CHROME = resolveChromePath();
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json',
};

let pass = 0;
let fail = 0;
const ok = (cond, name, extra = '') => {
  if (cond) { pass++; console.log(`  ✓ ${name}${extra ? `  [${extra}]` : ''}`); }
  else { fail++; console.log(`  ✗ ${name}${extra ? `  [${extra}]` : ''}`); }
};

const KEY = { engine: 'codex', model: 'gpt-5', gateway: 'official:chatgpt.com' };
const AGENTS = [
  {
    id: 'codex', name: 'Codex', vendor: 'OpenAI', kind: 'cli', icon: 'codex',
    color: '#0EC8A9', description: 'x', capabilities: ['code', 'tools'],
    // 声明了 thinking_summary / tool / usage；usage 这一轮没出现
    eventCapabilities: ['thinking', 'thinking_summary', 'tool', 'usage', 'cost', 'permission'],
    observedCapabilities: { key: KEY, declared: ['thinking', 'thinking_summary', 'tool', 'usage', 'cost', 'permission'], observed: ['thinking_summary', 'tool'], updatedAt: Date.now() },
    // 2026-11-26 能力概览收口：带两条有描述的 skills，测「展开说明」交互
    skills: [
      { id: 'skill-a', name: '代码评审', description: '对当前工作区做一次结构化评审', tags: ['review', 'git'] },
      { id: 'skill-b', name: '跑测试', description: '在沙箱里执行测试并汇总失败项' },
    ],
    status: { availability: 'ready', version: '1' },
  },
  {
    id: 'claude', name: 'Claude Code', vendor: 'Anthropic', kind: 'cli', icon: 'claude',
    color: '#D97757', description: 'x', capabilities: ['code'],
    eventCapabilities: ['thinking', 'tool'],
    // 声明了两项，最近一次只回了纯文本
    observedCapabilities: { key: { engine: 'claude', model: 'opus', gateway: 'local:cli' }, observed: [], updatedAt: Date.now() },
    status: { availability: 'ready', version: '1' },
  },
  {
    id: 'newbie', name: '新接的 Agent', vendor: 'v', kind: 'cli', icon: 'workbuddy',
    color: '#7C5CFF', description: 'x', capabilities: ['chat'],
    eventCapabilities: ['tool'],
    // 从没跑过：没有 observedCapabilities
    // 2026-11-26：一条只有名字的 skill ——「展开说明」不许对裸名字渲染（假控件）
    skills: [{ id: 'skill-bare', name: '只返回回答' }],
    status: { availability: 'ready', version: '1' },
  },
];
const SESSIONS = [{
  id: 's1', title: '会话', agent_id: 'codex', model: 'gpt-5',
  created_at: new Date(Date.now() - 60000).toISOString(),
}];

const server = createServer(async (req, res) => {
  const url = (req.url || '/').split('?')[0];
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
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
await ctx.route('**/api/**', async route => {
  const url = route.request().url();
  const json = o => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(o) });
  if (/\/api\/agents(\/probe)?(\?|$)/.test(url)) return json({ agents: AGENTS });
  if (/\/api\/models/.test(url)) return json({ models: [{ modelId: 'gpt-5', name: 'GPT-5' }] });
  if (/\/api\/user-profile/.test(url)) return json({ nickname: '', avatar: '' });
  if (/\/api\/sessions/.test(url)) return json({ sessions: SESSIONS, messages: [] });
  return json({});
});
const page = await ctx.newPage();
const errors = [];
page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
page.on('pageerror', e => errors.push(String(e)));

async function openDetail(id) {
  await page.goto(base + '/', { waitUntil: 'networkidle' });
  await page.waitForTimeout(900);
  await page.locator('button[aria-label="通讯录"]').click();
  await page.waitForTimeout(700);
  const row = page.locator(`[data-agent-row="${id}"]`);
  const found = (await row.count()) === 1;
  if (!found) throw new Error(`找不到 ${id} 的资料入口`);
  await row.click();
  await page.waitForTimeout(600);
}

const readChips = () => page.evaluate(() => {
  const sec = document.querySelector('[data-agent-event-capabilities]');
  if (!sec) return null;
  const chips = [...sec.querySelectorAll('[data-event-capability]')].map(el => ({
    key: el.getAttribute('data-event-capability'),
    supported: el.getAttribute('data-supported'),
    observed: el.getAttribute('data-observed'),
  }));
  const p = sec.querySelector('[data-observed-capabilities]');
  return {
    chips,
    note: p?.textContent ?? null,
    noteSize: p ? getComputedStyle(p).fontSize : null,
    noteColor: p ? getComputedStyle(p).color : null,
  };
});

// ============= [1] 声明 3 项 / 观测到 2 项 =============
console.log('\n[1] Codex：声明与观测并排');
try {
  await openDetail('codex');
  const got = await readChips();
  ok(!!got, '资料页有「过程能力」区块');
  if (got) {
    // 手写契约：原 7 项 + B1 新增 6 项原生旁流 = 13。不从被测模块派生（§34）。
    ok(got.chips.length === 13, '十三项能力全都列出来（含 B1 六类旁流）', `实际 ${got.chips.length}`);
    const by = Object.fromEntries(got.chips.map(c => [c.key, c]));
    ok(by.thinking_summary?.supported === '1', '声明：思考摘要 = 支持');
    ok(by.thinking_summary?.observed === '1', '观测：思考摘要确实出现过');
    ok(by.tool?.observed === '1', '观测：工具调用确实出现过');
    ok(by.usage?.supported === '1' && by.usage?.observed === '0', '声明有、观测无：用量统计 data-observed=0');
    ok(by.thinking?.observed === '0', '未出现的能力一律 data-observed=0');
    ok(!!got.note, '有「最近一次运行」这一行');
    ok(/gpt-5/.test(got.note ?? '') && /official:chatgpt\.com/.test(got.note ?? ''),
      '这一行写明模型与网关（三元组里的两段）', (got.note ?? '').slice(0, 80));
    ok(/思考摘要/.test(got.note ?? '') && /工具调用/.test(got.note ?? ''), '按中文名列出实际给出的能力');
    ok(!/用量统计/.test((got.note ?? '').replace(/.*实际给出：/, '')), '没出现的能力不列进「实际给出」');
    // 字号必须落在设计刻度上（辅助信息 12px），不能掉回浏览器默认
    ok(got.noteSize === '12px', '说明行字号 = 12px（辅助信息档）', got.noteSize ?? '');
    await page.screenshot({ path: join(OUT, 'codex-observed.png') });
  }
} catch (e) {
  ok(false, '[1] 用例异常', String(e).slice(0, 160));
}

// ============= [2] 声明了、最近一次一项都没出现 =============
console.log('\n[2] Claude：声明与观测不一致时要说出来');
try {
  await openDetail('claude');
  const got = await readChips();
  ok(!!got?.note, '有观测记录 → 显示说明行');
  ok(/一项都没出现/.test(got?.note ?? ''), '空观测写成「一项都没出现」，而不是留空', (got?.note ?? '').slice(0, 60));
  ok(got?.chips.every(c => c.observed === '0'), '所有 chip 的 data-observed 都是 0');
  ok(got?.chips.find(c => c.key === 'tool')?.supported === '1', '声明仍然是「支持」（声明不被观测结果改写）');
  await page.screenshot({ path: join(OUT, 'claude-none-observed.png') });
} catch (e) {
  ok(false, '[2] 用例异常', String(e).slice(0, 160));
}

// ============= [3] 从没跑过 =============
console.log('\n[3] 新 Agent：没有记录就不许假装有');
try {
  await openDetail('newbie');
  const got = await readChips();
  ok(!!got, '没有观测记录时，声明区块照常渲染');
  ok(got?.note === null, '不显示「最近一次运行」那一行');
  ok(got?.chips.every(c => c.observed === null), '不写 data-observed（不知道 ≠ 观察到 0 项）');
  const bareSkill = await page.evaluate(() => {
    const row = document.querySelector('[data-agent-skills]');
    return { present: !!row, toggle: !!row?.querySelector('[data-skills-detail-toggle]') };
  });
  ok(bareSkill.present, '裸名字任务行照常渲染');
  ok(!bareSkill.toggle, '没有可展开内容时不渲染「展开说明」（假控件比没有更糟）');
} catch (e) {
  ok(false, '[3] 用例异常', String(e).slice(0, 160));
}

// ============= [5] 能力概览折叠交互（2026-11-26 收口）============
/**
 * 两个板块合并成「能力概览」后，默认态只露结论：不支持项收进
 * 「+N 项不支持」，任务描述收进「展开说明」。这两次点击要真的展开、
 * 再点真的收起 —— 且 [1] 的 DOM 契约（13 个 chip 全在）不因折叠而缺失。
 */
console.log('\n[5] 能力概览：折叠与展开交互');
try {
  await openDetail('codex');
  ok(
    await page.evaluate(() => !!document.querySelector('[data-agent-capability-overview]')),
    '能力概览区块存在（两个板块已合并）',
  );
  const collapsed = await page.evaluate(() => {
    const vis = el => el && getComputedStyle(el).display !== 'none';
    const sec = document.querySelector('[data-agent-event-capabilities]');
    const chips = [...sec.querySelectorAll('[data-event-capability]')];
    const skills = [...document.querySelectorAll('[data-agent-skill]')];
    const details = [...document.querySelectorAll('[data-skill-detail]')];
    return {
      domCount: chips.length,
      visibleCount: chips.filter(vis).length,
      unsupportedHidden: chips.filter(c => c.getAttribute('data-supported') === '0').every(c => !vis(c)),
      toggle: !!document.querySelector('[data-caps-unsupported-toggle]'),
      skillRows: skills.length,
      skillBackgrounds: skills.map(el => getComputedStyle(el).backgroundColor),
      skillTops: skills.map(el => Math.round(el.getBoundingClientRect().top)),
      detailCount: details.length,
      descHidden: details.length > 0 && details.every(d => !vis(d)),
      skillToggle: !!document.querySelector('[data-skills-detail-toggle]'),
    };
  });
  ok(collapsed.domCount === 13 && collapsed.visibleCount === 6, '默认态：13 个 chip 都在 DOM，只露 6 个支持项（B1 六项未声明故收起）', `${collapsed.visibleCount}/${collapsed.domCount}`);
  ok(collapsed.unsupportedHidden, '不支持项默认视觉收起');
  ok(collapsed.toggle, '有「+N 项不支持」展开钮');
  ok(collapsed.skillRows === 2, '两条任务名默认可见', String(collapsed.skillRows));
  ok(
    collapsed.skillBackgrounds.length === 2 &&
      collapsed.skillBackgrounds.every(bg => bg && bg !== 'transparent' && bg !== 'rgba(0, 0, 0, 0)'),
    '任务名是带底纹的块状 chip（非裸文字）',
    JSON.stringify(collapsed.skillBackgrounds),
  );
  ok(
    collapsed.skillTops.length === 2 && collapsed.skillTops[0] === collapsed.skillTops[1],
    '两条任务名横向同排',
    JSON.stringify(collapsed.skillTops),
  );
  ok(collapsed.detailCount === 2, '两条任务描述都在 DOM（折叠只用 hidden 类）', String(collapsed.detailCount));
  ok(collapsed.skillToggle, '有「展开说明」钮');
  ok(collapsed.descHidden, '任务描述默认收起');

  await page.click('[data-caps-unsupported-toggle]');
  await page.click('[data-skills-detail-toggle]');
  const expanded = await page.evaluate(() => {
    const vis = el => el && getComputedStyle(el).display !== 'none';
    const chips = [...document.querySelectorAll('[data-agent-event-capabilities] [data-event-capability]')];
    return {
      unsupportedVisible: chips.filter(c => c.getAttribute('data-supported') === '0').every(vis),
      toggleText: document.querySelector('[data-caps-unsupported-toggle]')?.textContent ?? '',
      descVisible: [...document.querySelectorAll('[data-skill-detail]')].filter(vis).length,
      skillToggleText: document.querySelector('[data-skills-detail-toggle]')?.textContent ?? '',
    };
  });
  ok(expanded.unsupportedVisible, '点开后不支持项可见');
  ok(expanded.toggleText === '收起', '展开钮变成「收起」', expanded.toggleText);
  ok(expanded.descVisible === 2, '点开后两条任务描述都可见', String(expanded.descVisible));
  ok(expanded.skillToggleText === '收起说明', '说明钮变成「收起说明」', expanded.skillToggleText);

  await page.click('[data-skills-detail-toggle]');
  const reCollapsed = await page.evaluate(() => {
    const vis = el => el && getComputedStyle(el).display !== 'none';
    const details = [...document.querySelectorAll('[data-skill-detail]')];
    return details.length === 2 && details.every(d => !vis(d));
  });
  ok(reCollapsed, '再点一次描述重新收起');
  await page.screenshot({ path: join(OUT, 'capability-overview-expanded.png') });
} catch (e) {
  ok(false, '[5] 用例异常', String(e).slice(0, 160));
}

// ============= [4] A159：擅长领域标签在深色下必须看得清 =============
/**
 * 截图反馈的原点：CAPABILITY_META.chat 是近黑 #1F1F1F，深色主题下
 * 「问答」两个字几乎消失。这里不只看颜色值，而是**把 chip 的同色底
 * 合成到它的实际背景上**再算对比度 —— 只看文字色会漏掉「底也跟着变浅」
 * 的那一半。
 */
console.log('\n[4] 深色主题：擅长领域标签可读');
try {
  const readCapabilityChips = () => page.evaluate(() => {
    const parse = s => {
      // 普通 hex / var(--hex) 走 rgb(a)；color-mix() 的结果在 Chrome 里序列化成
      // color(srgb r g b / a)（分量是 0~1 浮点），两种都要认，否则 alpha 会被
      // 读成 0，chip 的底色被当成不存在。
      let m = s.match(/rgba?\(\s*([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?\s*\)/);
      if (m) return { rgb: [+m[1], +m[2], +m[3]], a: m[4] === undefined ? 1 : Number(m[4]) };
      m = s.match(/color\(srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+))?\)/);
      if (m) {
        return {
          rgb: [+m[1], +m[2], +m[3]].map(x => Math.round(x * 255)),
          a: m[4] === undefined ? 1 : Number(m[4]),
        };
      }
      return null;
    };
    const solidBgOf = el => {
      for (let p = el.parentElement; p; p = p.parentElement) {
        const c = parse(getComputedStyle(p).backgroundColor);
        if (c && c.a >= 0.99) return c.rgb;
      }
      return [255, 255, 255];
    };
    const chips = [...document.querySelectorAll('[data-capability]')].map(el => {
      const cs = getComputedStyle(el);
      const fg = parse(cs.color);
      const own = parse(cs.backgroundColor);
      const base = solidBgOf(el);
      const bg = own
        ? [0, 1, 2].map(i => Math.round(own.rgb[i] * own.a + base[i] * (1 - own.a)))
        : base;
      return {
        key: el.getAttribute('data-capability'),
        text: (el.textContent || '').trim(),
        fg: fg?.rgb ?? null,
        bg,
        alpha: own?.a ?? 0,
      };
    });
    return { dark: document.documentElement.classList.contains('dark'), chips };
  });

  const lum = rgb => {
    const ch = rgb.map(c => {
      const s = c / 255;
      return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2];
  };
  const contrast = (a, b) => {
    const x = lum(a), y = lum(b);
    return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
  };

  // 先显式固定浅色读一遍，作为「颜色确实随主题切换」的对照
  await page.evaluate(() => localStorage.setItem('theme', 'light'));
  await openDetail('codex');
  const light = await readCapabilityChips();
  ok(!light.dark, '浅色对照：<html> 没有 .dark');
  ok(light.chips.length === 2, '「擅长领域」两个标签都在', `实际 ${light.chips.length}`);

  await page.evaluate(() => localStorage.setItem('theme', 'dark'));
  await openDetail('codex');
  const dark = await readCapabilityChips();
  ok(dark.dark, '深色主题已生效（<html>.dark）');
  ok(dark.chips.length === 2, '深色下标签数量不变', `实际 ${dark.chips.length}`);
  ok(
    dark.chips.every(c => c.alpha > 0 && c.alpha < 0.2),
    '标签底色是 color-mix 的同色淡底（不是拼十六进制后缀）',
    dark.chips.map(c => `${c.key}:${c.alpha}`).join(' ')
  );
  const lightFg = Object.fromEntries(light.chips.map(c => [c.key, c.fg]));
  ok(
    dark.chips.every(c => lightFg[c.key] && c.fg && c.fg.join() !== lightFg[c.key].join()),
    '标签文字色随主题切换（不是写死的浅色 hex）',
    dark.chips.map(c => `${c.key}: ${lightFg[c.key]} → ${c.fg}`).join(' | ')
  );
  for (const c of dark.chips) {
    const r = c.fg ? contrast(c.fg, c.bg) : 0;
    ok(r >= 4.5, `深色「${c.text}」标签对比度 ≥4.5:1`, `${c.fg} on rgb(${c.bg}) = ${r.toFixed(2)}:1`);
  }
  await page.screenshot({ path: join(OUT, 'capability-chips-dark.png') });
} catch (e) {
  ok(false, '[4] 用例异常', String(e).slice(0, 160));
}

ok(errors.length === 0, '无控制台错误', errors.slice(0, 2).join(' | ') || 'clean');

await browser.close();
server.close();
console.log(`\n能力档界面：${pass}/${pass + fail} 通过`);
process.exit(fail ? 1 : 0);
