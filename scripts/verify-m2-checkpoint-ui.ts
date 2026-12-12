/**
 * M2 ⑦b：编排回滚点界面。
 *
 * 守三件事：
 *  1. 前端形状归一不会让坏响应把整页打挂（真喂脏数据，不读源码）；
 *  2. 「只有可回滚的点才有按钮」与二次确认真的接上（锚点 + 代码契约）；
 *  3. 文案中英双份、样式走令牌（不新增写死色值）。
 *
 * 反向探针：把 `canRollback` 改成恒 true，[3] 的「不可用点禁用」断言必须红。
 *
 * 运行：npx tsx scripts/verify-m2-checkpoint-ui.ts
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { __normalizeCheckpointsForTest as normalize } from '../src/hooks/useOrchestrationCheckpoints.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const failures: string[] = [];
let total = 0;

function ok(cond: unknown, label: string, detail?: string) {
  total++;
  if (!cond) failures.push(detail ? `${label} —— ${detail}` : label);
}
function eq(actual: unknown, expected: unknown, label: string) {
  total++;
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) failures.push(`${label}\n      实际: ${a}\n      期望: ${e}`);
}
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const group = (title: string) => console.log(`\n── ${title} ──`);

// ═══════════════ [1] 形状归一（真跑） ═══════════════
group('1. 脏响应不能打挂面板');
{
  eq(normalize(null), [], 'null → 空列表');
  eq(normalize({}), [], '{} → 空列表');
  eq(normalize({ entries: 'nope' }), [], 'entries 非数组 → 空列表');
  ok(
    normalize({ entries: [null, 1, 'x', { id: 'good' }] }).length === 1,
    '非对象/无 id 的条目被过滤',
  );
  const list = normalize({
    entries: [
      {
        id: 'c1', session_id: 's', ledger_id: 'l', agent_id: 'alpha', phase: 'stage',
        seq: 3, status: 'ok', ref: 'refs/opc/checkpoints/s/1',
        created_at: 't1', updated_at: 't2',
      },
      {
        id: 'c2', agent_id: 'beta', seq: 'x', status: 'weird',
        reason: '该目录不是 git 工作树',
      },
    ],
  });
  eq(list.length, 2, '两条都保留（不支持的点也要看得见原因）');
  eq(list[0].status, 'ok', '合法状态原样保留');
  eq(list[0].ref, 'refs/opc/checkpoints/s/1', 'ref 原样保留（回滚要用）');
  eq(list[1].status, 'pending', '未知状态退化成 pending，不猜成 ok');
  eq(list[1].seq, 0, '脏序号用 0 哨兵，不冒充第一棒');
  eq(list[1].reason, '该目录不是 git 工作树', '原因保留');
  eq(list[1].ref, null, '没有 ref 就是 null');
}

// ═══════════════ [2] 交互契约 ═══════════════
group('2. 锚点与「能不能点」');
const panel = read('src/components/OrchestrationCheckpointPanel.tsx');
ok(/data-panel-checkpoints/.test(panel), '[1] 面板锚点');
ok(/data-ckpt-row=\{cp\.id\}/.test(panel), '[2] 每行稳定锚点');
ok(/data-ckpt-status=\{cp\.status\}/.test(panel), '[3] 状态锚点');
ok(/data-ckpt-empty/.test(panel), '[4] 空态锚点');
ok(/data-ckpt-rollback=\{cp\.id\}/.test(panel), '[5] 回滚按钮锚点');
ok(/data-ckpt-confirm/.test(panel) && /data-ckpt-cancel/.test(panel), '[6] 二次确认两个出口');
ok(/data-ckpt-refresh/.test(panel), '[7] 手动刷新锚点');
ok(
  /const canRollback = \(cp: OrchestrationCheckpoint\) => cp\.status === 'ok' && !!cp\.ref/.test(panel),
  '[8] 只有 ok 且 ref 存在的点才能回滚',
);
ok(/disabled=\{!canRollback\(cp\)\}/.test(panel), '[9] 不可用点按钮真的 disabled');
ok(/data-ckpt-reason=\{cp\.id\}/.test(panel), '[10] 没有回滚点时显示原因');
ok(/<Dialog/.test(panel) && /confirm: true/.test(read('src/hooks/useOrchestrationCheckpoints.ts')), '[11] 回滚必须二次确认且请求带 confirm');

// ═══════════════ [3] 接线 ═══════════════
group('3. 页面 / 路由接线');
const taskPanel = read('src/components/GroupTaskPanel.tsx');
ok(/checkpointPanel\?: ReactNode/.test(taskPanel), '[1] 任务面板接受回滚点槽位');
ok(/data-panel-checkpoint-slot/.test(taskPanel), '[2] 槽位有稳定锚点');
const chat = read('src/pages/ChatPage.tsx');
ok(/useOrchestrationCheckpoints\(/.test(chat), '[3] 页面拉回滚点');
ok(/onRollback=\{groupCheckpoints\.rollback\}/.test(chat), '[4] 页面把回滚回调接上');
ok(/checkpointPanel: isGroup \?/.test(chat), '[5] 只对群会话渲染');
const routes = read('server/routes/sessions.ts');
ok(/app\.get\("\/api\/sessions\/:sessionId\/orchestration-checkpoints"/.test(routes), '[6] 列表端点存在');
ok(/\(req\.body \?\? \{\}\)\.confirm !== true/.test(routes), '[7] 服务端强制 confirm');

// ═══════════════ [4] 文案 / 令牌 ═══════════════
group('4. 文案双份与样式令牌');
for (const [lang, file] of [
  ['zh', 'src/i18n/zh.ts'],
  ['en', 'src/i18n/en.ts'],
] as const) {
  const dict = read(file);
  for (const key of [
    'title', 'empty', 'rollback', 'unavailable', 'confirmTitle', 'confirmBody',
    'confirm', 'done', 'failed', 'status.pending', 'status.ok',
    'status.unsupported', 'status.failed',
  ]) {
    ok(dict.includes(`'chat.ckpt.${key}':`), `[${lang}] ${key} 有文案`);
  }
}
const css = read('src/trace/orchestrationCheckpointPanel.css');
ok(!/#[0-9a-fA-F]{3,8}\b/.test(css), '[1] 没有写死 hex 色值');
ok(!/\brgba?\(/.test(css), '[2] 没有写死 rgba（透明走 color-mix）');
ok(/color-mix\(in srgb, var\(--td-/.test(css), '[3] 状态底色走令牌');
ok(!/font-size: (?!11px|12px)\d+px/.test(css), '[4] 字号只在已用档位');

// ═══════════════ [5] 反向探针 ═══════════════
group('5. 反向探针（源码变异必须让断言红）');
{
  const mutated = panel.replace(
    "cp.status === 'ok' && !!cp.ref",
    'true'
  );
  ok(mutated !== panel, '[1] 探针确实改到了 canRollback', '锚点没命中，探针无效');
  ok(!/cp\.status === 'ok' && !!cp\.ref/.test(mutated), '[2] 变异后 [2-8] 那条断言会红（证明它有区分力）');
}

console.log(`\n${'='.repeat(60)}`);
if (failures.length) {
  console.log(`✗ ${failures.length}/${total} 条失败：`);
  for (const f of failures) console.log(`  · ${f}`);
  process.exitCode = 1;
} else {
  console.log(`✓ ${total}/${total} 全部通过`);
}
