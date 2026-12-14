/**
 * 闸门：叙述型正文不得被自动升级成「命令 / 路径清单卡」（2026-12-14）。
 *
 * ## 守的是什么
 *
 * `327f62a` 让 `planAnswer` 把「反引号密集」的段落整段换成 `codelist` 段，
 * 渲染层随之显示「展开全部 / 收起 / 原文（Markdown）」。交接报告这类正文
 * 天然满是 `commit sha` / `verify:*` / 文件路径，于是**整段叙述被吞成一张
 * 清单卡**，用户第二天截图报回归。
 *
 * 根因不是阈值没调好，而是「在正文上猜结构」这个方向本身错了。`eec5048`
 * 的做法是熔断：`planAnswer` 不再调用旧启发式，所有段落保持 `md`；判定函数
 * 与 `AnswerCodeListCard` 组件保留，留给后续「结构化 AnswerBlock」用。
 *
 * ## 为什么必须有正对照
 *
 * 只断言「结果里没有 codelist」是假绿高危：把整条升级链路删掉、或者
 * `planAnswer` 直接返回空数组，这条照样绿。所以：
 *   · **正对照**：把旧启发式（`denseCodeOfParagraph` 的独立复现）喂给同一段
 *     fixture，必须判「会被升级」——证明 fixture 确实有触发力；
 *   · **反对照**：同一启发式喂普通散文必须判「不升级」——证明它不是恒真；
 *   · **能力未误伤**：严格 GFM 表仍转 `table`、代码改动行仍转 `coderef`，
 *     `AnswerCodeListCard` 组件仍在（熔断 ≠ 删功能）。
 *
 * 运行：npx tsx scripts/check-answer-codelist-regression.ts
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { planAnswer, type AnswerSegment } from '../src/answer/renderPlan.ts';

const failures: string[] = [];
let checks = 0;
function ok(cond: boolean, label: string, detail?: unknown): void {
  checks++;
  const d = detail === undefined ? '' : ` — ${String(detail)}`;
  if (!cond) failures.push(label + d);
  console.log(`  ${cond ? '✓' : '✗'} ${label}${d}`);
}

/** 用户截图同型 fixture：交接报告式叙述，反引号密度很高，但不是清单。 */
const HANDOFF_LIKE_PROSE = `开发状态完成。待排：当前分支 \`8322112\` > 2026-12-14 09:58（WORKING 中 27'）上，\`658de45\` 已把 deveco 接进定义表，但打包预览暴露真缺陷：UI 图标与资料页全对，探测却报「需要修复 · 无法解析该命令的启动垫片」。根因是 deveco 的 npm \`.cmd\` 垫片指向无扩展名 node 入口 \`node_modules\\@deveco\\deveco-code\\bin\\deveco\`，而 \`probe.ts\` 的 \`SHIM_JS_RE\` / \`SHIM_BIN_RE\` 强制要扩展名，原样返回 \`.cmd\` 后 \`isUnresolvedShim\` 判真。取证链为「修前 \`deveco.CMD\` → 真跑 \`spawn EINVAL\`；修后 \`code=0 / 0.3.1-stable\`」。只读核查还看到 \`git log -3\`、\`origin/main\`、\`git diff ba27f58..HEAD --name-only\`、\`data/\`、\`hooks:install\`、\`verify:model-catalog\` 这些变更，待提交清单很长，不要把这些反引号片段抽成命令清单。`;

const COMMIT_DENSE_PROSE = `当前工作区干净，\`8322112\` 与 \`658de45\` 均已本地提交；\`origin/main\` 落后两笔。未做项包括 \`codex --version\` 的 \`spawn EINVAL\`、\`claude/gemini\` 垫片引用缺失、\`extensions/targets.ts\` 未加 \`deveco\`、\`cliConfiguredModels\` env 表未同步。打包参数 \`--noproxy '*'\` 与 \`CODEBUDDY_SAFE_DELETE_ENABLED=0\` 只用于构建环境，不属于正文清单。`;

const FIXTURES: Array<[string, string]> = [
  ['交接报告叙述正文', HANDOFF_LIKE_PROSE],
  ['commit 与 flag 密集叙述', COMMIT_DENSE_PROSE],
];

/* ── [A] 主断言：两段 fixture 都保持单个 md 段 ─────────────────── */
console.log('\n[A] 叙述型正文保持 md');

for (const [label, text] of FIXTURES) {
  for (const streaming of [false, true]) {
    const segments: AnswerSegment[] = planAnswer(text, { streaming });
    const kinds = segments.map(s => s.kind);
    ok(segments.length === 1 && segments[0]?.kind === 'md',
      `A ${label} streaming=${streaming}：只有一个 md 段`, JSON.stringify(kinds));
    const seg = segments[0] as Extract<AnswerSegment, { kind: 'md' }> | undefined;
    ok(seg?.text === text, `A ${label} streaming=${streaming}：正文逐字保留`,
      seg ? `${seg.text.length} 字 / 原文 ${text.length} 字` : '没有 md 段');
  }

  const serialized = JSON.stringify(planAnswer(text, { streaming: false }));
  for (const forbidden of ['codelist', '展开全部', '收起', '原文（Markdown）']) {
    ok(!serialized.includes(forbidden), `A ${label}：不出现「${forbidden}」`);
  }
}

/* ── [B] 正对照：旧启发式对同一 fixture 必须判「会升级」 ─────────
 *
 * 这是给 [A] 的敏感度自证。fixture 若哪天被改短、反引号被删掉，[A] 依然
 * 全绿（本来就不会触发），但这条会红 —— 提醒「你已经测不到那个 bug 了」。
 * 复现口径与 `327f62a` 的 `denseCodeOfParagraph` 一致，仅用于自证，不参与产品逻辑。
 */
console.log('\n[B] 旧启发式的正/反对照');

function oldHeuristicWouldUpgrade(paragraph: string): boolean {
  const trimmed = paragraph.trim();
  if (!trimmed) return false;
  if (/^\s*(?:```|~~~|#{1,6}\s|>|[-*+]\s|\d+[.)]\s|\|)/.test(trimmed)) return false;
  if (trimmed.includes('```') || trimmed.includes('~~~')) return false;

  const re = /`([^`\n]+)`/g;
  const items: string[] = [];
  let codeChars = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(trimmed)) !== null) {
    const value = (m[1] ?? '').trim();
    if (!value) continue;
    items.push(value);
    codeChars += value.replace(/\s/g, '').length;
  }
  if (items.length < 4 || codeChars < 80) return false;

  const visible = trimmed.replace(/`/g, '').replace(/\s/g, '').length;
  if (!visible || codeChars / visible < 0.35) return false;

  const codeLike = items.filter(v =>
    /[\\/.:=(){}\[\]<>$#@'*\-]|^\$/.test(v)
    || /^(?:git|npm|pnpm|yarn|bun|cd|ls|cat|grep|curl|node|npx|tsx|python|pip)\b/.test(v)
  ).length;
  return codeLike >= Math.ceil(items.length / 2);
}

for (const [label, text] of FIXTURES) {
  ok(oldHeuristicWouldUpgrade(text), `B ${label}：旧启发式确实会判「升级」（fixture 有触发力）`,
    '若这条红，说明 fixture 已经测不到原 bug');
}
ok(!oldHeuristicWouldUpgrade('这是一段普通叙述，没有任何行内代码，也不该被当成清单。'),
  'B 反对照：普通散文不会被判升级（正对照不是恒真）');
ok(!oldHeuristicWouldUpgrade('只有 `一个` 片段，`两个` 也不算密集。'),
  'B 反对照：零星行内代码不会被判升级');

/* ── [C] 熔断没有误伤既有升级能力 ─────────────────────────────── */
console.log('\n[C] 既有升级能力未受影响');

const table = planAnswer('| 文件 | 角色 |\n| --- | --- |\n| a.txt | 文档 |\n| b.txt | 配置 |\n');
ok(table[0]?.kind === 'table', 'C-1 严格 GFM 表仍升级成表格卡', table.map(s => s.kind).join(','));

const codeRef = planAnswer('src/answer/renderPlan.ts L128–L176 +12 −3\n');
ok(codeRef[0]?.kind === 'coderef', 'C-2 严格代码改动行仍升级成代码改动卡', codeRef.map(s => s.kind).join(','));

const cards = readFileSync(join(process.cwd(), 'src/components/AnswerCards.tsx'), 'utf8');
ok(/export function AnswerCodeListCard\b/.test(cards),
  'C-3 AnswerCodeListCard 组件仍保留（熔断只是不再自动触发，不是删功能）');
ok(/export function planAnswer\b/.test(readFileSync(join(process.cwd(), 'src/answer/renderPlan.ts'), 'utf8')),
  'C-4 planAnswer 仍是正文规划的单一入口');

console.log('');
if (failures.length > 0) {
  console.log(`✗ ${failures.length} 项失败（共 ${checks} 项）：\n`);
  failures.forEach((f, i) => console.log(`  ${i + 1}. ${f}`));
  process.exit(1);
}
console.log(`✓ ${checks}/${checks} 全部通过`);
