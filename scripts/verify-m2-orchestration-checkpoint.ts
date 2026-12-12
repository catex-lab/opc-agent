/**
 * M2 编排检查点：每一棒一个回滚点，且回滚不删台账。
 *
 * ## 为什么用真 git + 真 SQLite
 *
 * 「写了一条点」与「按这个点能把文件变回去」之间隔着 git ref、临时 index、
 * 恢复命令三层。只数库里的行会假绿 —— 行在、ref 不存在，用户点回滚照样失败。
 * 所以这里造一个真临时仓库，跑完整的写点 → 改文件 → 回滚链路。
 *
 * ## 反向探针
 *
 * `restoreOrchestrationCheckpoint` 若跳过 `restoreFiles`，[3] 的文件内容断言
 * 必然红；把 `insertLedgerAndCheckpoint` 拆成两次无事务写入，[1] 的
 * 「ledger_id 唯一」断言必然红。
 *
 * 运行：npx tsx scripts/verify-m2-orchestration-checkpoint.ts
 */

// 必须是第一个 import：db.ts 在模块加载时开库，不能碰真实 data/
import './lib/temp-data-dir.js';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const db = await import('../server/db.js');
const ckpt = await import('../server/orchestration-checkpoints.js');

const ROOT = process.cwd();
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
const gitSync = (args: string[], cwd: string) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();

// ═══════════════ [0] 夹具 ═══════════════
group('0. 夹具：真 git 仓库 + 真会话');
const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'opc-orch-ckpt-'));
gitSync(['init', '-q'], repo);
gitSync(['config', 'user.email', 'gate@local'], repo);
gitSync(['config', 'user.name', 'gate'], repo);
const file = path.join(repo, 'a.txt');
fs.writeFileSync(file, 'v0\n');
gitSync(['add', 'a.txt'], repo);
gitSync(['commit', '-q', '-m', 'base'], repo);

const sessionId = 'm2-orch-ckpt-gate';
const now = new Date().toISOString();
db.createSession({
  id: sessionId,
  title: '编排检查点闸门',
  model: '',
  agent_id: null,
  sdk_session_id: null,
  kind: 'group',
  agent_ids: JSON.stringify(['alpha', 'beta']),
  orchestration: 'relay',
  cwd: repo,
  reasoning_effort: null,
  scenario_id: null,
  system_prompt: null,
  group_worktree: 1,
  auto_merge: 0,
  created_at: now,
  updated_at: now,
} as never);

let points: { a: string; b: string } = { a: '', b: '' };

function writePoint(suffix: string) {
  const ledgerId = `ledger-${suffix}`;
  const checkpointId = `ckpt-${suffix}`;
  db.insertLedgerAndCheckpoint(
    {
      id: ledgerId,
      session_id: sessionId,
      run_id: `run-${suffix}`,
      member_id: `slot-${suffix}`,
      stage_id: null,
      agent_id: 'alpha',
      phase: 'relay',
      status: 'ok',
      tokens: 10,
      cost_usd: 0.01,
      duration_ms: 100,
    },
    {
      id: checkpointId,
      ledger_id: ledgerId,
      session_id: sessionId,
      run_id: `run-${suffix}`,
      member_id: `slot-${suffix}`,
      agent_id: 'alpha',
      phase: 'relay',
      cwd: repo,
    }
  );
  return { ledgerId, checkpointId };
}

// ═══════════════ [1] 同事务落库 ═══════════════
group('1. 台账与检查点同事务落库');
{
  const a = writePoint('a');
  const b = writePoint('b');
  const listed = db.listOrchestrationCheckpoints(sessionId);
  eq(listed.length, 2, '两棒两个点');
  eq(listed.map(p => p.seq), [1, 2], '序号按棒递增（事务内取，并行不撞号）');
  ok(listed.every(p => p.status === 'pending'), '新建点是 pending，不假装已经拍好快照');
  eq(db.listOrchestrationLedger(sessionId).length, 2, '台账同样两行');
  ok(
    listed.every(p => p.ledger_id && db.listOrchestrationLedger(sessionId).some(l => l.id === p.ledger_id)),
    '每个点都能对回一条台账行',
  );

  // 负对照：重复 ledger_id 必须被 UNIQUE 挡住（否则一棒两点）
  const dup = db.listOrchestrationCheckpoints(sessionId).length;
  writePoint('a'); // 同一个 ledgerId
  eq(db.listOrchestrationCheckpoints(sessionId).length, dup, '重复 ledger_id 被拒，不产生第二份点');

  points = { a: a.checkpointId, b: b.checkpointId };
}

// ═══════════════ [2] 写点（真 git 快照）═══════════════
group('2. 拍快照并回填状态');
{
  const ids = points;
  fs.writeFileSync(file, 'v1\n');
  await ckpt.captureOrchestrationCheckpoint({
    checkpointId: ids.a,
    sessionId,
    cwd: repo,
    label: 'relay:alpha:slot-a',
  });
  const a = db.getOrchestrationCheckpoint(sessionId, ids.a)!;
  eq(a.status, 'ok', '第一棒快照成功');
  ok(!!a.ref && !!a.commit_sha, 'ref / commit 都回填');

  fs.writeFileSync(file, 'v2\n');
  await ckpt.captureOrchestrationCheckpoint({
    checkpointId: ids.b,
    sessionId,
    cwd: repo,
    label: 'relay:alpha:slot-b',
  });
  const b = db.getOrchestrationCheckpoint(sessionId, ids.b)!;
  eq(b.status, 'ok', '第二棒快照成功');
  ok(a.ref !== b.ref, '两棒是两个不同的 ref（不是同一张快照挂两次）');
}

// ═══════════════ [3] 回滚 ═══════════════
group('3. 按点回滚：文件回到那棒，台账不被删');
{
  const ids = points;
  eq(fs.readFileSync(file, 'utf8'), 'v2\n', '夹具：当前是 v2');
  const r = await ckpt.restoreOrchestrationCheckpoint(sessionId, ids.a);
  ok(r.ok, '回滚成功', r.reason);
  eq(fs.readFileSync(file, 'utf8'), 'v1\n', '文件内容回到第一棒快照态');
  eq(r.conversationRewound, false, '如实声明没有回滚对话（SDK 没有这个原语）');
  eq(db.listOrchestrationLedger(sessionId).length, 2, '回滚不删台账');
  eq(db.listOrchestrationCheckpoints(sessionId).length, 2, '回滚不删回滚点');

  const bad = await ckpt.restoreOrchestrationCheckpoint(sessionId, 'not-exist');
  ok(!bad.ok && /不存在/.test(bad.reason ?? ''), '不存在的点明确拒绝，不静默成功');
}

// ═══════════════ [4] 非 git 目录 ═══════════════
group('4. 不支持的目录：留痕不删行');
{
  const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'opc-ckpt-plain-'));
  const ledgerId = 'ledger-plain';
  const checkpointId = 'ckpt-plain';
  db.insertLedgerAndCheckpoint(
    {
      id: ledgerId,
      session_id: sessionId,
      run_id: null,
      member_id: null,
      stage_id: null,
      agent_id: 'beta',
      phase: 'relay',
      status: 'ok',
      tokens: null,
      cost_usd: null,
      duration_ms: null,
    },
    {
      id: checkpointId,
      ledger_id: ledgerId,
      session_id: sessionId,
      agent_id: 'beta',
      phase: 'relay',
      cwd: plain,
    }
  );
  await ckpt.captureOrchestrationCheckpoint({
    checkpointId,
    sessionId,
    cwd: plain,
    label: 'relay:beta',
  });
  const row = db.getOrchestrationCheckpoint(sessionId, checkpointId)!;
  eq(row.status, 'unsupported', '非 git 目录标 unsupported');
  ok(!!row.reason, '原因落库，用户看得到为什么没有回滚点');
  ok(db.listOrchestrationCheckpoints(sessionId).some(p => p.id === checkpointId), '不支持的点也留行，不是删掉');
  const r = await ckpt.restoreOrchestrationCheckpoint(sessionId, checkpointId);
  ok(!r.ok, '不支持的点拒绝回滚，不假装成功');
}

// ═══════════════ [5] 接线 ═══════════════
group('5. 落库 / 执行链路 / 路由接线');
{
  const dbSrc = read('server/db.ts');
  ok(/CREATE TABLE IF NOT EXISTS group_orchestration_checkpoints/.test(dbSrc), '建表存在');
  ok(/ledger_id TEXT NOT NULL UNIQUE/.test(dbSrc), 'ledger_id 唯一约束');
  ok(/INSERT INTO group_orchestration_checkpoints[\s\S]*INSERT INTO group_orchestration_ledger/.test(dbSrc), '同事务内先点后账');
  ok(/WHERE id = \? AND status = 'pending'/.test(dbSrc), '回填只允许 pending → 终态');

  const runner = read('server/turn-runner.ts');
  ok(/db\.insertLedgerAndCheckpoint\(/.test(runner), '每棒走新的同事务落库');
  ok(/await captureOrchestrationCheckpoint\(/.test(runner), '等快照落定才返回这一棒');
  ok(/workspace\?\.dir \|\| session\.cwd/.test(runner), '拍的是槽位 worktree，不是会话 cwd');
  ok(!/db\.insertOrchestrationLedger\(\{/.test(runner), '旧的单表写入已移除（否则一棒会记两次）');

  const routes = read('server/routes/sessions.ts');
  ok(/app\.get\("\/api\/sessions\/:sessionId\/orchestration-checkpoints"/.test(routes), '列表路由存在');
  ok(/app\.post\("\/api\/sessions\/:sessionId\/orchestration-checkpoints\/:checkpointId\/rollback"/.test(routes), '回滚路由存在');
  ok(/\(req\.body \?\? \{\}\)\.confirm !== true/.test(routes), '回滚必须二次确认');

  const mod = read('server/orchestration-checkpoints.ts');
  ok(/restoreFiles\(sessionId, cwd, cp\.ref\)/.test(mod), '回滚复用 checkpoints.ts 的 git 原语');
  ok(/conversationRewound: false/.test(mod), '不谎称对话也回滚了');
}

console.log(`\n${'='.repeat(60)}`);
if (failures.length) {
  console.log(`✗ ${failures.length}/${total} 条失败：`);
  for (const f of failures) console.log(`  · ${f}`);
  process.exitCode = 1;
} else {
  console.log(`✓ ${total}/${total} 全部通过`);
}
