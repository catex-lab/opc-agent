/**
 * M2 replan（自定义编排 pipeline）：配置重试优先、预算优先、连败才触发。
 *
 * ## 为什么真跑 runPipeline
 *
 * `pipeline.ts` 是纯模块（不碰 DB / SSE），失败分支的判据顺序只有真跑一遍
 * 才能证明：把 canRetry 判断挪到 replan 之后，调用序列会变，但对着源码找
 * 字符串仍是绿的。这里用脚本化 runSlot 直接断言调用序列。
 *
 * ## 反向探针
 *
 * 把 `canReplan` 里的 `replanState.replans < MAX_REPLANS_PER_RUN` 去掉，
 * [5]「再失败也只 replan 一次」必须红。
 *
 * 运行：npx tsx scripts/verify-m2-pipeline-replan.ts
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  runPipeline,
  type PipelineConfig,
  type PipelineDeps,
  type PipelineSlot,
  type PipelineStage,
  type PipelineStageEvent,
} from '../server/pipeline.js';
import type { AgentTurnResult, TurnPhase } from '../server/orchestrator.js';
import { MAX_REPLANS_PER_RUN, REPLAN_FAILURE_THRESHOLD } from '../server/orchestration-replan.js';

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

type Outcome = Partial<AgentTurnResult>;
interface Call {
  memberId: string;
  agentId: string;
  phase: TurnPhase;
  stageId?: string;
  prompt: string;
}

function slot(id: string, agentId = 'alpha'): PipelineSlot {
  return { id, agentId, role: 'executor', model: '', rolePrompt: '' };
}
function stage(
  id: string,
  memberIds: string[],
  extra: Partial<PipelineStage> = {}
): PipelineStage {
  return {
    id,
    name: id,
    execution: 'sequential',
    memberIds,
    onFailTarget: '',
    maxRetries: 2,
    failurePolicy: 'manual',
    checklist: '',
    ...extra,
  };
}

function fake(opts: {
  script: Record<string, Outcome[]>;
  streak?: number;
  budget?: boolean;
}): { deps: PipelineDeps; calls: Call[]; notes: string[]; events: PipelineStageEvent[] } {
  const calls: Call[] = [];
  const notes: string[] = [];
  const events: PipelineStageEvent[] = [];
  const seen = new Map<string, number>();
  const deps: PipelineDeps = {
    runSlot: async (s, prompt, phase, _round, stageId) => {
      const nth = (seen.get(s.id) ?? 0) + 1;
      seen.set(s.id, nth);
      calls.push({ memberId: s.id, agentId: s.agentId, phase, stageId, prompt });
      const list = opts.script[s.id] ?? [{ status: 'ok' as const, text: 'ok' }];
      return { text: '', status: 'ok' as const, ...(list[nth - 1] ?? list[list.length - 1]) };
    },
    note: text => notes.push(text),
    onStage: ev => events.push(ev),
    displayName: id => id.toUpperCase(),
    isUsable: () => true,
    signal: new AbortController().signal,
    failureStreak: () => opts.streak ?? 0,
    isBudgetExceeded: () => opts.budget === true,
  };
  return { deps, calls, notes, events };
}

const fail = (error = 'boom'): Outcome => ({ status: 'error', text: '', error });
const pass = (text = 'ok'): Outcome => ({ status: 'ok', text });
const seq = (calls: Call[]) => calls.map(c => `${c.phase}:${c.memberId}`);

// ═══════════════ [1] 阈值与预算优先级 ═══════════════
group('1. 连败达阈值才 replan，预算优先');
{
  const cfg: PipelineConfig = {
    members: [slot('s1')],
    stages: [stage('t1', ['s1'])],
  };
  const f = fake({ script: { s1: [fail('e1'), pass('REVISED PLAN: 换个做法'), pass('done')] }, streak: 2 });
  const r = await runPipeline(cfg, '做登录页', f.deps);
  eq(seq(f.calls), ['stage:s1', 'replan:s1', 'stage:s1'], '连败 2 次 → 插一棒 replan 后当前阶段就地重试');
  ok(f.calls[1].prompt.includes('e1'), 'replan prompt 带真实失败原因');
  ok(f.calls[2].prompt.includes('REVISED PLAN'), '方案作为纠偏上下文注入当前阶段');
  ok(f.notes.some(n => /自动重规划/.test(n)), '群里说明发生了重规划');
  eq(r.status, 'completed', '重试通过 → 整轮 completed');
  eq(f.calls[1].stageId, 't1', 'replan 带阶段归因（台账能记到哪一阶段）');
}

{
  const cfg: PipelineConfig = { members: [slot('s1')], stages: [stage('t1', ['s1'])] };
  const f = fake({ script: { s1: [fail()] }, streak: 1 });
  const r = await runPipeline(cfg, 'x', f.deps);
  eq(seq(f.calls), ['stage:s1'], '连败 1 次不 replan');
  eq(r.status, 'paused', 'manual 策略停在原地');
}

{
  const cfg: PipelineConfig = { members: [slot('s1')], stages: [stage('t1', ['s1'], { failurePolicy: 'off' })] };
  const f = fake({ script: { s1: [fail()] }, streak: 2 });
  const r = await runPipeline(cfg, 'x', f.deps);
  ok(!f.calls.some(c => c.phase === 'replan'), 'failurePolicy=off 不判定失败，也不 replan');
  eq(r.status, 'completed', 'off 策略按原语义继续（ignored）');
}

{
  const cfg: PipelineConfig = { members: [slot('s1')], stages: [stage('t1', ['s1'])] };
  const f = fake({ script: { s1: [fail()] }, streak: 2, budget: true });
  const r = await runPipeline(cfg, 'x', f.deps);
  ok(!f.calls.some(c => c.phase === 'replan'), '预算已触顶时不 replan（不能靠它续命）');
  eq(r.status, 'paused', '预算判据不改写阶段结局，仍由失败策略决定');
}

{
  const cfg: PipelineConfig = { members: [slot('s1')], stages: [stage('t1', ['s1'])] };
  const f = fake({ script: { s1: [{ status: 'error', error: 'budget', budgetExceeded: true }] }, streak: 2 });
  const r = await runPipeline(cfg, 'x', f.deps);
  ok(!f.calls.some(c => c.phase === 'replan'), '成员回报预算触顶时直接收口，不进 replan');
  eq(r.status, 'failed', '预算触顶按既有语义 failed');
  ok(f.notes.some(n => /预算已用尽/.test(n)), '说明是预算停的');
}

// ═══════════════ [2] 配置重试优先 ═══════════════
group('2. onFailTarget 显式重试先于 replan');
{
  const cfg: PipelineConfig = {
    members: [slot('s1'), slot('s2', 'beta')],
    stages: [
      stage('t1', ['s1']),
      stage('t2', ['s2'], { failurePolicy: 'auto', onFailTarget: 't1', maxRetries: 1 }),
    ],
  };
  const f = fake({
    // auto 策略靠「结论：FAIL」判定，执行 status 必须是 ok
    script: { s1: [pass('结论：PASS'), pass('结论：PASS')], s2: [{ status: 'ok', text: '结论：FAIL' }, pass('结论：PASS')] },
    streak: 2,
  });
  const r = await runPipeline(cfg, 'x', f.deps);
  eq(seq(f.calls), ['stage:s1', 'stage:s2', 'stage:s1', 'stage:s2'], '先按 onFailTarget 退回重试，不插 replan');
  ok(!f.calls.some(c => c.phase === 'replan'), '配置路径能修好时不触发 replan');
  eq(r.status, 'completed', '退回重试成功后整轮完成');
}

// ═══════════════ [3] replan 自身失败与上限 ═══════════════
group('3. replan 失败不无限重试');
{
  const cfg: PipelineConfig = { members: [slot('s1')], stages: [stage('t1', ['s1'])] };
  const f = fake({ script: { s1: [fail('e1'), fail('plan failed')] }, streak: 2 });
  const r = await runPipeline(cfg, 'x', f.deps);
  eq(f.calls.filter(c => c.phase === 'replan').length, 1, 'replan 自己失败也只试一次');
  eq(seq(f.calls), ['stage:s1', 'replan:s1'], '不把空方案注入下一轮');
  eq(r.status, 'failed', '如实 failed');
  ok(f.notes.some(n => /重规划没有产出/.test(n)), '解释为什么停');
}

{
  const cfg: PipelineConfig = { members: [slot('s1')], stages: [stage('t1', ['s1'])] };
  const f = fake({ script: { s1: [fail('e1'), pass('REVISED'), fail('e2')] }, streak: 2 });
  const r = await runPipeline(cfg, 'x', f.deps);
  eq(f.calls.filter(c => c.phase === 'replan').length, 1, `同一阶段只因 replan 就地重试一次`);
  eq(seq(f.calls), ['stage:s1', 'replan:s1', 'stage:s1'], '第二次失败就停，不再触发');
  eq(r.status, 'paused', '停回 manual 语义');
}

{
  // 跨阶段也受总配额约束：t1 用掉唯一一次 replan 后，t2 失败只能停
  const cfg: PipelineConfig = {
    members: [slot('s1'), slot('s2', 'beta')],
    stages: [stage('t1', ['s1']), stage('t2', ['s2'])],
  };
  const f = fake({
    script: {
      s1: [fail('e1'), pass('REVISED'), pass('t1 done')],
      s2: [fail('e2'), pass('REVISED-2'), pass('t2 done')],
    },
    streak: 2,
  });
  const r = await runPipeline(cfg, 'x', f.deps);
  eq(f.calls.filter(c => c.phase === 'replan').length, 1, `一轮最多 ${MAX_REPLANS_PER_RUN} 次 replan（跨阶段同样受配额）`);
  eq(seq(f.calls), ['stage:s1', 'replan:s1', 'stage:s1', 'stage:s2'], '第二个阶段失败后直接停，不 replan');
  eq(r.status, 'paused', '配额耗尽后按 manual 语义停');
}

// ═══════════════ [4] 接线 ═══════════════
group('4. 与 legacy relay / 路由的接线');
{
  eq(REPLAN_FAILURE_THRESHOLD, 2, '与 relay 共用同一阈值');
  const src = read('server/pipeline.ts');
  ok(/from '\.\/orchestration-replan\.js'/.test(src), 'pipeline 复用 replan 纯模块，不写第二套判据');
  ok(/if \(canReplan\)/.test(src), '有独立 replan 分支');
  ok(/stage\.failurePolicy !== 'off'/.test(src), 'off 策略不触发');
  ok(/deps\.isBudgetExceeded\?\.\(\) !== true/.test(src), '预算判据在 replan 之前');
  ok(/stage\.failurePolicy === 'auto' &&/.test(src), 'canRetry（配置退回）仍在 replan 之前');
  ok(/replanPrompt\(\{/.test(src), '方案 prompt 带真实失败原因');

  const chat = fs.readdirSync('server/routes/chat')
    .map(f => read('server/routes/chat/' + f)).concat(read('server/routes/chat.ts')).join('\n');
  ok(/failureStreak: \(\) => db\.consecutiveFailedLedgerRuns\(session\.id\)/.test(chat), 'pipeline deps 接入台账连败');
  ok(/isBudgetExceeded: \(\) => turn\.isBudgetExceeded\(\)/.test(chat), 'pipeline deps 接入预算状态');
}

console.log(`\n${'='.repeat(60)}`);
if (failures.length) {
  console.log(`✗ ${failures.length}/${total} 条失败：`);
  for (const f of failures) console.log(`  · ${f}`);
  process.exitCode = 1;
} else {
  console.log(`✓ ${total}/${total} 全部通过`);
}
