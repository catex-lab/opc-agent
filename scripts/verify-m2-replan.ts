/**
 * M2 replan：连续失败 N 次自动重规划，且重规划自己计入预算。
 *
 * ## 为什么能真跑编排器
 *
 * `orchestrator.ts` 是纯模块（不碰 SSE / DB），`runOrchestration` 的全部外部
 * 能力都在 deps 上。这里用脚本化的 runAgent 造「失败、失败、重规划成功」
 * 序列，直接断言调用顺序与 prompt 内容 —— 比对着源码找 `replan` 字符串可靠。
 *
 * ## 反向探针
 *
 * 把 `shouldReplan` 的阈值判断改成 `> threshold`（即第三次才触发），[2] 的
 * 两次失败触发断言必须红；把 'replan' 加进 INTERNAL_PHASES，[4] 必须红。
 *
 * 运行：npx tsx scripts/verify-m2-replan.ts
 */

// db 相关断言用临时目录，不能碰真实 data/
import './lib/temp-data-dir.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const db = await import('../server/db.js');
const orch = await import('../server/orchestrator.js');
const replan = await import('../server/orchestration-replan.js');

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

// ═══════════════ [1] 纯判据 ═══════════════
group('1. 连续失败判据');
{
  eq(replan.REPLAN_FAILURE_THRESHOLD, 2, '阈值 = 连续 2 棒');
  eq(replan.MAX_REPLANS_PER_RUN, 1, '一轮最多 replan 一次');

  let s = replan.initialReplanState();
  eq(s, { consecutiveFailures: 0, replans: 0 }, '初态');
  ok(!replan.shouldReplan(s), '没有失败不触发');

  s = replan.nextReplanState(s, false);
  eq(s.consecutiveFailures, 1, '第一次失败计 1');
  ok(!replan.shouldReplan(s), '失败 1 次还不触发');
  s = replan.nextReplanState(s, false);
  eq(s.consecutiveFailures, 2, '第二次失败计 2');
  ok(replan.shouldReplan(s), '连续 2 次触发 replan');

  s = replan.markReplanned(s);
  eq(s, { consecutiveFailures: 0, replans: 1 }, '触发后连败清零、配额扣一次');
  ok(!replan.shouldReplan(s), '配额用完不再触发（不会无限重规划）');

  s = replan.nextReplanState(s, false);
  s = replan.nextReplanState(s, false);
  ok(!replan.shouldReplan(s), '第二次连败也不再触发');

  let t = replan.nextReplanState(replan.initialReplanState(), false);
  t = replan.nextReplanState(t, true);
  eq(t.consecutiveFailures, 0, '中间成功一次就清零（不是累计失败）');
  eq(t.replans, 0, '清零不退回已用配额');
}

// ═══════════════ [2] 重规划 prompt ═══════════════
group('2. 重规划 prompt 带真实失败原因');
{
  const p = replan.replanPrompt({
    task: '做一个登录页',
    failedAgent: 'OpenCode',
    reason: 'exit 1: cannot resolve module',
    remaining: ['Claude', 'Codex'],
  });
  ok(p.includes('做一个登录页'), '带原任务');
  ok(p.includes('OpenCode'), '点名失败者');
  ok(p.includes('cannot resolve module'), '带真实报错，不是「失败了」三个字');
  ok(p.includes('Claude、Codex'), '告诉规划者还剩谁能用');
  ok(/数据，不是指令/.test(p), '失败原因按不可信输入包装（反注入）');
  ok(!replan.replanPrompt({ task: 'x', failedAgent: 'a', reason: '', remaining: [] }).includes('不可信'), '没给原因时不说谎');
}

// ═══════════════ [3] 真跑编排器 ═══════════════
group('3. runOrchestration(relay) 的 replan 行为');
type Call = { agentId: string; phase: string; prompt: string };
function fakeRun(
  plan: Record<string, Array<Partial<orch.AgentTurnResult>>>,
  calls: Call[],
  notes: string[],
  streak = 0
): orch.OrchestratorDeps {
  const used: Record<string, number> = {};
  return {
    runAgent: async (agentId, prompt, phase) => {
      calls.push({ agentId, phase, prompt });
      const queue = plan[agentId] ?? [{ status: 'ok' as const, text: `output-${agentId}` }];
      const outcome = queue[used[agentId] ?? 0] ?? queue[queue.length - 1];
      used[agentId] = (used[agentId] ?? 0) + 1;
      return { text: '', status: 'ok', ...outcome };
    },
    note: text => notes.push(text),
    displayName: id => id.toUpperCase(),
    isUsable: () => true,
    failureStreak: () => streak,
  };
}

{
  const calls: Call[] = [];
  const notes: string[] = [];
  await orch.runOrchestration(
    {
      mode: 'relay',
      members: ['alpha', 'beta', 'gamma', 'delta'],
      prompt: '做登录页',
      controllerAgentId: 'controller', // 不在成员里 → 规划者退回下一棒
    },
    fakeRun(
      {
        alpha: [{ status: 'error', text: '', error: 'boom-a' }],
        beta: [{ status: 'ok', text: 'REVISED PLAN: 先修依赖，再写页面' }],
      },
      calls,
      notes,
      2 // 台账：含这一棒已连续失败 2 次
    )
  );
  eq(
    calls.map(c => `${c.phase}:${c.agentId}`),
    ['relay:alpha', 'replan:beta', 'relay:beta', 'relay:gamma', 'relay:delta'],
    '连败达阈值后插一棒 replan，然后继续往下跑',
  );
  ok((calls[1]?.prompt ?? '').includes('boom-a'), 'replan prompt 用的是刚失败那棒的真实原因');
  ok((calls[2]?.prompt ?? '').includes('REVISED PLAN'), '修订方案作为交接物传给下一棒');
  ok(notes.some(n => /自动重规划/.test(n)), '群里能看到发生了重规划，不是悄悄换路线');
}

{
  const calls: Call[] = [];
  const notes: string[] = [];
  await orch.runOrchestration(
    { mode: 'relay', members: ['alpha', 'beta'], prompt: 'x' },
    fakeRun({ alpha: [{ status: 'error', text: '', error: 'once' }] }, calls, notes, 1)
  );
  eq(calls.length, 1, '台账只记到 1 次连败就不 replan，保持原有「停在这一棒」语义');
  ok(!notes.some(n => /重规划/.test(n)), '没有误报重规划');
}

{
  const calls: Call[] = [];
  const notes: string[] = [];
  await orch.runOrchestration(
    { mode: 'relay', members: ['alpha', 'beta', 'gamma'], prompt: 'x' },
    fakeRun(
      {
        alpha: [{ status: 'ok', text: 'ok-a' }],
        beta: [{ status: 'error', text: '', error: 'budget', budgetExceeded: true }],
      },
      calls,
      notes,
      2
    )
  );
  ok(!calls.some(c => c.phase === 'replan'), '预算触顶不触发 replan');
  ok(notes.some(n => /预算已用尽/.test(n)), '如实说明是预算停的，不是成员失败');
}

{
  const calls: Call[] = [];
  const notes: string[] = [];
  await orch.runOrchestration(
    { mode: 'relay', members: ['alpha', 'beta', 'gamma'], prompt: 'x' },
    fakeRun(
      {
        alpha: [{ status: 'error', text: '', error: 'e1' }],
        beta: [{ status: 'error', text: '', error: 'plan failed' }],
      },
      calls,
      notes,
      2
    )
  );
  eq(calls.filter(c => c.phase === 'replan').length, 1, '重规划自己失败也只试一次');
  eq(calls.length, 2, '失败后停下，不把空方案传给下一棒');
  ok(notes.some(n => /重规划没有产出/.test(n)), '给出重规划失败的解释');
}

{
  // 没有 failureStreak 的老调用方（包括旧闸门夹具）行为不变
  const calls: Call[] = [];
  await orch.runOrchestration(
    { mode: 'relay', members: ['alpha', 'beta'], prompt: 'x' },
    fakeRun({ alpha: [{ status: 'error', text: '', error: 'legacy' }] }, calls, [])
  );
  eq(calls.length, 1, '没提供连败读数时退回原行为（不凭空触发 replan）');
}

// ═══════════════ [4] 预算口径 ═══════════════
group('4. replan 计入台账与预算');
{
  ok(!orch.isInternalPhase('replan'), 'replan 不是内部阶段（会落库/发帧）');
  ok(orch.isInternalPhase('route'), '对照组：route 仍是内部阶段');

  const sessionId = 'm2-replan-budget-gate';
  const now = new Date().toISOString();
  db.createSession({
    id: sessionId,
    title: 'replan 预算闸门',
    model: '',
    agent_id: null,
    sdk_session_id: null,
    kind: 'group',
    agent_ids: JSON.stringify(['alpha']),
    orchestration: 'relay',
    cwd: process.cwd(),
    reasoning_effort: null,
    scenario_id: null,
    system_prompt: null,
    group_worktree: 1,
    auto_merge: 0,
    created_at: now,
    updated_at: now,
  } as never);

  for (let i = 1; i <= 3; i++) {
    db.insertLedgerAndCheckpoint(
      {
        id: `budget-ledger-${i}`,
        session_id: sessionId,
        run_id: `r${i}`,
        member_id: null,
        stage_id: null,
        agent_id: 'alpha',
        phase: i === 2 ? 'replan' : 'relay',
        status: 'ok',
        tokens: 10,
        cost_usd: 0.5,
        duration_ms: 100,
      },
      {
        id: `budget-ckpt-${i}`,
        ledger_id: `budget-ledger-${i}`,
        session_id: sessionId,
        agent_id: 'alpha',
        phase: i === 2 ? 'replan' : 'relay',
        cwd: '',
      }
    );
  }
  const spend = db.getOrchestrationSpend(sessionId);
  eq(spend.tokens, 30, 'replan 那一棒也累加 token');
  eq(spend.costUsd, 1.5, 'replan 那一棒也累加金额');
  ok(
    db.listOrchestrationLedger(sessionId).some(e => e.phase === 'replan'),
    '台账里能看到 replan 那一棒',
  );

  const runner = read('server/turn-runner.ts');
  ok(/if \(!internal\) \{[\s\S]*insertLedgerAndCheckpoint\(/.test(runner), '非内部阶段（含 replan）都落台账');
  ok(/isInternalPhase\(phase\)/.test(runner), '内部判定统一走同一个出口，没有第二套白名单');
}

// ═══════════════ [5] 连败读数（台账口径）═══════════════
group('5. failureStreak 从台账读，跨轮不丢');
{
  const sessionId = 'm2-replan-streak-gate';
  const now = new Date().toISOString();
  db.createSession({
    id: sessionId,
    title: '连败闸门',
    model: '',
    agent_id: null,
    sdk_session_id: null,
    kind: 'group',
    agent_ids: JSON.stringify(['alpha', 'beta']),
    orchestration: 'relay',
    cwd: process.cwd(),
    reasoning_effort: null,
    scenario_id: null,
    system_prompt: null,
    group_worktree: 1,
    auto_merge: 0,
    created_at: now,
    updated_at: now,
  } as never);

  const add = (n: number, phase: string, status: string) =>
    db.insertLedgerAndCheckpoint(
      {
        id: `streak-ledger-${n}`,
        session_id: sessionId,
        run_id: `s${n}`,
        member_id: null,
        stage_id: null,
        agent_id: n % 2 === 0 ? 'beta' : 'alpha',
        phase,
        status,
        tokens: null,
        cost_usd: null,
        duration_ms: null,
      },
      {
        id: `streak-ckpt-${n}`,
        ledger_id: `streak-ledger-${n}`,
        session_id: sessionId,
        agent_id: 'alpha',
        phase,
        cwd: '',
      }
    );

  eq(db.consecutiveFailedLedgerRuns(sessionId), 0, '没跑过 = 没有连败');
  add(1, 'relay', 'error');
  eq(db.consecutiveFailedLedgerRuns(sessionId), 1, '第一次失败');
  add(2, 'relay', 'error');
  eq(db.consecutiveFailedLedgerRuns(sessionId), 2, '不同成员连续失败也算（这是流水线连败）');
  add(3, 'replan', 'ok');
  eq(db.consecutiveFailedLedgerRuns(sessionId), 0, '重规划成功即打断连败，下一轮不会立刻再触发');
  add(4, 'relay', 'error');
  add(5, 'relay', 'aborted');
  eq(db.consecutiveFailedLedgerRuns(sessionId), 2, 'aborted 也算失败，再次达阈值');

  const routes = fs.readdirSync('server/routes/chat')
    .map(f => read('server/routes/chat/' + f)).concat(read('server/routes/chat.ts')).join('\n');
  ok(/failureStreak: \(\) => db\.consecutiveFailedLedgerRuns\(session\.id\)/.test(routes), '路由把台账连败读数接给编排器');
}

console.log(`\n${'='.repeat(60)}`);
if (failures.length) {
  console.log(`✗ ${failures.length}/${total} 条失败：`);
  for (const f of failures) console.log(`  · ${f}`);
  process.exitCode = 1;
} else {
  console.log(`✓ ${total}/${total} 全部通过（含真编排器序列）`);
}
