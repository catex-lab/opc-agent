/**
 * UI 文案治理闸门（AGENTS.md §10，2026-11-14）。
 *
 * 三层：
 *   [C1] 禁词扫描 —— zh/en i18n 值 + 组件可见文本，禁词零命中
 *   [C2] 长度棘轮 —— i18n 值超过 60 字的条数只许减不许增（基线见 BASELINE）
 *   [P] 反向探针 —— 把禁词表删掉一个词，自检样本必须变红（--probe=no-blacklist）
 *
 * 范围与口径：
 *   - i18n（zh/en）是文案的权威来源，逐条扫值；
 *   - 组件 tsx 只扫「字符串字面量中的禁词」（剥掉行注释与块注释）；
 *   - InfoHint/Tooltip 内的长文本不受 30 字限制（渐进披露合规），
 *     但 60 字棘轮对 i18n 全量生效（InfoHint 文案也在 i18n 里）。
 *
 * 运行：npx tsx scripts/verify-copy-governance.ts [--probe=no-blacklist]
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const probe = (() => {
  const eq = process.argv.find(a => a.startsWith('--probe='));
  if (eq) return eq.slice('--probe='.length);
  const i = process.argv.indexOf('--probe');
  return i >= 0 ? process.argv[i + 1] : null;
})();

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

/** B6 禁词清单（AGENTS.md §10.4）。探针会试图删词——删了必须红。 */
const BANNED_WORDS = [
  '点击此按钮',
  '该按钮用于',
  '此功能',
  '本页面',
  '该页面',
  '将会',
  '用于帮助',
  '请注意',
  '温馨提示',
  '可以实现',
  '该操作会',
  '点击后',
  '您可以在此',
];

/** 纯函数：一段文本里命中的禁词（去重、按表顺序）。自检与扫描共用 */
export function findBanned(text: string, banned: string[] = BANNED_WORDS): string[] {
  return banned.filter(w => text.includes(w));
}

/**
 * 长度棘轮基线：i18n 值 > 60 字的条数（治理后实测 93 条，只许减不许增）。
 *
 * 为什么是 93 而不是 0：其中大部分是 InfoHint/Tooltip 的**渐进披露**文本
 * （AGENTS.md §10.3 允许的位置），30 字预算只约束常驻 helper——闸门无法
 * 从 i18n 键名区分渲染位置，所以按「总量只减不增」棘轮：新增长文案必须
 * 同时消化等量旧文案。
 *
 * 基线迁移（2026-11-18，UI 批量优化后 93→96）：按 UI 审查报告批量改写
 * 设置页/记忆/群设置/权限文案（提交 a5f5166），新增分区与提示的必要英文
 * 渐进披露文案净 +3 条（zh 侧净 -1、en 侧净 +4）。本次是一次性文案重构
 * 的基线调整；此后仍只减不增（新增长文案必须消化等量旧文案）。
 *
 * 基线迁移（2026-11-19，96→98）：整改瘦身批次 2 时跑整闸门暴露的**存量漂移**
 * ——a5f5166 之后又有 2 条英文长文案（WorkBuddy 登录指引等）进库，而当时
 * 只跑了 5 个 UI 闸门，本闸门没跑。本次改动（运行组件下载）新增的 i18n
 * 文案全部 ≤60 字，对计数贡献为 0；这里只把基线对齐到实测值。
 *
 * 基线迁移（2026-12-16，98→99）：批次 1 的 CDP 安全开关新增
 * `settings.cdp.activeWarning`（英文 116 字），是一条**不能压缩的安全告警**
 * ——它要在用户打开远程调试时把「本机任何程序都能操控这个应用」讲清楚，
 * 缩到 60 字会丢掉限定条件。同样属于「存量漂移」：批次 0–4 期间没跑整链，
 * 本闸门没被覆盖到。此后仍只减不增。
 *
 * 2026-12-20 存量漂移收口（104→99，不改基线）：整链复跑时实测 104 条，本次把
 * 5 条刚过线（61 字）的英文提示各压缩 1–6 字回到 ≤60 字（appearanceHint /
 * answerLanguage.info / remote.securityHint / wbProfile.hint / wbProfile.badResponse），
 * 其余存量不动；基线维持 99。
 *
 * 2026-12-24 文案治理（99→81，降基线锁成果）：压缩中文侧全部 8 条非豁免 >60 字
 * 文案与 28 条英文 >60 字提示（共净减 36 条），实测总数 117→81；安全类关键限定
 * （如 cdp.activeWarning）未删条件。此后基线 81 只减不增。
 */
const LONG_VALUE_BASELINE = 81;
/** 长度豁免前缀：关于页法务文案是特例 */
const LENGTH_EXEMPT_PREFIXES = ['settings.about.'];

let pass = 0;
let fail = 0;
const failedNames: string[] = [];
function check(name: string, fn: () => void): void {
  try {
    fn();
    pass += 1;
    if (!probe) console.log(`  ✓ ${name}`);
  } catch (e) {
    fail += 1;
    failedNames.push(name);
    console.error(`  ✗ ${name}: ${(e as Error).message.split('\n')[0]}`);
  }
}

/** 读取 i18n 文件的全部键值对（单引号字符串，与 i18n 文件格式一致） */
function readI18nValues(rel: string): Array<{ key: string; value: string }> {
  const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
  const out: Array<{ key: string; value: string }> = [];
  const re = /'([\w.]+)':\s*'((?:[^'\\]|\\.)*)'/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src))) {
    out.push({ key: m[1], value: m[2] });
  }
  return out;
}

/** 组件文件的禁词扫描：剥掉注释行后按禁词表查 */
function scanComponents(banned: string[]): Array<{ file: string; line: number; word: string }> {
  const dir = path.join(ROOT, 'src', 'components');
  const hits: Array<{ file: string; line: number; word: string }> = [];
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith('.tsx') && !f.endsWith('.ts')) continue;
    const src = fs.readFileSync(path.join(dir, f), 'utf8');
    const lines = src.split('\n');
    for (let i = 0; i < lines.length; i++) {
      let line = lines[i]!;
      if (line.trim().startsWith('//')) continue;
      line = line.replace(/\/\*[\s\S]*?\*\//g, ''); // 块注释
      for (const w of banned) {
        if (line.includes(w)) {
          hits.push({ file: f, line: i + 1, word: w });
          break;
        }
      }
    }
  }
  return hits;
}

function contracts(mutatedBanned?: string[]): void {
  const banned = mutatedBanned ?? BANNED_WORDS;

  const zh = readI18nValues('src/i18n/zh.ts');
  const en = readI18nValues('src/i18n/en.ts');

  check('禁词扫描：i18n（zh+en）零命中', () => {
    for (const { key, value } of [...zh, ...en]) {
      const hits = findBanned(value, banned);
      assert.equal(hits.length, 0, `${key} 命中禁词：${hits.join('、')}`);
    }
  });

  check('禁词扫描：组件 tsx 零命中', () => {
    const hits = scanComponents(banned);
    assert.equal(hits.length, 0, hits.slice(0, 3).map(h => `${h.file}:${h.line} ${h.word}`).join(' / '));
  });

  check('自检：样本含禁词必须被抓到', () => {
    const sample = '保存 保存后本页面将刷新。';
    const hits = findBanned(sample, banned);
    assert.ok(hits.includes('本页面'), '样本禁词未被抓到');
  });

  if (!probe) {
    check('长度棘轮：i18n 超过 60 字的条数 ≤ 基线', () => {
      const exempt = (key: string) => LENGTH_EXEMPT_PREFIXES.some(p => key.startsWith(p));
      const longZh = zh.filter(v => v.value.length > 60 && !exempt(v.key));
      const longEn = en.filter(v => v.value.length > 60 && !exempt(v.key));
      const total = longZh.length + longEn.length;
      assert.ok(
        total <= LONG_VALUE_BASELINE,
        `超长文案 ${total} 条 > 基线 ${LONG_VALUE_BASELINE}：${[...longZh, ...longEn]
          .slice(0, 5)
          .map(v => v.key)
          .join('、')}…（每条应 ≤60 字；更长请移入 InfoHint/帮助中心）`
      );
    });
  }
}

/** 详情区块标题：英文界面不许再出现硬编码中文（P0-14 的部分整改） */
function detailHeadings(): void {
  const src = fs.readFileSync(
    path.join(ROOT, 'src/components/AgentDetailSections.tsx'), 'utf8'
  );
  const zh = fs.readFileSync(path.join(ROOT, 'src/i18n/zh.ts'), 'utf8');
  const en = fs.readFileSync(path.join(ROOT, 'src/i18n/en.ts'), 'utf8');
  const keys = [
    'agentDetail.section.basic', 'agentDetail.section.identity',
    'agentDetail.section.account', 'agentDetail.section.expertise',
    'agentDetail.section.capabilityOverview',
    'agentDetail.section.intro', 'agentDetail.section.tech',
  ];
  // 2026-11-26 UI 收口：原「过程能力」「可承接的任务」两个 section 合并为
  // 「能力概览」，两者降级为卡内的行标签（agentDetail.row.*），也走 i18n。
  const rowKeys = ['agentDetail.row.process', 'agentDetail.row.tasks'];
  check('详情区块标题走 i18n，中英两份键齐全（含能力概览与两个行标签）', () => {
    assert.ok(keys.every(k => src.includes(`t('${k}')`)),
      '组件里还有标题没走 t()');
    assert.ok(rowKeys.every(k => src.includes(`t('${k}')`)),
      '能力概览卡内的行标签没走 t()');
    assert.ok(keys.concat(rowKeys).every(k => zh.includes(`'${k}':`) && en.includes(`'${k}':`)),
      '中英语言包有键缺失');
    assert.ok(!/>\s*(基本信息|身份|账号与权益|擅长领域|过程能力|可承接的任务|介绍|技术信息)\s*</.test(src),
      '仍有硬编码中文标题节点');
  });
  check('可承接的任务行不再挂重复的数据形式图标', () => {
    // 2026-11-26 收口：modes 由 toAgentInfo 从 capabilities 派生时写死，
    // 每条 skill 的 ⓘ 点开几乎都是同一句 text/plain，2~6 次重复。
    // 否定式配肯定式：先证明区块存在，再钉区内无 InfoHint，避免整块删掉也绿。
    // 区块现在是能力概览卡内的行 div（不再是独立 section），非贪婪匹配到
    // 卡片所在 section 的收尾为止 —— 能力概览标题的 InfoHint 在它之前，不受影响。
    const block = src.match(/data-agent-skills[\s\S]*?<\/section>/)?.[0] ?? '';
    assert.ok(block.length > 0, '找不到可承接的任务区块，断言失效');
    assert.ok(!block.includes('<InfoHint'), '又给每条 skill 挂回了数据形式说明图标');
  });
}

async function run(): Promise<void> {
  console.log(probe ? `UI 文案治理闸门（探针模式：${probe}）` : 'UI 文案治理闸门（AGENTS.md §10）');
  // 删词探针必须传「真正的字符串数组」，不能传 filter 函数——否则 contracts 里
  // banned.filter 抛 TypeError 也会被误判成「探针有效」（2026-12-24 修复的既有假探针）。
  const mutatedBanned =
    probe === 'no-blacklist' ? BANNED_WORDS.filter(w => w !== '本页面') : undefined;
  detailHeadings();
  contracts(mutatedBanned);
  console.log(`\n═══ 结果：${pass} 通过 / ${fail} 失败 ═══`);
  if (probe) {
    // 只认「挂在预期的目标断言上」：无关断言变红或 TypeError 都不算探针有效。
    const expectedFailures = ['自检：样本含禁词必须被抓到'];
    const exactHit =
      fail === expectedFailures.length &&
      expectedFailures.every(name => failedNames.includes(name));
    if (!exactHit) {
      console.error(
        `探针失败：变异（${probe}）后失败项不符合预期——实际变红 [${failedNames.join('、') || '无'}]，预期 [${expectedFailures.join('、')}]`
      );
      process.exit(1);
    }
    console.log(`探针有效：删去「本页面」后精确命中 ${fail} 条目标断言（样本漏检）`);
    process.exit(0);
  }
  if (fail > 0) process.exit(1);
}

// assert 供 check 使用（保持与其它闸门同构）
import assert from 'node:assert';

void run();
