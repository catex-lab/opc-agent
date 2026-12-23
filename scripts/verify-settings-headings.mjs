/**
 * 设置页标题体系一致性闸门（2026-12-23）。
 *
 * 背景：各分区的首行标题此前各写一套 —— h2/h3/h4 + text-lg / text-body-lg /
 * tc-trash-title(15/500)，字号字重 4 种、标题到内容间距 0/4/8/16/17px 五种，
 * 5 个分区的首行是「组名」而不是导航标签，3 个分区根本没有标题；启动与检测页
 * 还把单行设置项的类（.opc-enum-setting，自带 border-top + 17px 内边距）当整页
 * 容器复用，页顶多出一条通栏横线。
 *
 * 现在统一成两个出口（组标题带一个高对比变体）：
 *   .tc-settings-heading      分区标题 = 左侧导航标签，14/600 primary，下边距 12px
 *   .tc-settings-group-title  组标题（次级），12/600 --tc-text-caption，下边距 8px
 *   .tc-settings-group-title--strong  组标题高对比变体（A115，登录分区），档位同上，
 *                             颜色提到 --tc-type-section-color（primary），不破对比度闸门
 *
 * 断言分四组：
 *   [A] 静态契约：标题类存在、旧写法已从设置页组件清掉、整页容器不再复用单行类
 *   [B] 契约分区逐页：首行标题文案 === 导航标签（契约清单）、标签/字号/字重/行高/
 *       下边距完全一致、标题到首块内容恰好 12px、标题上方没有可见内容
 *   [C] 启动与检测专项：根节点无 border-top / 无上内边距，标题贴顶
 *   [D] 组标题：所有组标题同一套档位（12/600/18、下边距 8px）；普通组标题用
 *       --tc-text-caption（与分区标题不同色），--strong 变体用 primary（守 A115 对比度）
 *
 * 期望值来源：导航标签取自 `scripts/lib/settings-sections.mjs` 的契约清单
 * （手写），不从 DOM 反推 —— 否则「标题 = 导航」会变成同义反复。
 *
 * 运行：node scripts/verify-settings-headings.mjs（需先 npm run build）
 */
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import fs from 'node:fs';
import { chromium } from 'playwright-core';
import { resolveChromePath } from './lib/chrome.mjs';
import { orderedLabels } from './lib/settings-sections.mjs';

const ROOT = process.cwd();
const DIST = join(ROOT, 'dist');
const SRC = join(ROOT, 'src');
const CHROME = resolveChromePath();

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
};

const SKILLS = [{ name: 'code-review', tokens: 120, scope: 'global' }];

const failures = [];
const checks = { total: 0 };
function ok(cond, label, detail) {
  checks.total++;
  if (cond) console.log(`  ✓ ${label}${detail ? ` — ${detail}` : ''}`);
  else {
    console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`);
    failures.push(label);
  }
}
const read = rel => fs.readFileSync(join(SRC, rel), 'utf8');
/** 取函数体：从 `function NAME(` 到下一个顶层 `function ` 或文件尾（不依赖 `\n}` 窗口） */
function fnBody(src, name) {
  const start = src.indexOf(`function ${name}(`);
  if (start < 0) return '';
  const rest = src.slice(start + 10);
  const next = rest.search(/\nfunction |\nexport function |\nconst [A-Za-z]+ = \(/);
  return next < 0 ? rest : rest.slice(0, next);
}
/** 取 CSS 规则块（按选择器找第一个 `{ ... }`） */
function cssBlock(css, selector) {
  const i = css.indexOf(`${selector} {`);
  if (i < 0) return '';
  const j = css.indexOf('}', i);
  return j < 0 ? '' : css.slice(i, j + 1);
}

// ============= [A] 静态契约 =============
console.log('\n[A] 静态契约：标题只有两个出口，旧写法与整页容器复用都已清掉');

const indexCss = read('index.css');
const selectCss = read('settings-select.css');

ok(/\.tc-settings-heading\s*\{/.test(indexCss), 'index.css 定义 .tc-settings-heading');
ok(/\.tc-settings-group-title\s*\{/.test(indexCss), 'index.css 定义 .tc-settings-group-title');
ok(/\.tc-settings-group-title--strong\s*\{/.test(indexCss), 'index.css 定义 .tc-settings-group-title--strong（A115 高对比组标题变体）');
const strongBlock = cssBlock(indexCss, '.tc-settings-group-title--strong');
ok(
  /color:\s*var\(--tc-type-section-color\)/.test(strongBlock) && !/font-size|font-weight|margin/.test(strongBlock),
  '高对比变体只改颜色、不覆盖档位（字号/字重/下边距仍继承 .tc-settings-group-title）',
  strongBlock.replace(/\s+/g, ' ').slice(0, 80)
);
ok(
  /\[data-settings-panel\]\s+\.tc-settings-heading\s*\{/.test(indexCss),
  '[data-settings-panel] 只钉 .tc-settings-heading（不再按 h2/h4 标签一刀切）'
);
ok(
  !/\[data-settings-panel\]\s+h2\s*,/.test(indexCss),
  '旧的 `[data-settings-panel] h2, h4, .tc-section-title` 一刀切规则已移除'
);

const headingBlock = cssBlock(indexCss, '.tc-settings-heading');
ok(/margin:\s*0 0 var\(--space-3\)/.test(headingBlock), '分区标题下边距 = --space-3（12px）', headingBlock.replace(/\s+/g, ' ').slice(0, 80));
ok(/font-size:\s*var\(--tc-type-section-size\)/.test(headingBlock), '分区标题字号走 --tc-type-section-size');
ok(/font-weight:\s*var\(--tc-type-section-weight\)/.test(headingBlock), '分区标题字重走 --tc-type-section-weight');

const SETTINGS_FILES = [
  'components/SettingsPage.tsx',
  'components/ProfilePanel.tsx',
  'components/MemoryPanel.tsx',
  'components/PermissionRulesPanel.tsx',
  'components/DataSafetyPanel.tsx',
  'components/AboutPanel.tsx',
  'components/TrashPanel.tsx',
  'components/ModelChannelSettings.tsx',
  'components/ModelCatalogSettings.tsx',
  'components/ModelRouteSettings.tsx',
];
const legacy = [];
for (const rel of SETTINGS_FILES) {
  const src = read(rel);
  // 注释里提到旧类名是允许的，只查 JSX/TS 代码里的 className
  for (const m of src.matchAll(/className=(?:"([^"]*)"|\{`([^`]*)`\})/g)) {
    const cls = `${m[1] ?? ''} ${m[2] ?? ''}`;
    if (/\btc-section-title\b|\btc-trash-title\b|\bopc-settings-section-title\b/.test(cls)) {
      legacy.push(`${rel}: ${cls.trim().slice(0, 60)}`);
    }
  }
}
ok(legacy.length === 0, '设置页组件不再用 tc-section-title / tc-trash-title / opc-settings-section-title 当标题', legacy.join(' | '));

ok(!/\.opc-settings-section-title\s*\{/.test(selectCss), '死代码 .opc-settings-section-title 已删');

const enumBlock = cssBlock(selectCss, '.opc-enum-setting');
ok(!/border-top/.test(enumBlock), '.opc-enum-setting 本身不再画 border-top（只画在相邻行之间）', enumBlock.replace(/\s+/g, ' ').slice(0, 80));
ok(/\.opc-enum-setting \+ \.opc-enum-setting\s*\{/.test(selectCss), '分隔线只画在相邻两行之间（.opc-enum-setting + .opc-enum-setting）');
ok(!/padding:\s*17px/.test(selectCss), '行内边距不再是离网格的 17px');
ok(/\.opc-settings-stack\s*\{/.test(selectCss), '整块设置容器 .opc-settings-stack 已定义（只借容器查询）');

const settingsSrc = read('components/SettingsPage.tsx');
const startupBody = fnBody(settingsSrc, 'StartupProbeSetting');
ok(/className="opc-settings-stack"/.test(startupBody), '启动与检测根节点用 opc-settings-stack');
ok(!/className="opc-enum-setting"/.test(startupBody), '启动与检测根节点不再复用单行设置项类 opc-enum-setting');
ok(/tc-settings-heading/.test(startupBody) && /settings\.section\.startup/.test(startupBody), '启动与检测分区标题 = 导航标签');

// A115 登录分区 5 处组标题：改走 --strong 变体，不再写裸 text-body font-medium + 内联 primary
const strongH3 = [...settingsSrc.matchAll(/<h3 className="([^"]*tc-settings-group-title--strong[^"]*)">/g)].map(m => m[1]);
ok(strongH3.length === 5, '登录分区 5 处组标题统一用 .tc-settings-group-title--strong（A115 高对比）', strongH3.length + ' 处');
ok(
  strongH3.every(cls => cls.includes('tc-settings-group-title')),
  '高对比变体总是与基础 .tc-settings-group-title 同用（档位不丢）'
);
ok(
  !/className="[^"]*text-body font-medium[^"]*"\s*\n\s*style=\{\{\s*color:\s*'var\(--td-text-color-primary\)'/.test(settingsSrc),
  '登录分区不再有裸 `text-body font-medium` + 内联 primary 色的旧组标题写法'
);

const tokenGate = fs.readFileSync(join(ROOT, 'scripts/verify-uiux-tokens.mjs'), 'utf8');
ok(
  tokenGate.includes("'settings-select.css'") && tokenGate.includes("'components/TrashPanel.css'"),
  '设置页两处独立 CSS 已纳入 verify:uiux-tokens 的 TOKEN_SOURCES（K1/K2 不再对它们失明）'
);

// ============= 浏览器夹具 =============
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

const browser = await chromium.launch({ executablePath: CHROME, headless: true });
const errors = [];

async function newPage() {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', e => errors.push(String(e)));
  await ctx.route('**/api/**', async route => {
    const url = route.request().url();
    const json = o => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(o) });
    if (url.includes('/api/runs/active')) return json({ runs: [] });
    if (/\/api\/agents\/custom/.test(url)) return json({ agents: [] });
    if (/\/api\/agent-credentials/.test(url)) return json({ credentials: [] });
    if (/\/api\/agents(\/|$)/.test(url) && !/probe/.test(url)) {
      return json({
        agents: [
          { id: 'workbuddy', name: 'WorkBuddy', status: { availability: 'ready' }, capabilities: ['chat'], kind: 'sdk' },
        ],
      });
    }
    if (/\/api\/memory/.test(url)) {
      return json({
        core: '# 核心记忆\n\n- 用户偏好简体中文',
        user: '# 用户画像\n\n- 在做 OPC Agent',
        skills: SKILLS,
        budget: { used: 120, limit: 800 },
      });
    }
    if (/\/api\/permission-rules/.test(url)) return json({ rules: [] });
    if (/\/api\/permission-grants/.test(url)) return json({ grants: [] });
    // 数据与备份 / 最近删除：给「正常态」夹具，标题与首块内容间距在正常分支上量
    if (/\/api\/db-safety/.test(url)) {
      return json({
        backup: { retention: 7, backups: [], dir: 'C:/data/backups', lastBackupAt: null, lastError: null },
        corruptArchives: [],
        bootQuarantine: null,
      });
    }
    if (/\/api\/trash/.test(url)) return json({ items: [] });
    if (/\/api\/sessions/.test(url)) return json({ sessions: [] });
    if (/\/api\/models/.test(url)) return json({ models: [] });
    if (/\/api\/check-login/.test(url)) {
      return json({ isLoggedIn: false, envConfigured: false, cliConfigured: false, envVars: {} });
    }
    return json({});
  });
  return { ctx, page };
}

async function openSettings(page) {
  await page.goto(base + '/settings', { waitUntil: 'networkidle' });
  await page.waitForSelector('[data-settings-modal]', { timeout: 8000 });
  await page.waitForTimeout(500);
}

/** 量一个分区的标题结构 */
function measure(key) {
  const panel = document.querySelector(`[data-settings-panel="${key}"]`);
  if (!panel) return { missing: true };
  const headings = [...panel.querySelectorAll('.tc-settings-heading')];
  const h = headings[0];
  if (!h) return { count: 0 };
  const cs = getComputedStyle(h);
  const rect = h.getBoundingClientRect();
  // 标题所在的「标题块」：标题行 / 最近删除页头 / 标题自身
  const block = h.closest('.tc-settings-heading-row, .tc-trash-head') || h;
  const br = block.getBoundingClientRect();
  let next = block.nextElementSibling;
  while (next && getComputedStyle(next).display === 'none') next = next.nextElementSibling;
  const nextTop = next ? next.getBoundingClientRect().top : null;
  const gap = nextTop === null ? null : Math.round((nextTop - br.bottom) * 10) / 10;

  // 标题块之外、上方有没有可见内容
  const outside = [...panel.querySelectorAll('*')].filter(el => {
    if (block.contains(el)) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  });
  const minTop = outside.length ? Math.min(...outside.map(el => el.getBoundingClientRect().top)) : br.top;
  const above = Math.round((br.top - minTop) * 10) / 10;

  const groups = [...panel.querySelectorAll('.tc-settings-group-title')].map(g => {
    const gs = getComputedStyle(g);
    return {
      text: g.textContent.trim(),
      size: gs.fontSize,
      weight: gs.fontWeight,
      lh: gs.lineHeight,
      color: gs.color,
      mb: gs.marginBottom,
      inline: g.classList.contains('tc-settings-group-title--inline'),
      strong: g.classList.contains('tc-settings-group-title--strong'),
    };
  });

  return {
    count: headings.length,
    text: h.textContent.trim(),
    tag: h.tagName,
    inline: h.classList.contains('tc-settings-heading--inline'),
    inRow: !!h.closest('.tc-settings-heading-row'),
    size: cs.fontSize,
    weight: cs.fontWeight,
    lh: cs.lineHeight,
    color: cs.color,
    mb: cs.marginBottom,
    gap,
    above,
    groups,
  };
}

// ============= [B] 契约分区逐页 =============
console.log('\n[B] 契约分区：首行标题 === 导航标签，字号/字重/行高/下边距/间距全一致');
const contract = orderedLabels();
const rows = [];
const { ctx, page } = await newPage();
await openSettings(page);

for (const { key, label } of contract) {
  await page.locator(`[data-settings-section="${key}"]`).first().click();
  await page.waitForTimeout(350);
  const m = await page.evaluate(measure, key);
  rows.push({ key, label, ...m });
}

// 方案 B：「模型与连接」的组标题在三个分段子面板里（外层 panel 只含标题 + 分段条）。
// 逐段补收进 connection 行，让 [D] 的组标题档位/颜色断言覆盖登录段的 5 处 --strong。
{
  const connRow = rows.find(r => r.key === 'connection');
  if (connRow && !connRow.missing) {
    // [B] 循环停在最后一个分区，先切回「模型与连接」再逐段补收
    await page.locator('[data-settings-section="connection"]').first().click();
    await page.waitForTimeout(350);
    for (const tab of ['login', 'channel', 'models']) {
      await page.locator(`[data-connection-tab="${tab}"]`).first().click();
      await page.waitForTimeout(250);
      const sub = await page.evaluate(() => {
        const active = document
          .querySelector('[data-connection-tab][aria-selected="true"]')
          ?.getAttribute('data-connection-tab');
        const inner = document.querySelector(`[data-settings-panel="${active}"]`);
        if (!inner) return [];
        return [...inner.querySelectorAll('.tc-settings-group-title')].map(g => {
          const gs = getComputedStyle(g);
          return {
            text: g.textContent.trim(),
            size: gs.fontSize,
            weight: gs.fontWeight,
            lh: gs.lineHeight,
            color: gs.color,
            mb: gs.marginBottom,
            inline: g.classList.contains('tc-settings-group-title--inline'),
            strong: g.classList.contains('tc-settings-group-title--strong'),
          };
        });
      });
      connRow.groups.push(...sub);
    }
  }
}

ok(rows.length === contract.length, `契约清单给出 ${rows.length} 个分区`, rows.map(r => r.key).join(' / '));
for (const r of rows) {
  const okText = r.count === 1 && r.text === r.label;
  ok(okText, `[${r.key}] 首行标题 = 导航标签「${r.label}」`, r.missing ? '分区没渲染' : `实测「${r.text ?? '无'}」×${r.count ?? 0}`);
}

const normalRows = rows.filter(r => !r.inline && !r.inRow);
const inlineRows = rows.filter(r => r.inline || r.inRow);
const styles = normalRows.map(r => `${r.size}|${r.weight}|${r.lh}|${r.mb}`);
const styleSet = [...new Set(styles)];
ok(styleSet.length === 1, '分区标题的字号/字重/行高/下边距完全一致', styleSet.join(' ; '));
ok(styleSet.length === 1 && styleSet[0] === '14px|600|20px|12px', '标题档位 = 14/600/20，下边距 12px', styleSet[0]);
ok(
  inlineRows.every(r => r.mb === '0px'),
  `行内变体/标题行（${inlineRows.map(r => r.key).join(' / ') || '无'}）标题自身不带下边距，间距交给行容器`,
  inlineRows.map(r => `${r.key}:${r.mb}`).join(' ')
);

const colors = [...new Set(rows.map(r => r.color))];
ok(colors.length === 1, '分区标题颜色一致（主题色随主题走，但同屏唯一）', colors.join(' ; '));

const tags = [...new Set(rows.map(r => r.tag))];
ok(tags.length === 1 && tags[0] === 'H2', '分区标题统一是 <h2>', tags.join(' / '));

const gaps = rows.map(r => `${r.key}:${r.gap}`);
const badGap = rows.filter(r => r.gap === null || Math.abs(r.gap - 12) > 0.6);
ok(badGap.length === 0, '标题到首块内容间距全部 = 12px', badGap.length ? gaps.join(' ') : gaps.join(' '));

const badAbove = rows.filter(r => r.above < -1.5);
ok(badAbove.length === 0, '标题上方没有可见内容（首行就是标题）', badAbove.map(r => `${r.key}:${r.above}px`).join(' ') || rows.map(r => `${r.key}:${r.above}`).join(' '));

// ============= [C] 启动与检测专项 =============
console.log('\n[C] 启动与检测：页顶不再有通栏横线，标题贴顶');
await page.locator('[data-settings-section="startup"]').first().click();
await page.waitForTimeout(300);
const startup = await page.evaluate(() => {
  const root = document.querySelector('[data-startup-probe-setting]');
  if (!root) return null;
  const rs = getComputedStyle(root);
  const h = root.querySelector('.tc-settings-heading');
  const rr = root.getBoundingClientRect();
  const hr = h ? h.getBoundingClientRect() : null;
  const sep = root.querySelectorAll('[role="separator"]').length;
  const lineAbove = [...root.querySelectorAll('*')].filter(el => {
    if (!h || h.contains(el)) return false;
    const s = getComputedStyle(el);
    if (s.display === 'none' || s.visibility === 'hidden') return false;
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return false;
    const bt = parseFloat(s.borderTopWidth) || 0;
    return bt > 0 && r.top <= rr.top + 2;
  }).map(el => `${el.tagName}.${el.className}`);
  return {
    borderTop: rs.borderTopWidth,
    paddingTop: rs.paddingTop,
    headOffset: hr ? Math.round((hr.top - rr.top) * 10) / 10 : null,
    sep,
    lineAbove,
  };
});
ok(!!startup, '启动与检测分区已渲染');
ok(startup && startup.borderTop === '0px', '根节点没有 border-top（页顶横线消失）', startup?.borderTop);
ok(startup && startup.paddingTop === '0px', '根节点没有上内边距（标题不被压低）', startup?.paddingTop);
ok(startup && startup.headOffset === 0, '标题贴分区顶边', `${startup?.headOffset}px`);
ok(
  startup && startup.sep === 0 && startup.lineAbove.length === 0,
  '标题上方没有任何分隔线',
  `separator ${startup?.sep} / 线 ${JSON.stringify(startup?.lineAbove)}`
);

// ============= [D] 组标题 =============
console.log('\n[D] 组标题：档位统一 12/600/18 + 下边距 8px；普通用 caption，--strong 用 primary（守 A115）');
const allGroups = rows.flatMap(r => r.groups.map(g => ({ key: r.key, ...g })));
ok(allGroups.length > 0, `组标题取样 ${allGroups.length} 个`, [...new Set(allGroups.map(g => g.key))].join(' / '));
const normalGroups = allGroups.filter(g => !g.inline);
const inlineGroups = allGroups.filter(g => g.inline);
// 所有组标题（含 --strong 与行内变体）档位必须完全一致 —— 这正是「同一分区不再两套档位」
const gStyles = [...new Set(normalGroups.map(g => `${g.size}|${g.weight}|${g.lh}|${g.mb}`))];
ok(gStyles.length === 1 && gStyles[0] === '12px|600|18px|8px', '所有组标题档位（含 --strong）= 12/600/18，下边距 8px', gStyles.join(' ; '));
ok(
  inlineGroups.every(g => g.mb === '0px'),
  `组标题行内变体（${inlineGroups.length} 个）去掉下边距`,
  inlineGroups.map(g => `${g.key}:${g.text.slice(0, 8)}:${g.mb}`).join(' ')
);
const strongGroups = allGroups.filter(g => g.strong);
const plainGroups = allGroups.filter(g => !g.strong);
ok(strongGroups.length === 5, '登录分区 5 处高对比组标题带 --strong', strongGroups.map(g => g.text).join(' / '));
const plainColors = [...new Set(plainGroups.map(g => g.color))];
const strongColors = [...new Set(strongGroups.map(g => g.color))];
ok(plainColors.length === 1 && plainColors[0] === 'rgb(110, 110, 110)', '普通组标题颜色 = --tc-text-caption', plainColors.join(' ; '));
ok(colors.length === 1 && strongColors.length === 1 && strongColors[0] === colors[0], '高对比组标题颜色 = 分区标题（primary，守 A115 对比度）', `${strongColors.join(' ; ')} vs ${colors.join(' ; ')}`);
ok(plainColors[0] !== colors[0], '普通组标题与分区标题不同色（层级可分）', `${plainColors[0]} vs ${colors[0]}`);

// ============= [E] 控制台 =============
console.log('\n[E] 控制台无错误');
ok(errors.length === 0, '控制台无错误', errors.slice(0, 3).join(' | '));

await ctx.close();
await browser.close();
server.close();

console.log(`\n设置页标题一致性：${checks.total - failures.length}/${checks.total} 通过`);
if (failures.length) {
  console.log('失败项：');
  for (const f of failures) console.log(`  ✗ ${f}`);
  process.exit(1);
}
