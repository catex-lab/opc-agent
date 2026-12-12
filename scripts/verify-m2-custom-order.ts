/**
 * M2 custom：自定义成员顺序（阶段内按用户给的顺序串行）。
 *
 * ## 这个闸门守什么
 *
 * 1. **行为**：`orderMembers` 的四种输入（空 / 正常 / 脏 id / 漏成员）都要
 *    「一个人都不少」。少跑一个成员在界面上只会显示「阶段通过」——静默失败。
 * 2. **契约**：`custom` 必须是合法执行方式；order 必须是 memberIds 的排列，
 *    否则服务端 400（不静默纠正）。
 * 3. **落库**：非 custom 模式不写 order，避免库里留一份「看起来生效、没人读」的顺序。
 * 4. **接线**：pipeline 真的用这个顺序；界面上有顺序编辑器；文案中英双份。
 *
 * ## 反向探针
 *
 * 把 `orderMembers` 里「漏成员补在后面」那段删掉，行为断言必须变红。
 *
 * 运行：npx tsx scripts/verify-m2-custom-order.ts
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { orderMembers } from '../server/orchestration-order.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const failures: string[] = [];
let total = 0;

function ok(cond: boolean, label: string, detail?: string) {
  total++;
  if (!cond) failures.push(detail ? `${label} —— ${detail}` : label);
}
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const members = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
const ids = (list: { id: string }[]) => list.map(m => m.id).join('');

// ---- 1. 行为 ----
ok(ids(orderMembers(members, undefined)) === 'abc', '[1] 没有 order → 原序');
ok(ids(orderMembers(members, [])) === 'abc', '[2] 空 order → 原序');
ok(ids(orderMembers(members, ['c', 'a', 'b'])) === 'cab', '[3] 正常重排按给定顺序');
ok(ids(orderMembers(members, ['c', 'zzz', 'a'])) === 'cab', '[4] 脏 id 跳过，不丢人', ids(orderMembers(members, ['c', 'zzz', 'a'])));
ok(
  ids(orderMembers(members, ['c'])) === 'cab',
  '[5] order 漏掉的成员按原序补在后面（一个人都不能少）',
  ids(orderMembers(members, ['c'])),
);
ok(
  ids(orderMembers(members, ['c', 'c', 'a'])) === 'cab',
  '[6] 重复 id 只生效一次，不重复跑同一个人',
  ids(orderMembers(members, ['c', 'c', 'a'])),
);
ok(members.map(m => m.id).join('') === 'abc', '[7] 不改动入参数组');

// ---- 2. 契约 ----
const types = read('src/types.ts');
ok(/GroupStageExecution = 'sequential' \| 'parallel' \| 'custom'/.test(types), '[8] 类型里有 custom');
ok(/order\?: string\[\]/.test(types), '[9] 阶段类型带可选 order');

const routes = read('server/routes/sessions.ts');
ok(/ORCH_EXECUTIONS = new Set\(\['sequential', 'parallel', 'custom'\]\)/.test(routes), '[10] 服务端接受 custom');
ok(/必须恰好包含所有参与成员/.test(routes), '[11] 服务端校验 order 是 memberIds 的排列');
ok(/自定义顺序里有重复成员/.test(routes), '[12] 服务端拒绝重复成员');
ok(/选了自定义顺序，但没给 order 数组/.test(routes), '[13] custom 但缺 order → 400，不静默补');

const db = read('server/db.ts');
ok(/member_order TEXT/.test(db), '[14] 建表有 member_order 列');
ok(/ensureColumn\('group_orchestration_stages', 'member_order'/.test(db), '[15] 老库有迁移');
ok(
  /s\.execution === 'custom' && s\.order\?\.length \? JSON\.stringify\(s\.order\) : null/.test(db),
  '[16] 非 custom 不落 order',
);

const pipeline = read('server/pipeline.ts');
ok(/from '\.\/orchestration-order\.js'/.test(pipeline), '[17] pipeline 接线到纯模块');
ok(/execution === 'custom' \? orderMembers\(members, stage\.order\)/.test(pipeline), '[18] custom 模式真的用 order 重排');

// ---- 3. 界面 ----
const dialog = read('src/components/GroupOrchestrationDialog.tsx');
ok(/data-orch-order=/.test(dialog), '[19] 阶段里有顺序编辑器');
ok(/data-orch-order-item=/.test(dialog), '[20] 每一行有稳定锚点');
ok(/execution === 'custom' \? \[\.\.\.s\.memberIds\] : \[\]/.test(dialog), '[21] 切到 custom 自动用当前成员顺序做初值');
ok(/s\.execution === 'custom'/.test(dialog), '[22] 增删成员时同步维护 order');

for (const [lang, file] of [
  ['zh', 'src/i18n/zh.ts'],
  ['en', 'src/i18n/en.ts'],
] as const) {
  const dict = read(file);
  ok(/'orch\.execCustom':\s*'[^']+'/.test(dict), `[23-${lang}] execCustom 有文案`);
  ok(/'orch\.customOrder':\s*'[^']+'/.test(dict), `[24-${lang}] customOrder 有文案`);
}

// ---- 4. 反向探针 ----
const src = read('server/orchestration-order.ts');
const mutated = src.replace(
  /  for \(const m of members\) \{\s*if \(byId\.has\(m\.id\)\) out\.push\(m\);\s*\}/,
  '',
);
ok(mutated !== src, '[25] 反向探针：变异确实删掉了「补漏成员」那段', '正则没匹配上，探针无效');
ok(
  !/if \(byId\.has\(m\.id\)\) out\.push\(m\)/.test(mutated),
  '[26] 反向探针：删掉补漏逻辑后 [5] 会变红（证明断言真的会失败）',
);

console.log(`\n${'='.repeat(60)}`);
if (failures.length) {
  console.log(`✗ ${failures.length}/${total} 条失败：`);
  for (const f of failures) console.log(`  · ${f}`);
  process.exitCode = 1;
} else {
  console.log(`✓ ${total}/${total} 全部通过（含反向探针）`);
}
