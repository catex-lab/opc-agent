/**
 * A133 验证：设计系统写法审计（源码级静态扫描）
 *
 * ## 为什么需要这道闸门
 *
 * 仓库里已有 8 条设计闸门（tokens / surface / overlay / a124-button-spec /
 * responsive / native-theme / window-glass / theme），但它们**全是运行时**的 ——
 * 在浏览器里量渲染值：边线 alpha 有没有超 0.21、浮层够不够不透明、
 * 按钮是不是 32px、全 DOM 里有没有蓝色。
 *
 * 运行时闸门能证明「现在长这样」，但拦不住「下次有人写个 text-[13.5px]」。
 * 而「每改一页就冒出一套新字号」正是这么发生的：不是一次大改，
 * 是一次次看起来无害的小例外 —— 差半像素、临时大一号、这个标签特殊。
 * 攒够三五个，界面上就有两套层级了，而任何一条运行时闸门都不会红。
 *
 * 这道闸门把「例外」本身变成红灯。
 *
 * ## 检查分组
 *
 *   A 字号任意值        text-[13.5px]
 *   B 未映射的档位      text-xl / text-2xl / text-3xl …（tailwind.config 没接令牌的那些）
 *   C 颜色任意值        bg-[#3a3a3a] / text-[#fff] / border-[#000]
 *   D 内联字号裸数字    fontSize: 12（白名单见下）
 *   E 令牌接线          令牌源（styles/tokens.css + index.css）八档齐全 + 每档都被 tailwind.config 引用 + 值没被偷改
 *   I 内联间距裸数字    style={{ padding: 8 }}（stage 1 棘轮，只许减不许增）
 *   J 几何任意值        w-[188px] / h-[40px] / max-h-[190px] / top-[Npx]（同上）
 *   K CSS 离档值        离档 font-size 与离 4px 网格的 gap（同上）
 *   M TS/TSX 裸色值     不经令牌的 hex / rgb（棘轮）
 *   N CSS 裸色值        CSS 文件里的裸色（自定义属性声明 / alpha 遮罩除外）
 *   O Tailwind 默认色板类  text-white / bg-black/5 这类调色板直写
 *   R 未定义令牌引用    var(--x) 但 --x 不存在（运行时注入 / TDesign 自带除外）
 *
 * E 是反向保护：前四组防「绕过令牌」，E 防「令牌本身被改散」。
 * I/J/K 封堵审计报告点名的闸门盲区：不判对错，冻结当前存量、只许减不许增。
 * 改任何一档字号都必须同时改这里 —— 强迫改的人说明为什么八档不够用。
 *
 * ## 白名单为什么是这几个
 *
 * 白名单只收「值必须是数字、且数字由尺寸算出来」的地方：
 *   · AgentAvatar / UserAvatar —— 头像里文字按头像直径缩放（Math.round(size*0.42)），
 *     不是排版层级，套令牌会让大头像的字比小头像还小；
 *   · WorkspaceTerminal —— xterm 的 `fontSize` 选项只接受 number，
 *     传 'var(--text-body)' 会被它当成 NaN 静默吞掉。
 *
 * 白名单是**文件级**的，不是行级 —— 行级白名单等于给自己留后门。
 *
 * 运行：node scripts/verify-uiux-tokens.mjs
 *      node scripts/verify-uiux-tokens.mjs --dump    # 列出全部命中（含白名单放行的）
 */
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const SRC = path.join(ROOT, 'src');
const DUMP = process.argv.includes('--dump');

const failures = [];
let total = 0;

function ok(cond, label, detail) {
  total++;
  if (!cond) failures.push(detail ? `${label}\n      ${detail}` : label);
  return cond;
}

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.(tsx|ts)$/.test(e.name)) out.push(p);
  }
  return out;
}

/**
 * 注释不参与审计 —— 文档里举例说明「不要写 text-[15px]」不该被判违规。
 *
 * 为什么不能按行首判断：JSX 的 `{/* … *\/}` 是**跨行**的，
 * 续行不以 `*` 开头（`{/* 标题栏统一…` 换行后是 `  此前这里写 text-2xl…`），
 * 按行首判断会把这种说明文字当成违规。所以先把注释整体抹成等长空白
 * （保留换行），再逐行扫 —— 行号与列位置都不变，报错定位仍然准确。
 */
function blankComments(src) {
  return src
    // 块注释（含 JSX 的 {/* … *\/}，因为里面也含 /* … *\/）
    .replace(/\/\*[\s\S]*?\*\//g, m => m.replace(/[^\n]/g, ' '))
    // 行注释。`[^:]` 排除 `https://` 里的 `//`
    .replace(/(^|[^:])\/\/[^\n]*/g, (m, p1) => p1 + ' '.repeat(m.length - p1.length));
}

// ── 白名单：文件 → 允许的规则集 ──────────────────────────────────────
const WHITELIST = new Map([
  ['AgentAvatar.tsx', new Set(['D'])],
  ['UserAvatar.tsx', new Set(['D'])],
  ['WorkspaceTerminal.tsx', new Set(['D'])],
]);

const RULES = [
  {
    id: 'A',
    re: /\btext-\[[0-9.]+px\]/g,
    label: '字号任意值',
    hint: '改用 text-caption / text-secondary / text-body / text-body-lg / text-title / text-title-lg / text-page / text-display',
  },
  {
    id: 'B',
    // tailwind.config.js 只把 xs/sm/base/lg 接到了令牌；xl 以上仍是 Tailwind 默认值
    // （xl=20、2xl=24…），写它们等于绕过整套字号体系。
    re: /\btext-(?:xl|[2-9]xl)\b/g,
    label: '未接入令牌的字号档位',
    hint: 'xl 及以上没有映射到 --text-*，改用 text-page(17) 或 text-display(22)',
  },
  {
    id: 'C',
    re: /\b(?:bg|text|border|ring|fill|stroke|from|via|to|outline|decoration)-\[#[0-9a-fA-F]{3,8}\]/g,
    label: '颜色任意值',
    hint: '改用 var(--tc-*) / var(--td-*) 令牌；身份色（头像）走 style 而不是 Tailwind 类',
  },
  {
    id: 'D',
    re: /fontSize:\s*[0-9]+\b/g,
    label: '内联字号裸数字',
    hint: "改用 var(--text-*)；xterm / 头像这类必须是数字的见文件白名单",
  },
];

// ── A/B/C/D：逐文件扫描 ─────────────────────────────────────────────
const files = walk(SRC);
const hits = [];

for (const file of files) {
  const rel = path.relative(SRC, file).split(path.sep).join('/');
  const base = path.basename(file);
  const allowed = WHITELIST.get(base) ?? new Set();
  const lines = blankComments(fs.readFileSync(file, 'utf8')).split(/\r?\n/);

  lines.forEach((line, i) => {
    for (const rule of RULES) {
      rule.re.lastIndex = 0;
      let m;
      while ((m = rule.re.exec(line)) !== null) {
        const hit = { rule, rel, line: i + 1, text: m[0], snippet: line.trim().slice(0, 120) };
        hits.push(hit);
        if (!allowed.has(rule.id)) {
          failures.push(`${rel}:${i + 1}  ${rule.label}「${m[0]}」\n      ${rule.hint}`);
        }
      }
    }
  });
}

// 规则本身的自证：每条规则都要能在夹具上命中，否则「0 处命中」可能只是正则写错了。
const FIXTURES = [
  ['A', 'className="text-[13.5px]"'],
  ['B', 'className="text-2xl font-semibold"'],
  ['C', 'className="bg-[#3a3a3a] p-2"'],
  ['D', 'style={{ fontSize: 12 }}'],
];
for (const [id, sample] of FIXTURES) {
  const rule = RULES.find(r => r.id === id);
  rule.re.lastIndex = 0;
  ok(rule.re.test(sample), `[自检] 规则 ${id} 能命中夹具「${sample}」`, '正则写错了，下面的 0 处命中不可信');
}

// 反向自检：正常写法不该被误伤。
const CLEAN = ['className="text-body"', 'className="text-secondary"', 'className="rounded-lg"', 'className="bg-white"'];
for (const sample of CLEAN) {
  const bad = RULES.filter(r => {
    r.re.lastIndex = 0;
    return r.re.test(sample);
  });
  ok(bad.length === 0, `[自检] 合规写法「${sample}」不该被误伤`, `被规则 ${bad.map(b => b.id).join(',')} 命中`);
}

const violations = hits.filter(h => !(WHITELIST.get(path.basename(h.rel)) ?? new Set()).has(h.rule.id));
ok(violations.length === 0, `源码里没有绕过令牌的写法（扫了 ${files.length} 个文件）`,
  violations.length ? `共 ${violations.length} 处` : undefined);

// ── E：令牌接线 ─────────────────────────────────────────────────────
/**
 * 令牌定义已于 2026-12-03 抽离到 styles/tokens.css，index.css 只留组件样式
 * 与少量组件作用域变量。这里拼接两份作为「令牌源」整体：
 *   · 不只读 tokens.css —— 块外仍有 --tc-sidebar-width 等组件作用域覆盖；
 *   · 不只读 index.css   —— 八档字号与状态色已不在其中，会假红。
 * 两份文件按此顺序拼接，同名声明的先后关系与实际级联一致。
 */
/* 2026-12-23：设置页两处独立样式（枚举下拉/行设置、最近删除面板）此前不在扫描范围，
   K1（离档字号）/ K2（离 4px 网格的 gap）对它们完全失明 —— 实测漏过 17px 行内边距、
   6px 间距、12px/18px 硬编码字号。现在一并纳入。 */
const TOKEN_SOURCES = [
  'styles/tokens.css',
  'index.css',
  'settings-select.css',
  'components/TrashPanel.css',
];
const css = TOKEN_SOURCES
  .filter(rel => fs.existsSync(path.join(SRC, rel)))
  .map(rel => fs.readFileSync(path.join(SRC, rel), 'utf8'))
  .join('\n');
const tw = fs.readFileSync(path.join(ROOT, 'tailwind.config.js'), 'utf8');

const EXPECTED = {
  'caption': 11,
  'secondary': 12,
  'body': 13,
  'body-lg': 14,
  'title': 15,
  'title-lg': 16,
  'page': 17,
  'display': 22,
};

const declared = new Map();
for (const m of css.matchAll(/--text-([a-z-]+):\s*([0-9.]+)px/g)) {
  declared.set(m[1], Number(m[2]));
}

for (const [name, px] of Object.entries(EXPECTED)) {
  ok(declared.has(name), `令牌源定义了 --text-${name}`, '缺档');
  if (declared.has(name)) {
    ok(declared.get(name) === px, `--text-${name} = ${px}px（没被偷改）`, `实际 ${declared.get(name)}px`);
  }
}

const mapped = new Set();
for (const m of tw.matchAll(/'([a-z-]+)':\s*\['var\(--text-([a-z-]+)\)'/g)) {
  mapped.add(m[2]);
}
for (const name of Object.keys(EXPECTED)) {
  ok(mapped.has(name), `tailwind.config 的 fontSize 引用了 --text-${name}`, '令牌存在但没有任何 Tailwind 类指向它（死令牌）');
}

// fontSize 块里不许出现字面量 px —— 一旦有人写 'huge': ['19px']，整套映射就漏了。
const fontSizeBlock = tw.slice(tw.indexOf('fontSize:'), tw.indexOf('spacing:'));
const literalPx = [...fontSizeBlock.matchAll(/\[[^,\]]*?([0-9.]+px)/g)].map(m => m[0]);
ok(literalPx.length === 0, 'tailwind.config 的 fontSize 块里没有字面量 px', literalPx.join(' | '));

/** 阶段 1：字重/行高也必须接线到已有令牌；剥注释后再判，别让说明文字蒙混过关。 */
const twCode = tw.replace(/\/\*[\s\S]*?\*\//g, '');
for (const [name, token] of [['body', '--tc-fw-body'], ['bold', '--tc-fw-bold']]) {
  ok(
    new RegExp(`['"]?${name}['"]?\\s*:\\s*'var\\(${token}\\)'`).test(twCode),
    `tailwind fontWeight.${name} 绑定 ${token}`,
    '审美档位漂在配置里，改主题时不会跟着令牌走'
  );
}
for (const [name, token] of [['tight', '--leading-tight'], ['normal', '--leading-normal'], ['loose', '--leading-loose']]) {
  ok(
    new RegExp(`['"]?${name}['"]?\\s*:\\s*'var\\(${token}\\)'`).test(twCode),
    `tailwind lineHeight.${name} 绑定 ${token}`,
    '行高档位漂在配置里，与 --leading-* 形成第二套真源'
  );
}
ok(!/'3xl':\s*'20px'/.test(twCode), "tailwind 圆角没有字面量 3xl 死档", '20px 绕开了 TDesign 圆角令牌');

// ── F：状态词色阶（A134）─────────────────────────────────────────────
/**
 * 状态词是 11px 小字，靠「文字 + 颜色」两条线索。颜色若不到 4.5:1，
 * 等于把两条线索都削弱了 —— 而这类失败在任何运行时闸门里都不会红
 * （没人会去量一个 11px 灰字的对比度）。所以在这里从令牌值直接算。
 *
 * 背景取 `--tc-surface-chrome`（通讯录列表所在的面），**从 CSS 里读**，
 * 不写死 #f5f5f5 —— 表面色改了这条断言跟着走，不会变成一条过期的绿。
 */
const relLum = hex => {
  const n = parseInt(hex.replace('#', ''), 16);
  const ch = [n >> 16 & 255, n >> 8 & 255, n & 255].map(c => {
    const s = c / 255;
    return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2];
};
const contrast = (a, b) => {
  const x = relLum(a);
  const y = relLum(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
};

const STATUS_TOKENS = ['ok', 'warn', 'danger', 'muted'];
/** 每个令牌应当出现两次：`:root` 一次（浅色）、`:root.dark` 一次（深色） */
const statusDecl = new Map();
for (const m of css.matchAll(/--tc-status-([a-z]+):\s*(#[0-9a-fA-F]{3,8})/g)) {
  if (!statusDecl.has(m[1])) statusDecl.set(m[1], []);
  statusDecl.get(m[1]).push(m[2]);
}
const chromeDecl = [...css.matchAll(/--tc-surface-chrome:\s*(#[0-9a-fA-F]{3,8})/g)].map(m => m[1]);

ok(chromeDecl.length >= 2, '--tc-surface-chrome 浅深两份都在（下面要拿它算对比度）', `找到 ${chromeDecl.length} 份`);

for (const name of STATUS_TOKENS) {
  const vals = statusDecl.get(name) ?? [];
  ok(vals.length === 2, `--tc-status-${name} 浅色与深色各定义一次`, `实际 ${vals.length} 次：${vals.join(',') || '无'}`);
}

if (chromeDecl.length >= 2) {
  STATUS_TOKENS.forEach((name, i) => {
    const vals = statusDecl.get(name) ?? [];
    if (vals.length < 2) return;
    for (const [theme, idx] of [['浅色', 0], ['深色', 1]]) {
      const ratio = contrast(vals[idx], chromeDecl[idx]);
      ok(
        ratio >= 4.5,
        `--tc-status-${name} ${theme}对 chrome 面 ≥4.5:1`,
        `${vals[idx]} on ${chromeDecl[idx]} = ${ratio.toFixed(2)}:1（11px 小字必须达标）`
      );
    }
  });
}

// 状态词必须走令牌：裸 hex 在深色下必挂一条（实测 ready #0E7A5F 只有 3.25:1）
const typesSrc = fs.readFileSync(path.join(SRC, 'types.ts'), 'utf8');
const availBlock = typesSrc.slice(typesSrc.indexOf('AVAILABILITY_META'), typesSrc.indexOf('availabilityLabelOf'));
ok(
  !/color:\s*'#/.test(availBlock),
  'AVAILABILITY_META 的 color 全部走 --tc-status-* 令牌',
  '出现裸 hex：深色主题下会不达标，且改主题时没人会想起来改这里'
);
ok(/color:\s*'var\(--tc-status-/.test(availBlock), 'AVAILABILITY_META 确实引用了 --tc-status-*', '一个都没引用');

// 每一行都要有状态词，不许只写异常行（审查报告 P0-3 的原话：
// 「三个 Agent 只有绿点，没有任何文字」）
const contactsSrc = fs.readFileSync(path.join(SRC, 'components', 'ContactsPanel.tsx'), 'utf8');
ok(
  !/availability !== 'ready'/.test(contactsSrc),
  '通讯录每一行都渲染状态词（不再只写非 ready 行）',
  '又出现了 `availability !== \'ready\'` 的判断 —— 那就退回「两种表达方式并存」'
);
ok(/data-agent-status=/.test(contactsSrc), '状态词带 data-agent-status 锚点（运行时按状态定位）', '缺锚点');

// ── H：能力 / 场景标签的文字色（A159）─────────────────────────────────
/**
 * 这两组色是**文字**（11~12px chip），不是图标。原先写死裸 hex：
 *   · CAPABILITY_META.chat #1F1F1F 在深色主题下几乎等于背景色；
 *   · SCENARIOS 六个场景色深色下只有 2.2~3.5:1。
 *
 * chip 的实际底色是「同色 10% / 12% 叠在表面色上」，所以这里**按那个底**
 * 算对比度，而不是拿白底算 —— 拿白底算会给出一个偏乐观的数，深色主题
 * 下正好漏判。表面色从 CSS 读，不写死。
 */
const mixHex = (fg, bg, p) => {
  const f = fg.replace('#', '');
  const b = bg.replace('#', '');
  const ch = i =>
    Math.round(parseInt(f.slice(i, i + 2), 16) * p + parseInt(b.slice(i, i + 2), 16) * (1 - p));
  return '#' + [0, 2, 4].map(i => ch(i).toString(16).padStart(2, '0')).join('');
};

const surfaces = new Map();
for (const name of ['chrome', 'content', 'raised']) {
  surfaces.set(
    name,
    [...css.matchAll(new RegExp(`--tc-surface-${name}:\\s*(#[0-9a-fA-F]{6})`, 'g'))].map(m => m[1])
  );
  ok(surfaces.get(name).length >= 2, `--tc-surface-${name} 浅深两份都在（下面要拿它算对比度）`, `找到 ${surfaces.get(name).length} 份`);
}

const chipBases = ['chrome', 'content', 'raised'];

function checkChipTokens(prefix, names, tintPct) {
  for (const name of names) {
    const vals = [...css.matchAll(new RegExp(`--${prefix}-${name}:\\s*(#[0-9a-fA-F]{6})`, 'g'))].map(m => m[1]);
    ok(vals.length === 2, `--${prefix}-${name} 浅色与深色各定义一次`, `实际 ${vals.length} 次：${vals.join(',') || '无'}`);
    if (vals.length < 2) continue;
    for (const [theme, idx] of [['浅色', 0], ['深色', 1]]) {
      let worst = null;
      for (const base of chipBases) {
        const bg = surfaces.get(base)?.[idx];
        if (!bg) continue;
        const tinted = mixHex(vals[idx], bg, tintPct);
        const r = contrast(vals[idx], tinted);
        if (!worst || r < worst.r) worst = { r, base, bg, tinted };
      }
      ok(
        !!worst && worst.r >= 4.5,
        `--${prefix}-${name} ${theme}在 ${Math.round(tintPct * 100)}% 同色底上 ≥4.5:1`,
        worst ? `最差 ${worst.r.toFixed(2)}:1（${worst.base} ${worst.bg} → ${worst.tinted}）` : '缺表面色'
      );
    }
  }
}

checkChipTokens('tc-cap', ['chat', 'code', 'write', 'tools', 'image', 'search'], 0.10);
checkChipTokens('tc-scn', ['work', 'qa', 'dev', 'code', 'write', 'image'], 0.12);

/**
 * 反向保护：调用方必须走令牌，且**不许**再拼十六进制后缀。
 * 令牌是 `var(...)`，`` `${color}18` `` 会变成 `var(--tc-cap-chat)18` ——
 * 浏览器直接丢弃整条声明，chip 退回透明底 + 令牌文字色，比原样更难查。
 */
const capBlock = typesSrc.slice(typesSrc.indexOf('CAPABILITY_META'), typesSrc.indexOf('EVENT_CAPABILITY_META'));
ok(!/color:\s*'#/.test(capBlock), 'CAPABILITY_META 的 color 全部走 --tc-cap-* 令牌', '出现裸 hex：深色主题下会消失');
ok(/color:\s*'var\(--tc-cap-/.test(capBlock), 'CAPABILITY_META 确实引用了 --tc-cap-*', '一个都没引用');

const scnSrc = fs.readFileSync(path.join(ROOT, 'shared', 'scenarios.ts'), 'utf8');
ok(!/color:\s*'#/.test(scnSrc), 'SCENARIOS 的 color 全部走 --tc-scn-* 令牌', '出现裸 hex：深色下场景 chip 只有 2.2~3.5:1');
ok(/color:\s*'var\(--tc-scn-/.test(scnSrc), 'SCENARIOS 确实引用了 --tc-scn-*', '一个都没引用');

const suffixHits = [];
for (const file of files) {
  const rel = path.relative(SRC, file).split(path.sep).join('/');
  const lines = blankComments(fs.readFileSync(file, 'utf8')).split(/\r?\n/);
  lines.forEach((line, i) => {
    const m = line.match(/\$\{[^}]*\.color\}[0-9a-fA-F]{2}/);
    if (m) suffixHits.push(`${rel}:${i + 1} ${m[0]}`);
  });
}
ok(
  suffixHits.length === 0,
  '没有调用方再把十六进制后缀拼到 color 上（令牌是 var()，拼了就非法）',
  suffixHits.join(' | ')
);

// ── G：可滚动内容区的「还有更多」信号（A134）──────────────────────────
/**
 * 这一节的由来：Windows 的 Chrome 用 overlay 滚动条，静止时不画。获取 Agent
 * 弹窗的内容 890px 装进 712px 的容器，用户看到的不是「可以往下滚」，而是
 * 第 4 组的分组标题被硬切在 16.73/34px 处 —— 读起来像渲染坏了。
 *
 * 三条不许退化的点：
 *   ① 渐隐只在真的溢出时挂（`[data-fade='1']`）—— 装得下时把最后一行淡掉，
 *      等于在没有更多的地方说「还有更多」，是另一种假话；
 *   ② `padding-bottom` 与渐隐同高，且**引用同一个变量** —— 分开写死两处，
 *      改一处就会留下「滚到底时最后一张卡永远半虚」；
 *   ③ 用 mask 而不是盖一层渐变 div —— 弹窗是半透明玻璃面，渐变层要跟它
 *      配平颜色（浅色/深色/玻璃态各一套），mask 只需要把自己淡成透明。
 */
const fadeRule = css.slice(css.indexOf(".tc-scroll-fade[data-fade='1']"));
const fadeBlock = fadeRule.slice(0, fadeRule.indexOf('}'));
/**
 * 按 `;` 切成一条条声明再逐条看。
 *
 * **不能**在整块文本上跑 `/mask-image:.*var\(--tc-fade-h\)/` ——
 * `-webkit-mask-image` 里也含 `mask-image:` 这个子串，只要前缀那条是对的，
 * 标准那条写死成别的值也照样绿。而 Chromium 里**后写的标准属性赢**，
 * 于是「闸门绿、界面却不是你以为的那样」。（本闸门第一版就是这样，
 * 反向探针当场抓出来的。）
 */
const fadeDecls = fadeBlock
  .split(';')
  .map(d => d.trim())
  .filter(Boolean);
const maskDecls = fadeDecls.filter(d => /(^|-)mask-image\s*:/.test(d));
ok(fadeRule.startsWith(".tc-scroll-fade[data-fade='1']"), '存在 .tc-scroll-fade 的溢出态规则', '没找到选择器');
ok(/--tc-fade-h:\s*\d+px/.test(fadeBlock), '渐隐高度是一个变量（--tc-fade-h）', '写死了数字就没人能同步改');
ok(
  /padding-bottom:\s*var\(--tc-fade-h\)/.test(fadeBlock),
  'padding-bottom 引用同一个变量（滚到底时淡掉的是留白，不是内容）',
  '写死成别的值 = 列表末尾永远半虚'
);
ok(maskDecls.length === 2, '两条 mask 声明都在（-webkit- 前缀 + 标准）', `实际 ${maskDecls.length} 条：${maskDecls.join(' | ')}`);
ok(
  maskDecls.length === 2 && maskDecls.every(d => /var\(--tc-fade-h\)/.test(d)),
  '两条 mask 都引用同一个变量',
  '只改一条 = 闸门绿但浏览器用另一条，等于没改'
);
ok(
  !/background[^:]*:\s*linear-gradient/.test(fadeBlock),
  '用 mask 淡出，不盖渐变层',
  '玻璃面上盖不透明渐变层，深色/玻璃态会露馅'
);

const dialogSrc = fs.readFileSync(path.join(SRC, 'components', 'GetAgentsDialog.tsx'), 'utf8');
ok(/useOverflowY/.test(dialogSrc), '获取 Agent 弹窗接了 useOverflowY（真的判断有没有溢出）', '没接 = 遮罩要么不出现要么乱出现');
ok(
  /className="tc-scroll-fade[^"]*overflow-y-auto"/.test(dialogSrc),
  '滚动区挂了 tc-scroll-fade',
  '类没挂上，规则再对也不生效'
);
ok(/data-fade=\{overflowing \? '1' : undefined\}/.test(dialogSrc), '滚动区按溢出状态挂 data-fade', '缺这条，渐隐永远不开');

/*
 * 2026-12-08：这里原本还有一组「轨迹滚动区复用 tc-scroll-fade」的断言，
 * 钉的是 `AgentTrace.tsx` 里 `[data-trace-scroll]` 那个 320px 滚动容器。
 * Phase 3 删掉 AgentTrace 后，过程流改在消息流内平铺（`ExecutionTrace`），
 * **不再有独立的轨迹滚动区**，`tc-trace-scroll` 类随之只剩 index.css 里的
 * 死规则 —— 被测对象不存在了，这组断言一并退役。
 * 「共享 tc-scroll-fade」的口径仍由上面 GetAgentsDialog 那三条守着。
 */


// 清单页里不许再逐张卡画「重新检测」：它是全局动作（全量 probe），
// 画在每张卡上等于伪装成行级动作，且底栏那颗常驻可见、不需要第二入口。
const installSrc = fs.readFileSync(path.join(SRC, 'components', 'InstallCard.tsx'), 'utf8');
ok(
  /const canReprobe = !!onReprobe && !bare;/.test(installSrc),
  '清单页（bare）不再逐张卡画「重新检测」',
  '同一个全局动作在一屏里出现 5 次，主次被稀释'
);
ok(/const hasActions = canCopy \|\| canOpen \|\| canFillKey \|\| canReprobe;/.test(installSrc), '按钮整行按 hasActions 决定渲不渲染（不留空白行）', '会留下 12px 的幽灵间距');

// ── F：控件尺寸的两套写法（A137 棘轮）──────────────────────────────
/**
 * 为什么要有这一组
 *
 * A124 定了「动作按钮 32 / 内边距 15 / 字号 14」，但那条规范只写在
 * `.tc-btn-brand` / `.tc-btn-secondary` 两个选择器上 —— **没有一条规则作用在
 * `.t-button` 上**。于是全仓实际是两套写法：
 *
 *   · 走令牌 `.tc-btn-*`  16 处 → 几何被 `--tc-btn-height` 强制
 *   · 裸 `<Button>`       46 处 → 几何由 TDesign 的 `size` 决定（默认 32 / small 24）
 *
 * 「全站按钮统一 32」这句话，实际只覆盖 16/62。同理 `.t-input` 根本没定 height，
 * 所以输入框 24 与 32 混用不是「违规」而是「没规定」（同一页里登录配置的 Input
 * 是 24、模型清单的是 32）。
 *
 * 这一组**不判对错，只做棘轮**：把当前数冻成基线，只许减不许增。
 *
 * ⚠️ 基线**不是「待清零的欠账」**。收口三轮之后剩下的 18/1/0 已经全是
 * 「说得清为什么是 24」的地方（清单见 DESIGN-SYSTEM §4「刻意 24 档」）：
 *   · 列表行内动作（圆形图标 / 行尾文字按钮）—— 比行高还高会撑开每一行
 *   · 密集列表工具条、预设芯片、chip 输入框及其伴生键
 *   · `.tc-permission-option` 审批选项 —— 设计常量 24 高 / 12px 字号，
 *     由 `verify-a128-permission-ui` 逐项量着
 * 所以**不要为了把数字压到 0 而去动它们**；目标是「每一处都有理由」。
 *
 * 为什么不干脆一次全改成 32：`a124` 只能量到夹具开出来的那几个弹窗，
 * 改 28 处里大部分**闸门看不见**。大批量改动 + 极低验证覆盖是最差的组合，
 * 所以按文件分批，而这道棘轮保证「不再变多」。
 *
 * Tag / Loading 不计入：Tag 是标签不是控件（24px 合理），Loading 的 size
 * 控制转圈直径，与控件几何无关。
 */
const SIZE_BASELINE = { Button: 18, Input: 1, Select: 0 };
/**
 * 基线变更记录（只许往下调）：
 *   28 / 9 / 2  ← 2026-10-28 A137 首次冻结
 *   27 / 6 / 1  ← 同批收口 ProviderSettings：表单字段 4 处升 32
 *                 （名称 / 上游格式 / 地址 / Key），「添加厂商」主入口升 32；
 *                 列表行内编辑删除、工具条（拉取/全选/清空）、预设芯片、
 *                 手动模型名的 chip 输入框**刻意留 24**，见 DESIGN-SYSTEM §4。
 *   23 / 3 / 0  ← 第二批 SettingsPage 登录配置：3 个 Input + 1 个 Select 升 32
 *                 （它们就是 DESIGN-SYSTEM §4 点名的反例）；
 *                 「保存/取消」跟着输入框升 32（同一行不许混档）；
 *                 「配置环境变量」与「创建 Agent」是分区级入口、A37 明写同规格，
 *                 一起升 32；列表行内圆形「编辑/删除」留 24。
 *                 Select 归零 —— 之后任何新 Select 加 small 都是红灯。
 *   18 / 1 / 0  ← 第三批「逐处定性」：AgentCredentialSettings 展开区的
 *                 2 Input + 保存/清除 升 32（与登录配置表单同形态）、
 *                 ModelCatalogSettings 的「刷新模型清单」升 32（分区级动作）、
 *                 MemoryPanel 编辑器提交档「取消/保存技能」升 32。
 *                 **到此剩下的全是登记在案的 24 档**，不是欠账。
 */
const sizeSmall = { Button: 0, Input: 0, Select: 0 };
const sizeSmallByFile = new Map();

for (const file of files) {
  if (!/\.tsx$/.test(file)) continue;
  const rel = path.relative(SRC, file).split(path.sep).join('/');
  const lines = blankComments(fs.readFileSync(file, 'utf8')).split(/\r?\n/);
  lines.forEach((line, i) => {
    if (!/size="small"/.test(line)) return;
    // 向上找最近的开标签：JSX 里 `size` 与组件名常常隔好几行。
    // TcButton（E 段全站按钮唯一入口）是 Button 的包装，归到同一档 ——
    // 不认它的话会往上误回溯到更远的 Input，把「添加模型」这类按钮
    // 错算成第二个 small 输入框，让 Input 棘轮假红。
    let kind = null;
    for (let k = i; k >= Math.max(0, i - 8); k--) {
      const m = lines[k].match(/<(Button|Input|Select|Tag|Loading|Link|Textarea|TcButton)\b/);
      if (m) {
        kind = m[1] === 'TcButton' ? 'Button' : m[1];
        break;
      }
    }
    if (!kind || !(kind in sizeSmall)) return;
    sizeSmall[kind]++;
    const key = `${kind} @ ${rel}`;
    sizeSmallByFile.set(key, (sizeSmallByFile.get(key) ?? 0) + 1);
  });
}

for (const [kind, base] of Object.entries(SIZE_BASELINE)) {
  const now = sizeSmall[kind];
  /**
   * 变多时把分布一起打出来。
   *
   * 只报「多了 1 处」的话，得自己去翻 8 个文件找是哪一处 —— 上一轮我就是在
   * 这一步靠 `--dump` 反复来回。按 kind 过滤一下就有了。
   */
  const byFile =
    now > base
      ? [...sizeSmallByFile.entries()]
          .filter(([k]) => k.startsWith(`${kind} @ `))
          .sort((a, b) => b[1] - a[1])
          .map(([k, n]) => `${k.slice(kind.length + 3)}×${n}`)
          .join(' · ')
      : '';
  ok(
    now <= base,
    `[F] 裸 <${kind} size="small"> 只许减不许增（基线 ${base}，当前 ${now}）`,
    now > base
      ? `多了 ${now - base} 处 —— 新控件请走 .tc-btn-* 或默认尺寸，别加第三套；` +
        `现分布：${byFile}`
      : now < base
        ? `已降到 ${now}，可以把 SIZE_BASELINE 下调到 ${now}`
        : undefined
  );
}

if (DUMP) {
  console.log('\nsize="small" 欠账分布（Button / Input / Select）：');
  const rows = [...sizeSmallByFile.entries()].sort((a, b) => b[1] - a[1]);
  if (rows.length === 0) console.log('  （无）');
  for (const [k, v] of rows) console.log(`  ${String(v).padStart(2)}  ${k}`);
  console.log('');
}

// ── I/J/K：阶段 1 棘轮（内联间距 / 几何任意值 / CSS 离档值）────────────
/**
 * 来源：`E:/aiapp/opc/Design-Token-审计报告-20261203.md` 阶段 1。
 *
 * 原闸门只拦 `text-[Npx]` / `bg-[#hex]`，审计报告点名的三类欠账没人管：
 * 内联间距、Tailwind 几何任意值、CSS 里离档的字号与离网格的 gap。
 *
 * 这一组**不判对错，只冻结存量**：阈值取 2026-12-03 阶段 0 之后实测的
 * 代码命中数（注释已剥离，头像/xterm 沿用 D 组的文件级白名单），只许减不许增。
 * 基线**不是待清零清单** —— 收口时一处一处定性，够了就把阈值下调；
 * 大批量盲改 + 极低验证覆盖是审计报告明确不要做的事。
 *
 * 每组都配「能命中违规夹具 / 不误伤合规夹具」两条自检：
 * 否则「0 处命中」可能只是正则写错了，棘轮会静默失效。
 */
const SPACING_EXEMPT = new Set(['AgentAvatar.tsx', 'UserAvatar.tsx', 'WorkspaceTerminal.tsx']);
const SPACING_BASELINE = 24;
const GEOMETRY_BASELINE = 68;
/** 80 → 68 ← 2026-12-03 阶段 1：NavRail 的 w-[48/56px]、h-[40px]、w-[44px] 共 12 处
 *  收敛到 --tc-rail-*，TitleBar 同步读同一对令牌（见 tokens.css 注释）。 */
const OFFSCALE_FONT_BASELINE = 7;
const OFFGRID_GAP_BASELINE = 37;
/** 字号允许值直接取 E 组的八档；间距允许值取 --space-1…6（4/8/12/16/20/24）。 */
const FONT_PX = new Set(Object.values(EXPECTED));
const SPACE_PX = new Set([4, 8, 12, 16, 20, 24]);

const SPACING_RE = /\b(padding|paddingTop|paddingRight|paddingBottom|paddingLeft|paddingInline|paddingBlock|margin|marginTop|marginRight|marginBottom|marginLeft|marginInline|marginBlock|gap|rowGap|columnGap)\s*:\s*(-?\d+(?:\.\d+)?)\b/g;
const GEOMETRY_RE = /\b(?:(?:min|max)-[wh]|[wh]|top|right|bottom|left|inset|size|basis)-\[\d+(?:\.\d+)?px\]/g;
const FONT_RE = /(?:^|[{;])\s*font-size:\s*(\d+(?:\.\d+)?)px/gm;
const GAP_RE = /(?:^|[{;])\s*(?:gap|row-gap|column-gap):\s*(\d+(?:\.\d+)?)px/gm;

function fixture(id, re, bad, clean) {
  re.lastIndex = 0;
  ok(re.test(bad), `[自检] 棘轮 ${id} 能命中违规夹具「${bad}」`, '正则写错了，0 处命中不可信');
  re.lastIndex = 0;
  ok(!re.test(clean), `[自检] 棘轮 ${id} 不误伤合规夹具「${clean}」`, '合规写法被判违规');
}
fixture('I', SPACING_RE, 'style={{ padding: 8 }}', "style={{ padding: 'var(--space-2)' }}");
fixture('J', GEOMETRY_RE, 'className="w-[188px] max-h-[190px]"', 'className="w-full max-h-[var(--tile)]"');
fixture('K1', FONT_RE, '.probe { font-size: 13.5px; }', '.probe { font-size: var(--text-body); }');
fixture('K2', GAP_RE, '.probe { gap: 6px; }', '.probe { gap: var(--space-2); }');

const spacingByFile = new Map();
const geometryByFile = new Map();
let spacingNow = 0;
let geometryNow = 0;
for (const file of files) {
  const rel = path.relative(SRC, file).split(path.sep).join('/');
  const base = path.basename(file);
  const lines = blankComments(fs.readFileSync(file, 'utf8')).split(/\r?\n/);
  lines.forEach((line, i) => {
    if (!SPACING_EXEMPT.has(base)) {
      SPACING_RE.lastIndex = 0;
      let m;
      while ((m = SPACING_RE.exec(line)) !== null) {
        spacingNow++;
        const key = `${rel}:${i + 1}`;
        spacingByFile.set(key, (spacingByFile.get(key) ?? 0) + 1);
      }
    }
    GEOMETRY_RE.lastIndex = 0;
    let g;
    while ((g = GEOMETRY_RE.exec(line)) !== null) {
      geometryNow++;
      const key = `${rel}:${i + 1}`;
      geometryByFile.set(key, (geometryByFile.get(key) ?? 0) + 1);
    }
  });
}

const cssSources = TOKEN_SOURCES
  .filter(rel => fs.existsSync(path.join(SRC, rel)))
  .map(rel => ({ rel, text: blankComments(fs.readFileSync(path.join(SRC, rel), 'utf8')) }));
const offFontHits = [];
const offGapHits = [];
for (const { rel, text } of cssSources) {
  text.split(/\r?\n/).forEach((line, i) => {
    for (const m of line.matchAll(FONT_RE)) {
      if (!FONT_PX.has(Number(m[1]))) offFontHits.push(`${rel}:${i + 1} ${m[0].trim()}`);
    }
    for (const m of line.matchAll(GAP_RE)) {
      if (!SPACE_PX.has(Number(m[1]))) offGapHits.push(`${rel}:${i + 1} ${m[0].trim()}`);
    }
  });
}

const dist = map => [...map.entries()]
  .sort((a, b) => b[1] - a[1])
  .slice(0, 10)
  .map(([k, n]) => `${k}×${n}`)
  .join(' · ');
function ratchet(id, label, now, base, over) {
  ok(
    now <= base,
    `[${id}] ${label}（基线 ${base}，当前 ${now}）`,
    now > base
      ? `多了 ${now - base} 处 —— ${over}`
      : now < base
        ? `已降到 ${now}，可以把基线 ${id} 下调到 ${now}`
        : undefined
  );
}
ratchet('I', '内联 padding/margin/gap 裸数字只许减不许增', spacingNow, SPACING_BASELINE, `分布：${dist(spacingByFile)}`);
ratchet('J', 'Tailwind 几何任意值只许减不许增', geometryNow, GEOMETRY_BASELINE, `分布：${dist(geometryByFile)}`);
ratchet('K1', 'CSS 离档 font-size 只许减不许增', offFontHits.length, OFFSCALE_FONT_BASELINE, offFontHits.join(' | '));
ratchet('K2', 'CSS 离 4px 网格的 gap 只许减不许增', offGapHits.length, OFFGRID_GAP_BASELINE, offGapHits.slice(0, 12).join(' | '));

if (DUMP) {
  console.log('\n阶段 1 棘轮命中：');
  console.log(`  内联间距 ${spacingNow}：${dist(spacingByFile) || '（无）'}`);
  console.log(`  几何任意值 ${geometryNow}：${dist(geometryByFile) || '（无）'}`);
  console.log(`  离档字号 ${offFontHits.length}：${offFontHits.join(' | ') || '（无）'}`);
  console.log(`  离网格 gap ${offGapHits.length}：${offGapHits.slice(0, 12).join(' | ') || '（无）'}`);
  console.log('');
}

// ── L：阶段 1 收口的令牌使用（深灰浮层 / 导航几何）──────────────────────
const FLYOUT_TOKENS = ['--tc-flyout-surface', '--tc-flyout-surface-strong', '--tc-on-flyout', '--tc-flyout-hairline', '--tc-flyout-shadow'];
const RAIL_TOKENS = ['--tc-rail-width', '--tc-rail-width-compact', '--tc-rail-button-size', '--tc-rail-button-height'];
for (const token of [...FLYOUT_TOKENS, ...RAIL_TOKENS]) {
  ok(css.includes(`${token}:`), `${token} 在令牌源里定义`, '收口时只改了消费方，令牌没落地');
}
const cssPlain = blankComments(css);
function blockOf(text, selector) {
  const start = text.indexOf(selector);
  return start < 0 ? '' : text.slice(start, text.indexOf('\n}', start) + 2);
}
function flyoutUsesTokens(text) {
  return [
    ['.tc-copy-flash {', ['background: var(--tc-flyout-surface-strong)', 'color: var(--tc-on-flyout)']],
    ['.tc-sel-toolbar {', ['background-color: var(--tc-flyout-surface)', 'color: var(--tc-on-flyout)', 'box-shadow: var(--tc-flyout-shadow)', 'border: 1px solid var(--tc-flyout-hairline)']],
    ['.tc-sel-btn {', ['color: var(--tc-on-flyout)']],
    ['.tc-sel-btn:hover {', ['background-color: var(--tc-flyout-hairline)']],
  ].every(([selector, decls]) => {
    const block = blockOf(text, selector);
    return !!block && decls.every(d => block.includes(d));
  });
}
ok(flyoutUsesTokens(cssPlain), '深灰浮层四处都走 --tc-flyout-* / --tc-on-flyout', '还有写死的 #1f2328/#1f2329/#fff/阴影');
ok(
  !flyoutUsesTokens(cssPlain.replace('background-color: var(--tc-flyout-surface)', 'background-color: #1f2328')),
  '反向探针：浮层底色退回字面量必须判红',
  '探针仍绿 = 消费方断言没钉住'
);

const navSrc = fs.readFileSync(path.join(SRC, 'components', 'NavRail.tsx'), 'utf8');
const titleSrc = fs.readFileSync(path.join(SRC, 'components', 'TitleBar.tsx'), 'utf8');
function navUsesTokens(text) {
  return /width:\s*compact \? 'var\(--tc-rail-width-compact\)' : 'var\(--tc-rail-width\)'/.test(text) &&
    /h-\[var\(--tc-rail-button-height\)\] w-\[var\(--tc-rail-button-size\)\]/.test(text) &&
    !/w-\[48px\]|w-\[56px\]|h-\[40px\]|w-\[44px\]/.test(text);
}
ok(navUsesTokens(navSrc), 'NavRail 四组几何都走 --tc-rail-* 令牌', '又冒出 w-[56px] / h-[40px] 这类字面量');
ok(
  !navUsesTokens(navSrc.replace("width: compact ? 'var(--tc-rail-width-compact)' : 'var(--tc-rail-width)'", "width: compact ? 'var(--tc-rail-width-compact)' : 56")),
  '反向探针：NavRail 退回 56px 字面量必须判红',
  '探针仍绿 = 几何断言没钉住'
);
ok(
  /compact \? 'var\(--tc-rail-width-compact\)' : 'var\(--tc-rail-width\)'/.test(titleSrc),
  'TitleBar 的 railWidth 读同一对导航宽度令牌',
  '两边各写一份数字，标记就会与图标中轴错开'
);
ok(!/const railWidth = compact \? 48 : 56;/.test(titleSrc), 'TitleBar 不再另写一份 48/56 数字', '旧数字还在，改令牌时不会同步');

// ── 输出 ────────────────────────────────────────────────────────────
if (DUMP) {
  console.log(`\n命中明细（含白名单放行，共 ${hits.length} 处）：`);
  if (hits.length === 0) console.log('  （无）');
  for (const h of hits) {
    const base = path.basename(h.rel);
    const passed = (WHITELIST.get(base) ?? new Set()).has(h.rule.id);
    console.log(`  ${passed ? '⊘ 白名单' : '✗ 违规'}  ${h.rel}:${h.line}  [${h.rule.id}] ${h.text}`);
    console.log(`           ${h.snippet}`);
  }
  console.log('');
}

/* 输入区：2026-12-02 起是**布局内实底底栏**，不再用渐隐毛玻璃浮层压正文。
 * 判据钉三个不变量（不钉具体像素）：
 *   ① 底栏本体走**内容面**令牌，与正文同面 —— 抬升面在深色档比内容面亮
 *      11.2 L*，会画出一条横贯窗口的亮带（用户截图反馈）；
 *   ② 顶部分隔线必须不存在 —— 与正文同面就该连成一整块；
 *   ③ 旧的 ::before 遮罩彻底移除 —— 它顶段 34% 全透明，群聊成员 chip
 *      正落在那里，正文会从 chip 缝隙与输入卡下缘露出来。
 * 反向探针分别退回「透明底」「抬升面」「hairline」「加回遮罩」，都必须判红。 */
/** 只取底部渐隐那一段，避免反向探针的 replace 命中前面别的 mask-image。 */
function fadeBlockOf(styleText) {
  const start = styleText.indexOf('.tc-chat-fade-bottom {');
  if (start < 0) return '';
  return styleText.slice(start, styleText.indexOf('\n}', start) + 2);
}

function inputIsDockedFooter(block, styleText) {
  if (!block) return false;
  // ① 底栏不叠第二层底色：底色由会话列提供，渐隐终点才与底栏严格同色
  if (!/background-color:\s*transparent/.test(block)) return false;
  // ② 顶部分隔线必须不存在
  if (/border(?:-top)?:\s*1px solid/.test(block)) return false;
  // ③ 旧 ::before 遮罩不许回来
  if (/\.tcv2-inputwrap::before\s*\{/.test(styleText)) return false;
  // ④ 正文底部渐隐存在，且留白与渐隐同高
  const fadeStart = styleText.indexOf('.tc-chat-fade-bottom {');
  const fadeBlock = fadeStart < 0 ? '' : styleText.slice(fadeStart, styleText.indexOf('\n}', fadeStart) + 2);
  if (!fadeBlock) return false;
  if (!/(^|\n)\s*mask-image:\s*linear-gradient/.test(fadeBlock)) return false;
  if (!/padding-bottom:\s*var\(--tc-chat-fade-h\)/.test(fadeBlock)) return false;
  return /--tc-chat-fade-h:\s*40px/.test(fadeBlock);
}

const footerStart = css.indexOf('.tcv2-inputwrap {');
const footerBlock = footerStart < 0 ? '' : css.slice(footerStart, css.indexOf('\n}', footerStart) + 2);
ok(
  inputIsDockedFooter(footerBlock, css),
  '输入区是布局内底栏：不叠第二层底色、无分隔线，正文底部有 40px 渐隐',
  '玻璃浮层会让正文从成员 chip 缝隙露出'
);
ok(
  !inputIsDockedFooter(
    footerBlock.replace('background-color: transparent', 'background-color: var(--tc-surface-content)'),
    css
  ),
  '反向探针：底栏重新叠一层内容面必须判红',
  '探针仍绿 = 玻璃态下渐隐终点会与底栏错色'
);
ok(
  !inputIsDockedFooter(
    footerBlock,
    css.replace('--tc-chat-fade-h: 40px', '--tc-chat-fade-h: 32px')
  ),
  '反向探针：渐隐高度偏离 40px 必须判红',
  '探针仍绿 = 高度断言没钉住'
);
ok(
  !inputIsDockedFooter(
    footerBlock.replace('  position: relative;', '  position: relative;\n  border-top: 1px solid var(--tc-edge);'),
    css
  ),
  '反向探针：加回顶部分隔线必须判红',
  '探针仍绿 = 线会把底栏切出来'
);
ok(
  !inputIsDockedFooter(
    footerBlock,
    css + '\n.tcv2-inputwrap::before { content: ""; }'
  ),
  '反向探针：加回渐隐伪元素必须判红',
  '探针仍绿 = 旧的透字遮罩会悄悄回来'
);
const bottomFadeBlock = fadeBlockOf(css);
ok(
  bottomFadeBlock.includes('  mask-image: linear-gradient('),
  '反向探针锚点存在：底部渐隐块里就是标准 mask-image',
  '锚点找不到时探针会变成 no-op 假绿'
);
ok(
  !inputIsDockedFooter(
    footerBlock,
    css.replace(
      bottomFadeBlock,
      bottomFadeBlock.replace('  mask-image: linear-gradient(', '  mask-image: none;')
    )
  ),
  '反向探针：去掉底部 mask 必须判红',
  '探针仍绿 = 渐隐断言没钉住'
);

/**
 * 2026-11-26 水平抖动回归：设置弹窗滚动区必须预留滚动条槽位。
 *
 * 现象：模型清单那屏内容高度卡在临界点，滚动条反复出现/消失；右对齐的
 * 「模型数量」列整块左右移动 6px（用户录屏实证）。ChatPage 的滚动区
 * 早已有 [scrollbar-gutter:stable]，设置弹窗漏了。
 *
 * 为什么钉源码而不是量渲染：headless Chromium 用覆盖式滚动条（不占宽），
 * 运行时量 clientWidth 在两态下相同 —— 假绿。源码断言 + 内置反向探针
 * 才真正钉住「这个槽位被显式声明了」。
 */
const settingsSrc = fs.readFileSync(path.join(SRC, 'components', 'SettingsPage.tsx'), 'utf8');
const scrollerLine = settingsSrc.split(/\r?\n/).find(l => l.includes('tc-scroll-fade') && l.includes('overflow-y-auto')) ?? '';
ok(
  scrollerLine.includes('[scrollbar-gutter:stable]'),
  '设置弹窗滚动区预留滚动条槽位（右侧数字列不左右抖）',
  '漏掉时：内容高度卡临界点 → 滚动条反复出现/消失 → 右对齐数字列整块横移'
);
ok(
  !scrollerLine.replace('[scrollbar-gutter:stable]', '').includes('scrollbar-gutter'),
  '反向探针：去掉槽位声明必须判红',
  '探针仍绿 = 断言没真正钉住这个类'
);

// ── M/N/O：闸门盲区（2026-12-22）─────────────────────────────────────
/**
 * 为什么补这三组
 *
 * A–D 只拦 Tailwind 任意值类（`bg-[#hex]` / `text-[13.5px]`）与内联 `fontSize`。
 * 下面三类绕过它们完全看不见，2026-12-22 令牌排查实测存量：
 *
 *   M  TS/TSX 里的裸色值      style={{ color: '#fff' }} / rgba(0,0,0,0.3)
 *   N  CSS 里的裸色值         .x { color: #c792ea; }（自定义属性声明与 alpha 遮罩除外）
 *   O  Tailwind 默认色板类    text-white / bg-black/5 / bg-gray-100
 *
 * 它们不经过令牌：深色主题下不跟着翻，改令牌也不会联动。
 * 三组都是棘轮：先冻结存量、只许减不许增；白名单文件级放行并写明理由。
 */
const RAW_TS_WHITELIST = new Map([
  ['agentLogos.ts', 'Agent 品牌 Logo 身份色（数据，不是界面语义色）'],
  ['agentPalette.ts', 'Agent 身份色板（数据，不随主题反转）'],
  ['graphPalette.ts', '图谱 Canvas 调色板：从 CSS 变量读值，十六进制只是兜底'],
  ['AgentAvatar.tsx', '聊天主界面基准：头像身份色上的反色描边，本轮冻结'],
  ['ChatMessages.tsx', '聊天主界面基准（生图头像色），本轮冻结'],
  ['SdkAccountSwitcher.tsx', '聊天主界面输入区（composer）基准，本轮冻结'],
  ['AvatarCropDialog.tsx', '图像裁剪遮罩/画布常量（黑底、压暗、白色预览环），非主题面'],
]);
const RAW_TS_HEX_RE = /#[0-9a-fA-F]{3,8}\b/g;
const RAW_TS_FN_RE = /\b(?:rgba?|hsla?)\(\s*[\d.]/g;
const RAW_TS_BASELINE = 0;

const rawTsHits = [];
for (const file of files) {
  const rel = path.relative(SRC, file).split(path.sep).join('/');
  if (RAW_TS_WHITELIST.has(path.basename(file))) continue;
  const lines = blankComments(fs.readFileSync(file, 'utf8')).split(/\r?\n/);
  lines.forEach((line, i) => {
    for (const re of [RAW_TS_HEX_RE, RAW_TS_FN_RE]) {
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(line)) !== null) rawTsHits.push(`${rel}:${i + 1} ${m[0]}`);
    }
  });
}
fixture('M', RAW_TS_HEX_RE, "style={{ color: '#fff' }}", "style={{ color: 'var(--tc-on-brand)' }}");
fixture('M', RAW_TS_FN_RE, "background: 'rgba(0,0,0,0.3)'", "background: 'color-mix(in srgb, var(--td-success-color) 12%, transparent)'");
ratchet('M', 'TS/TSX 裸色值只许减不许增（白名单文件除外）', rawTsHits.length, RAW_TS_BASELINE, rawTsHits.slice(0, 12).join(' | '));

// N：CSS 裸色值（自定义属性声明 / alpha 遮罩 / 纯变量通道不算）
const cssAll = [];
(function walkCss(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walkCss(p);
    else if (/\.css$/.test(e.name)) cssAll.push(p);
  }
})(SRC);
function stripCssNonColors(text) {
  let s = blankComments(text);
  // 自定义属性声明（含多行值）：令牌定义本身就在写值
  s = s.replace(/(^|[\s{;])--[\w-]+\s*:[^;]*;/g, m => m.replace(/[^\n]/g, ' '));
  // alpha 遮罩：mask 的颜色不可见，只取 alpha
  s = s.replace(/(?:^|[\s{;])(?:-webkit-)?mask(?:-image)?\s*:[^;]*;/g, m => m.replace(/[^\n]/g, ' '));
  s = s.replace(/url\([^)]*\)/g, '');
  return s;
}
const RAW_CSS_RE = /#[0-9a-fA-F]{3,8}\b|\b(?:rgba?|hsla?)\([^)]*\)/g;
const RAW_CSS_BASELINE = 0;
const rawCssHits = [];
for (const file of cssAll) {
  const rel = path.relative(SRC, file).split(path.sep).join('/');
  const lines = stripCssNonColors(fs.readFileSync(file, 'utf8')).split(/\r?\n/);
  lines.forEach((line, i) => {
    RAW_CSS_RE.lastIndex = 0;
    let m;
    while ((m = RAW_CSS_RE.exec(line)) !== null) {
      if (/^rgba?\(\s*var\(/.test(m[0])) continue; // 通道来自变量，不是裸色值
      rawCssHits.push(`${rel}:${i + 1} ${m[0]}`);
    }
  });
}
fixture('N', RAW_CSS_RE, '.probe { color: #c792ea; }', '.probe { color: var(--tc-on-brand); }');
ok(
  !/#[0-9a-fA-F]{3,8}/.test(stripCssNonColors('.x { --probe: #fff; }')),
  '[自检] N 不把自定义属性声明当裸色值',
  '令牌定义本身必须能写值，否则整条规则自相矛盾'
);
ok(
  !/#[0-9a-fA-F]{3,8}/.test(stripCssNonColors('.x { mask-image: linear-gradient(#000, transparent); }')),
  '[自检] N 不把 alpha 遮罩的 #000 当裸色值',
  'mask 的颜色不可见，只取 alpha'
);
ratchet('N', 'CSS 裸色值只许减不许增（自定义属性 / alpha 遮罩除外）', rawCssHits.length, RAW_CSS_BASELINE, rawCssHits.slice(0, 12).join(' | '));

// O：Tailwind 默认色板类（不经令牌的调色板）
const TW_PALETTE_WHITELIST = new Map([
  ['AgentAvatar.tsx', '聊天主界面基准：头像内反色文字，本轮冻结'],
  ['SdkAccountSwitcher.tsx', '聊天主界面输入区（composer）基准，本轮冻结'],
]);
const TW_PALETTE_RE = /\b(?:bg|text|border|ring|fill|stroke|from|via|to|outline|decoration|divide|accent|caret|placeholder)-(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|white|black)(?:-\d{2,3})?(?:\/\d+)?\b/g;
const TW_PALETTE_BASELINE = 0;
const twPaletteHits = [];
for (const file of files) {
  const rel = path.relative(SRC, file).split(path.sep).join('/');
  if (TW_PALETTE_WHITELIST.has(path.basename(file))) continue;
  const lines = blankComments(fs.readFileSync(file, 'utf8')).split(/\r?\n/);
  lines.forEach((line, i) => {
    TW_PALETTE_RE.lastIndex = 0;
    let m;
    while ((m = TW_PALETTE_RE.exec(line)) !== null) twPaletteHits.push(`${rel}:${i + 1} ${m[0]}`);
  });
}
fixture('O', TW_PALETTE_RE, 'className="bg-black/5 text-white"', 'className="hover:bg-[var(--tc-fill-hover)] text-body"');
ratchet('O', 'Tailwind 默认色板类只许减不许增（白名单文件除外）', twPaletteHits.length, TW_PALETTE_BASELINE, twPaletteHits.slice(0, 12).join(' | '));

// ── R：未定义令牌引用（2026-12-22）──────────────────────────────────
/**
 * 为什么补这一组
 *
 * 前三组防「绕过令牌」，但拦不住「写了 var(--x) 而 --x 根本不存在」：
 * 浏览器对未定义的自定义属性不报错，整条声明在计算值阶段失效 ——
 * 轻则静默回退到兜底裸色 / 继承色，重则 hover 背景、圆角直接消失。
 * 这类缺陷在源码里看着「走了令牌」，运行时却什么都没发生。
 *
 * 定义来源三处，缺一不可：
 *   1. src 下所有 CSS / TS / TSX 里的自定义属性声明；
 *   2. TDesign 自带样式表（--td-* 字体 / 圆角 / 错误色由它定义）；
 *      ⚠️ 需要 node_modules 已安装（CI 在 npm ci 之后跑本闸门）；
 *   3. 运行时注入白名单（组件 / JS 动态写入的变量，见下）。
 * 注释先抹掉；`var(--prefix-${x})` 这类动态拼接跳过（静态无法判定）。
 */
const RUNTIME_VAR_PREFIXES = ['--opc-']; // uiPrefs / 玻璃态运行时写入
const RUNTIME_VAR_NAMES = new Map([
  ['--tile', '组件内联 style 注入（模板 / Agent 图标块）'],
  ['--ui-status-color', 'StatusDot 内联注入'],
  ['--ui-status-ring', 'StatusDot 内联注入'],
  ['--tc-primary-width', 'App 分栏拖拽写入'],
  ['--tc-workspace-width', 'WorkspaceResizer / uiPrefs 写入'],
  ['--tc-card-min', 'NewChatView 内联注入'],
  ['--tc-glow-brightness', '运行时亮度旋钮（tokens.css 自带 fallback 1）'],
]);
const TDESIGN_TOKEN_CSS = [
  path.join(ROOT, 'node_modules', 'tdesign-react', 'es', 'style', 'index.css'),
  path.join(ROOT, 'node_modules', '@tdesign', 'web-components-chat', 'esm', 'style', 'index.css'),
];
const definedVars = new Set();
const VAR_DEF_RE = /(?:^|[\s{;])(--[\w-]+)\s*:/g;
for (const file of [...cssAll, ...files, ...TDESIGN_TOKEN_CSS]) {
  if (!fs.existsSync(file)) continue;
  const txt = blankComments(fs.readFileSync(file, 'utf8'));
  VAR_DEF_RE.lastIndex = 0;
  let m;
  while ((m = VAR_DEF_RE.exec(txt)) !== null) definedVars.add(m[1]);
}
const VAR_USE_RE = /var\(\s*(--[\w-]+)/g;
function isRuntimeVar(name) {
  return RUNTIME_VAR_NAMES.has(name) || RUNTIME_VAR_PREFIXES.some(p => name.startsWith(p));
}
function undefinedVarsIn(text) {
  const out = [];
  const lines = blankComments(text).split(/\r?\n/);
  lines.forEach((line, i) => {
    VAR_USE_RE.lastIndex = 0;
    let m;
    while ((m = VAR_USE_RE.exec(line)) !== null) {
      const name = m[1];
      const next = line[m.index + m[0].length] ?? '';
      if (next === '$' || next === '*') continue; // 动态拼接，静态无法判定
      if (isRuntimeVar(name) || definedVars.has(name)) continue;
      out.push({ line: i + 1, name });
    }
  });
  return out;
}
const undefinedVarHits = [];
for (const file of [...cssAll, ...files]) {
  const rel = path.relative(SRC, file).split(path.sep).join('/');
  for (const h of undefinedVarsIn(fs.readFileSync(file, 'utf8'))) {
    undefinedVarHits.push(`${rel}:${h.line} ${h.name}`);
  }
}
ok(
  undefinedVarsIn('.x { color: var(--tc-ghost); }').length === 1,
  '[自检] R 能抓到未定义令牌引用',
  '定义表或解析写错了，0 处命中不可信'
);
ok(
  undefinedVarsIn('.x { color: var(--tc-text-default); }').length === 0,
  '[自检] R 不误伤已定义令牌'
);
ok(
  undefinedVarsIn('/* var(--tc-ghost) */').length === 0,
  '[自检] R 不把注释里的示例当引用'
);
ok(
  undefinedVarsIn('`var(--tc-cap-${key})`').length === 0,
  '[自检] R 跳过动态拼接的变量名'
);
ok(
  undefinedVarsIn('.x { background: var(--opc-bubble-alpha); }').length === 0,
  '[自检] R 放行运行时注入白名单'
);
ratchet('R', '未定义令牌引用只许减不许增（运行时注入 / TDesign 自带 / 动态拼接除外）', undefinedVarHits.length, 0, undefinedVarHits.slice(0, 12).join(' | '));

if (DUMP) {
  console.log('\n闸门盲区（M/N/O/R）命中：');
  console.log(`  TS/TSX 裸色值 ${rawTsHits.length}：${rawTsHits.slice(0, 20).join(' | ') || '（无）'}`);
  console.log(`  CSS 裸色值 ${rawCssHits.length}：${rawCssHits.slice(0, 20).join(' | ') || '（无）'}`);
  console.log(`  默认色板类 ${twPaletteHits.length}：${twPaletteHits.join(' | ') || '（无）'}`);
  console.log(`  未定义令牌引用 ${undefinedVarHits.length}：${undefinedVarHits.slice(0, 20).join(' | ') || '（无）'}`);
  console.log('');
}

console.log(`\n设计系统写法审计：${total - failures.length}/${total} 通过`);
if (failures.length) {
  console.log('\n失败项：');
  for (const f of failures) console.log(`  ✗ ${f}`);
  process.exit(1);
}
console.log('✓ 全部通过\n');
