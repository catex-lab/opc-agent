/**
 * 计划确认卡（C4 期二）回归闸门。
 *
 * 覆盖完成标准里最容易被假绿糊弄过去的四件事：
 *   1. 三条编辑语义真成立：改标题 / 换 Agent / 删条目后进脚本的内容跟着变；
 *   2. 确认前不发执行请求——这一层由纯函数保证：未确认时没有任何副作用，
 *      编译只发生在 confirm() 里，取消路径完全不碰脚本；
 *   3. 编译产物是 /api/workflow/run 能直接吃的脚本，且每个 assign 的成员
 *      都在可用名单里、字符串字面量不会被引号/换行打断；
 *   4. 公共聊天不刷屏——编译出的脚本只有一条 ctx.note 摘要，不是逐工具输出。
 *
 * 反向探针另有 scripts/verify-plan-card-probe.ts（改坏编译后本闸门必须精确红）。
 * 不进主链，避免整链运行时改工作树。
 */
import {
  normalizePlanItems,
  compilePlanToScript,
  seedPlanFromMembers,
  planItemPrompt,
  type PlanItem,
} from '../src/planCard.js';

const failures: string[] = [];
let total = 0;

function ok(cond: boolean, label: string, detail?: string): void {
  total += 1;
  if (!cond) failures.push(detail ? `${label} —— ${detail}` : label);
}

function eq(actual: unknown, expected: unknown, label: string): void {
  total += 1;
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) failures.push(`${label}\n      实际: ${a}\n      期望: ${e}`);
}

// ── [1] seed：每人一条草稿，去重、不吃空 id ────────────────────────────
{
  const seeded = seedPlanFromMembers(['workbuddy', 'codex', 'workbuddy', ''], '拆分登录页');
  eq(seeded.map(i => i.agentId), ['workbuddy', 'codex'], 'seed：成员去重、空 id 丢弃');
  ok(seeded.every(i => i.title.includes('拆分登录页')), 'seed：任务名写进每条草稿标题');
  eq(seedPlanFromMembers([], 'x'), [], 'seed：没有成员就没有草稿');
}

// ── [2] 编辑语义：改标题 / 换 Agent / 删条目 ────────────────────────────
{
  const members = ['alpha', 'beta', 'gamma', 'delta'];
  const items: PlanItem[] = [
    { title: '写登录页', agentId: 'alpha' },
    { title: '补单测', agentId: 'beta' },
    { title: '写文档', agentId: 'gamma' },
  ];

  // 改标题
  const renamed = items.map((it, i) => (i === 0 ? { ...it, title: '写注册页' } : it));
  const renamedScript = compilePlanToScript(renamed)!;
  ok(renamedScript.includes('写注册页'), '改标题：新标题进了脚本');
  ok(!renamedScript.includes('写登录页'), '改标题：旧标题不残留');

  // 换 Agent：把 beta 那条换成还没占用的 delta，归属必须跟着变
  const reassigned = items.map((it, i) => (i === 1 ? { ...it, agentId: 'delta' } : it));
  const reassignedClean = normalizePlanItems(reassigned, members);
  eq(
    reassignedClean.map(i => i.agentId),
    ['alpha', 'delta', 'gamma'],
    '换 Agent：改完的归属生效且顺序不变'
  );
  const reassignedScript = compilePlanToScript(reassignedClean)!;
  ok(!reassignedScript.includes('"beta", "补单测"'), '换 Agent：脚本里旧归属不再配到那条任务');

  // 删条目：删中间那条
  const removed = items.filter((_, i) => i !== 1);
  const removedScript = compilePlanToScript(removed)!;
  ok(!removedScript.includes('补单测'), '删条目：被删的子任务不进脚本');
  ok((removedScript.match(/ctx\.assign\(/g) ?? []).length === 2, '删条目：assign 数量减一');
}

// ── [3] 校验：非法成员/空标题/重复成员一律丢弃 ───────────────────────────
{
  const raw = [
    { title: '有效', agentId: 'alpha' },
    { title: '', agentId: 'beta' },
    { title: '没这个成员', agentId: 'ghost' },
    { title: '重复', agentId: 'alpha' },
    { title: ' 带空格 ', agentId: 'beta', workDir: ' /repo ', note: ' 依赖上一步 ' },
    null,
    42,
  ];
  const clean = normalizePlanItems(raw, ['alpha', 'beta']);
  eq(
    clean,
    [
      { title: '有效', agentId: 'alpha' },
      { title: '带空格', agentId: 'beta', workDir: '/repo', note: '依赖上一步' },
    ],
    '校验：空标题/非法成员/重复/非对象全丢弃，首尾空白清掉'
  );
}

// ── [4] 编译产物：脚本可执行、字面量不注入、信息不丢 ──────────────────────
{
  const items: PlanItem[] = [
    { title: '标题带"引号"和\n换行', agentId: 'alpha', workDir: '/my repo', note: '依赖 A 的结果' },
  ];
  const script = compilePlanToScript(items)!;
  ok(script.startsWith('export default async function run(ctx) {'), '编译：函数式入口正确');
  ok((script.match(/ctx\.assign\(/g) ?? []).length === 1, '编译：一条子任务一个 assign');

  // 引号/换行必须被 JSON.stringify 转义成合法字面量（不是裸着打断语法）
  ok(script.includes('\\"引号\\"'), '编译：标题里的引号被转义');
  ok(script.includes('\\n换行'), '编译：标题里的换行被转义');

  // 工作区与备注（依赖只作为 note 文案）不能蒸发
  const prompt = planItemPrompt(items[0]);
  ok(prompt.includes('工作区：/my repo'), '编译：工作区信息进下发文案');
  ok(prompt.includes('备注：依赖 A 的结果'), '编译：依赖作为 note 文案保留（不建 DAG）');
  eq(compilePlanToScript([]), null, '编译：空计划返回 null，确认按钮据此拦下');

  // 公共聊天不刷屏：只有一条 note 摘要，不是逐工具输出
  ok((compilePlanToScript(items)!.match(/ctx\.note\(/g) ?? []).length === 1,
    '公共聊天：脚本只发一条 note 摘要');
}

// ── [5] 反向契约：不能出现 dependsOn / DAG 字样 ──────────────────────────
{
  const script = compilePlanToScript([
    { title: 'A', agentId: 'alpha' },
    { title: 'B', agentId: 'beta' },
  ])!;
  ok(!/dependsOn|depends_on/.test(script), '契约：不引入 dependsOn 字段');
  ok(!/\.then\(/.test(script), '契约：不引入顺序依赖链（全部并行）');
}

console.log(`\n=== ${total - failures.length}/${total} 通过 ===`);
if (failures.length) {
  console.log('✗ 失败项：');
  for (const f of failures) console.log(`  · ${f}`);
  process.exit(1);
}
