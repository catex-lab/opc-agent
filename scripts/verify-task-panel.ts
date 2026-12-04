/**
 * 群聊任务面板（C4 期三）纯函数闸门。
 *
 * 覆盖完成标准里能离线钉死的部分：
 *   1. 台账五态 → 面板五态的映射（stopped 归「受阻」而不是「已完成」）；
 *   2. 待审查变更数只数 pending_review 槽位（已合并的不再提醒）；
 *   3. 冲突/失败槽位点名到 failedAgents；
 *   4. 没有槽位的任务不假装有工作区（hasWorktree=false）。
 *
 * UI 层（tab 切换、尺寸不变、与成员栏互斥）另有 verify-task-panel-ui.mjs。
 */
import {
  taskStateOf,
  workspaceBlocked,
  buildTaskRows,
  summarizeTaskRows,
  type TaskSnapshot,
  type WorkspaceSnapshot,
} from '../src/taskPanel.js';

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

// ── [1] 状态映射 ────────────────────────────────────────────────────
{
  eq(taskStateOf('running'), 'running', '映射：running → running');
  eq(taskStateOf('pending_review'), 'review', '映射：pending_review → review');
  eq(taskStateOf('completed'), 'done', '映射：completed → done');
  eq(taskStateOf('blocked'), 'blocked', '映射：blocked → blocked');
  // 用户主动停下 ≠ 完成：归受阻，避免用户以为产出齐了
  eq(taskStateOf('stopped'), 'blocked', '映射：stopped 归受阻（不是已完成）');
}

// ── [2] 槽位受阻判定 ────────────────────────────────────────────────
{
  ok(workspaceBlocked('conflict'), '槽位：conflict 算受阻');
  ok(workspaceBlocked('failed'), '槽位：failed 算受阻');
  ok(!workspaceBlocked('pending_review'), '槽位：pending_review 不算受阻（是待审查）');
  ok(!workspaceBlocked('merged'), '槽位：merged 不算受阻');
  ok(!workspaceBlocked('abandoned'), '槽位：abandoned 不算受阻');
  ok(!workspaceBlocked('active'), '槽位：active 不算受阻');
}

// ── [3] buildTaskRows：变更数、工作区、受阻点名 ──────────────────────
{
  const tasks: TaskSnapshot[] = [
    { id: 't1', title: '改登录页', status: 'pending_review', memberIds: ['alpha', 'beta'] },
    { id: 't2', title: '写文档', status: 'completed', memberIds: ['gamma'] },
    { id: 't3', title: '重构', status: 'blocked', memberIds: ['delta'] },
    { id: 't4', title: '跑测试', status: 'stopped', memberIds: ['alpha'] },
  ];
  const workspaces: WorkspaceSnapshot[] = [
    { agentId: 'alpha', status: 'pending_review', taskId: 't1', changeCount: 3 },
    { agentId: 'beta', status: 'merged', taskId: 't1', changeCount: 2 },
    { agentId: 'gamma', status: 'merged', taskId: 't2', changeCount: 1 },
    { agentId: 'delta', status: 'conflict', taskId: 't3', changeCount: 0 },
  ];

  const rows = buildTaskRows(tasks, workspaces);
  eq(rows.length, 4, '面板行：每条任务一行');
  eq(rows.map(r => r.state), ['review', 'done', 'blocked', 'blocked'], '面板行：五态映射到行');

  // t1：只有 alpha 是 pending_review（3 处），beta 已合并（不数）
  eq(rows[0].pendingChanges, 3, '变更数：只数待审查槽位（已合并不算）');
  ok(rows[0].hasWorktree, '工作区：有槽位就算有隔离');

  // t3：delta 冲突 → 点名
  eq(rows[2].failedAgents, ['delta'], '受阻：冲突成员被点名');
  // t4：没有槽位 → 不假装有工作区
  ok(!rows[3].hasWorktree, '工作区：没有槽位的任务不假装有隔离');
  eq(rows[3].pendingChanges, 0, '变更数：没有槽位就是 0');
  eq(rows[3].state, 'blocked', '面板行：stopped 任务是受阻行');
}

// ── [4] 汇总 ────────────────────────────────────────────────────────
{
  const tasks: TaskSnapshot[] = [
    { id: 'a', title: 'A', status: 'running', memberIds: ['x'] },
    { id: 'b', title: 'B', status: 'pending_review', memberIds: ['y'] },
    { id: 'c', title: 'C', status: 'completed', memberIds: ['z'] },
    { id: 'd', title: 'D', status: 'stopped', memberIds: ['w'] },
  ];
  const workspaces: WorkspaceSnapshot[] = [
    { agentId: 'y', status: 'pending_review', taskId: 'b', changeCount: 4 },
  ];
  const s = summarizeTaskRows(buildTaskRows(tasks, workspaces));
  eq(s.total, 4, '汇总：总数');
  eq(s.running, 1, '汇总：运行中 1');
  eq(s.review, 1, '汇总：待审查 1');
  eq(s.done, 1, '汇总：已完成 1');
  eq(s.blocked, 1, '汇总：受阻 1');
  eq(s.pendingChanges, 4, '汇总：待审查变更总数');
}

// ── [5] 空输入不崩 ──────────────────────────────────────────────────
{
  eq(buildTaskRows([], []), [], '空：没有任务就是空行');
  const s = summarizeTaskRows([]);
  eq(s.total, 0, '空：汇总总数为 0');
  eq(s.pendingChanges, 0, '空：汇总变更数为 0');
}

console.log(`\n=== ${total - failures.length}/${total} 通过 ===`);
if (failures.length) {
  console.log('✗ 失败项：');
  for (const f of failures) console.log(`  · ${f}`);
  process.exit(1);
}
