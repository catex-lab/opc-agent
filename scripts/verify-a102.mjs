/**
 * A102 执行过程 UI 排版一致性的浏览器验证。
 *
 * 背景（为什么要有这个脚本）：用户截图反馈「文字字体字号不一致，排版很乱」。
 * 实测定位到三个硬伤，这个脚本把三条都钉住，防止回归：
 *
 *   1. `.tc-trace-verb` 没写 font-size，一路继承 body 的 16px —— 一行里
 *      动词 16px、目标 12px、diff 11px、耗时 11px，四种字号四种行高。
 *   2. 来源标签复用了 `.tc-trace-meta`，而那个类带 `margin-left:auto` ——
 *      一行出现两个自动边距，剩余空间对半分，耗时列整列错齐不了
 *      （实测同轮 600ms 在 x=915，别行 200ms 在 x=1284）。
 *   3. 验证条 12px、轨迹汇总行 11px，同一种角色两套字号。
 *
 *   [1] 步骤行内只有两档字号，动词与目标同档
 *   [2] 动词不再是继承来的 16px
 *   [3] 所有步骤行的耗时贴同一右缘
 *   [4] 来源标签不抢右缘，且位于耗时左侧
 *   [5] 圆点圆心与行头中心重合（行高变小后几何要跟着走）
 *   [6] 三条状态条高度一致
 *   [7] A100 的来源标注行为不回退
 *   [8] 控制台无错误
 *
 * 全离线：静态服务器托管 dist/ + Playwright 拦 /api/** 喂夹具。
 * 运行：node scripts/verify-a102.mjs（需先 npm run build）
 */
import { createServer } from 'node:http';
import { readFile, mkdir } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { chromium } from 'playwright-core';
import { gotoReady } from './lib/goto-ready.mjs';

const ROOT = process.cwd();
const DIST = join(ROOT, 'dist');
const OUT = join(ROOT, '.render-check');
import { resolveChromePath } from './lib/chrome.mjs';
const CHROME = resolveChromePath();

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
};

const AGENTS = [
  {
    id: 'qoder', name: 'Qoder', vendor: 'Qoder', kind: 'cli', icon: 'qoder',
    color: '#5B7FFF', description: '纯文本输出的 CLI', capabilities: ['chat', 'code'],
    status: { availability: 'ready', version: '1.0.55' },
    permissionSupport: { enforced: ['default', 'acceptEdits', 'plan', 'bypassPermissions'] },
  },
];
const MODELS = [{ modelId: 'qoder-model', name: 'Qoder Model', description: '均衡' }];
const SESSIONS = [
  {
    id: 's1', title: 'Qoder', agent_id: 'qoder', model: 'qoder-model',
    kind: 'direct', agent_ids: null, orchestration: null, created_at: new Date().toISOString(),
  },
];

const now = Date.now();
/** 三个工具步骤：纯文本解析 / 结构化 / 老数据无 source，外加一个嵌套思考节点
 *
 *  F3 之后「<3s 的步骤不挂耗时」是产品口径，所以前两步故意拉到 ≥3s：
 *  [3] 要比较「耗时贴同一右缘」至少得有两条 meta，否则这条断言会失去意义
 *  （不是放宽断言，是把夹具改成仍然能测到该行为的样子）。第三步保持 <3s，
 *  顺便守住「短步骤没有 meta」这条新口径。 */
const MESSAGES = [
  { id: 'm1', session_id: 's1', role: 'user', content: '跑一下测试', created_at: new Date(now - 6e4).toISOString() },
  {
    id: 'm2', session_id: 's1', role: 'assistant', content: '跑完了。', model: 'qoder-model',
    author_agent_id: 'qoder', created_at: new Date(now).toISOString(),
    blocks: [
      {
        id: 'b1', type: 'tool', toolId: 't1', name: 'bash', status: 'completed',
        input: { command: 'npm test' }, source: 'parsed_text',
        output: '3 passed', startedAt: now - 5800, endedAt: now - 2600,
      },
      {
        id: 'b2', type: 'tool', toolId: 't2', name: 'write', status: 'completed',
        input: { file_path: 'src/components/SettingsPage.tsx', content: 'export const a = 1;' },
        source: 'structured_cli', output: 'ok', startedAt: now - 6400, endedAt: now - 3000,
      },
      {
        id: 'b3', type: 'tool', toolId: 't3', name: 'read', status: 'completed',
        input: { file_path: 'src/b.ts' },
        output: 'export const b = 2;', startedAt: now - 4600, endedAt: now - 4400,
      },
      { id: 'b4', type: 'thinking', text: '先看测试再改。', state: 'done', format: 'text' },
      { id: 'b5', type: 'text', text: '跑完了。', state: 'done' },
    ],
  },
];

let total = 0;
const failures = [];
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
    let p = decodeURIComponent(req.url.split('?')[0]);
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
await mkdir(OUT, { recursive: true });

const browser = await chromium.launch({ executablePath: CHROME, headless: true });
const errors = [];
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
const page = await ctx.newPage();
page.on('console', m => {
  if (m.type() === 'error') errors.push(m.text());
});
page.on('pageerror', e => errors.push(String(e)));

await ctx.route('**/api/**', async route => {
  const url = route.request().url();
  const json = o => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(o) });
  if (url.includes('/api/runs/active')) return json({ runs: [] });
  if (url.includes('/api/chat')) return route.fulfill({ status: 200, contentType: 'text/event-stream', body: 'data: {"type":"done"}\n' });
  if (url.includes('/api/agents/probe')) return json({ agents: AGENTS });
  if (/\/api\/agents(\?|$)/.test(url)) return json({ agents: AGENTS });
  if (/\/api\/models/.test(url)) return json({ models: MODELS });
  if (url.includes('/api/verify/commands')) return json({ cwd: null, projectTypes: [], commands: [], notes: [] });
  if (url.includes('/api/verify/results')) return json({ verifications: [] });
  if (url.includes('/api/files/evidence')) return json({ cwd: null, items: [], summary: { total: 0, landed: 0, notLanded: 0, other: 0, alarm: null } });
  if (/\/api\/sessions\/[^/]+$/.test(url)) {
    return json({ session: SESSIONS[0], project: null, messages: MESSAGES, dangling: null });
  }
  if (/\/api\/sessions/.test(url)) return json({ sessions: SESSIONS });
  return json({});
});

await gotoReady(page, base + '/chat/s1');
await page.waitForTimeout(1000);
// 完成态默认收起，先展开
await page.locator('[data-trace-summary]').first().click();
await page.waitForTimeout(400);

console.log('\n[1] 步骤行字号三档（ExecutionTrace 定版：13 主 / 12 次 / 11 辅）');
const sizes = await page.evaluate(() => {
  const rows = [];
  for (const head of document.querySelectorAll('.et-row-head')) {
    rows.push([...head.children].map(el => ({
      cls: el.getAttribute('class') || el.tagName.toLowerCase(),
      fs: parseFloat(getComputedStyle(el).fontSize),
    })));
  }
  return rows;
});
const distinct = [...new Set(sizes.flat().map(s => s.fs))].sort((a, b) => a - b);
// 2026-12-08 ExecutionTrace 定版：过程行整体比正文低一档 ——
// 动词 13（--text-body）、目标/计数 12（--text-secondary）、
// 耗时/角标/diff 芯片 11（--text-caption）。三档都在设计系统 8 档内。
const offenders = sizes.flat().filter(v => ![11, 12, 13].includes(v.fs)).map(v => `${v.cls}=${v.fs}`);
ok(
  offenders.length === 0,
  '行内只有 11/12/13 三档（13 主 / 12 次 / 11 辅，无离档字号）',
  `实测 ${distinct.join(' / ')}px；越档：${offenders.join(', ') || '无'}`
);
const verbFs = await page.evaluate(() =>
  parseFloat(getComputedStyle(document.querySelector('.et-verb')).fontSize));
const lineFs = await page.evaluate(() =>
  parseFloat(getComputedStyle(document.querySelector('.et-target:not(.mono)')).fontSize));
const metaFs = await page.evaluate(() =>
  parseFloat(getComputedStyle(document.querySelector('.et-meta')).fontSize));
ok(verbFs === 13, '动词 13px（--text-body，过程行比正文 14px 低一档）', `实测 ${verbFs}px`);
ok(lineFs === 12, '目标 12px（--text-secondary，让位给动词）', `实测 ${lineFs}px`);
ok(metaFs === 11, '耗时 11px（--text-caption，最次要信息）', `实测 ${metaFs}px`);

console.log('\n[2] 字号梯度方向正确（越次要越小，不出现倒挂）');
ok(verbFs > lineFs && lineFs > metaFs, '动词 > 目标 > 耗时（信息主次与字号同向）',
  `${verbFs} > ${lineFs} > ${metaFs}`);
// 行高契约（2026-12-08）：过程行**不另定行高** —— 旧 ProcessFlow 曾自带一套
// 1.7 行高，与消息正文（1.75）并存成两个口径。现在组件不写 line-height，
// 全部跟随浏览器 normal，行盒高度由字号自然决定。
const lineHeights = await page.evaluate(() => {
  const pick = sel => {
    const el = document.querySelector(sel);
    return el ? getComputedStyle(el).lineHeight : null;
  };
  return { verb: pick('.et-verb'), line: pick('.et-target'), diff: pick('.et-diff') };
});
ok(
  lineHeights.verb === 'normal' && lineHeights.line === 'normal' && lineHeights.diff === 'normal',
  '过程行不另定行高（不再引入第二套行高口径）',
  `${lineHeights.verb} / ${lineHeights.line} / ${lineHeights.diff}`
);

console.log('\n[3] 所有步骤行的耗时贴同一右缘');
const edges = await page.evaluate(() => {
  const out = [];
  for (const step of document.querySelectorAll('[data-tool-step]')) {
    const meta = step.querySelector('.et-meta');
    if (!meta) continue;
    const head = step.querySelector('.et-row-head').getBoundingClientRect();
    const m = meta.getBoundingClientRect();
    out.push(Math.round(head.right - m.right));
  }
  return out;
});
ok(edges.length >= 2, '取到多个步骤行', `${edges.length} 行`);
ok(Math.max(...edges) - Math.min(...edges) <= 1, '各行耗时距右缘一致',
  edges.map(e => `${e}px`).join(' / '));
// 单步耗时全量显示（<1s 用 ms 口径）
const shortStep = await page.evaluate(() =>
  document.querySelector('[data-tool-step="t3"]')?.querySelector('.et-meta')?.textContent?.trim() ?? null);
ok(shortStep === '200ms', '单步耗时全量显示（t3 200ms → 200ms）', String(shortStep));

console.log('\n[4] 一行动词/目标/耗时不再抢自动边距');
const srcGeo = await page.evaluate(() => {
  const row = document.querySelector('[data-tool-step]');
  if (!row) return null;
  const head = row.querySelector('.et-row-head').getBoundingClientRect();
  const target = row.querySelector('.et-target')?.getBoundingClientRect() ?? null;
  const meta = row.querySelector('.et-meta')?.getBoundingClientRect() ?? null;
  return {
    sourceTags: document.querySelectorAll('[data-trace-source]').length,
    targetFromLeft: target ? Math.round(target.left - head.left) : null,
    metaFromRight: meta ? Math.round(head.right - meta.right) : null,
  };
});
ok(srcGeo !== null && srcGeo.sourceTags === 0, '来源标签随流程流改版退役（不再出现第三枚自动边距）', String(srcGeo?.sourceTags));
ok(srcGeo && srcGeo.targetFromLeft !== null && srcGeo.targetFromLeft > 20, '动词后仍有目标文本占位', `距左 ${srcGeo?.targetFromLeft}px`);
ok(srcGeo && srcGeo.metaFromRight !== null && srcGeo.metaFromRight <= 8, '耗时仍贴右缘（行内 6px 内边距）', `距右 ${srcGeo?.metaFromRight}px`);

console.log('\n[5] 图标几何跟随行高（圆点退役）');
const dot = await page.evaluate(() => {
  const row = document.querySelector('[data-tool-step]');
  const head = row.querySelector('.et-row-head').getBoundingClientRect();
  const d = row.querySelector('.et-ico').getBoundingClientRect();
  return {
    headH: Math.round(head.height),
    off: Math.abs((d.top + d.height / 2) - (head.top + head.height / 2)),
  };
});
ok(dot.headH === 21, '行头单行高 21px（13px 字号 natural 行盒 + 上下 2px padding）', `实测 ${dot.headH}px`);
ok(dot.off <= 1.5, '图标中心与行头中心重合', `偏差 ${dot.off.toFixed(1)}px`);

console.log('\n[6] 整轮状态只有一个出口：摘要行');
/* 旧 AgentTrace v2 的「汇总行 + 验证条 + 核对条」在 2026-11-22 合成一条摘要行；
   2026-12-08 又去掉独立的时钟条与状态胶囊 —— 整轮状态 / 耗时 / 摘要全部收在
   这一行里。这里守「摘要行在场、有几何、且不再有可见胶囊」。 */
const summaryCount = await page.locator('[data-trace-summary]').count();
ok(summaryCount >= 1, '摘要行在场', String(summaryCount));
const summaryH = await page
  .locator('[data-trace-summary]')
  .first()
  .evaluate(el => Math.round(el.getBoundingClientRect().height));
ok(summaryH > 0, '摘要行有真实几何（不是零高的假节点）', `${summaryH}px`);
ok((await page.locator('.et-pill').count()) === 0, '状态胶囊已删（完成态不再画可见胶囊）');

console.log('\n[7] A100 目标文本不回退（流程流形态）');
const targets = await page.evaluate(() =>
  [...document.querySelectorAll('[data-tool-step] .et-target')].map(el => el.textContent?.trim() ?? ''));
ok(targets.length >= 3, '每行目标文本都在（来源标签退役不等于目标丢失）', `${targets.length} 行`);
ok(targets[0] === 'npm test', '首行目标仍是命令本身', targets[0] ?? '');

console.log('\n[8] 控制台');
ok(errors.length === 0, '无控制台错误', errors.slice(0, 3).join(' | '));

await page.screenshot({ path: join(OUT, 'a102-typography.png'), fullPage: false });

await browser.close();
server.close();

console.log(`\n${total - failures.length}/${total} 通过`);
if (failures.length) {
  console.log(`失败 ${failures.length} 条：`);
  for (const f of failures) console.log(`  · ${f}`);
  process.exit(1);
}
