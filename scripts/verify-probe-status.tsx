/**
 * 探测状态闸门（体验治理 P1，2026-12-20）。
 *
 * 守什么（对应 AUDIT-ARCH-EXPERIENCE-20261219 §五「探测状态、取消与重试」）：
 *   [1] `shared/probe-status` 契约纯函数：空快照不编时间戳、退避表边界、
 *       可自动重试状态判定、终态判定、轮次计数派生。
 *   [2] registry 轮次状态机：queued → running → done / failed / cancelled；
 *       后台轮次对 timeout / probe-failed 退避自动重试到 maxAttempts；
 *       重试用尽落 failed（retryable=true）；force 轮次只跑一次（保 A177 语义）；
 *       TTL 命中也是明确终态。
 *   [3] 取消：单项 / 整轮 / 排队项 / 启动延迟期间 / 单探测取消即时返回；
 *       取消后迟到回包不落库（代次失效）、状态保持已取消；取消后可手动重试；
 *       inflight 按 Promise 身份清理（旧任务收尾不误删新一代）。
 *   [4] 前端状态词：cancelled 独立成词「已取消」，且 probe 派生的 diagnostic
 *       不再盖掉 probeState（真实名册上超时 / 取消能正确显示）；运行期诊断仍优先。
 *   [5] 文案与 SSR：describeProbeFeedback / describeProbeRoundItem /
 *       formatProbeRoundProgress；资料页取消按钮、轮次条目行、cancelled 反馈。
 *   [6] 源码契约（剥注释 + 锚行首）：路由下发 probeRound + 两条取消端点、
 *       前端接线、i18n、ChatHeader 状态词映射、路由注册顺序。
 *
 * 反向探针（必须让闸门变红）：
 *   --probe=no-retry         关闭自动重试（退避表置空 → maxAttempts=1）→ [2] 重试用例变红
 *   --probe=no-cancel        取消入口失效（cancelProbe/cancelAllProbes 空实现）→ [3] 变红
 *   --probe=old-diag-order   probe 派生 diagnostic 仍优先于 probeState（旧顺序）→ [4] 变红
 *
 * 运行：
 *   npx tsx scripts/verify-probe-status.tsx
 *   npx tsx scripts/verify-probe-status.tsx --probe=no-retry
 *   npx tsx scripts/verify-probe-status.tsx --probe=no-cancel
 *   npx tsx scripts/verify-probe-status.tsx --probe=old-diag-order
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AgentProvider, AgentStatus } from '../server/agents/types.js';
import {
  PROBE_MAX_ATTEMPTS,
  PROBE_RETRY_BACKOFF_MS,
  emptyProbeRound,
  isAutoRetryableProbeState,
  isTerminalProbePhase,
  probeRetryDelayMs,
  summarizeProbeRound,
  type ProbeItemSnapshot,
} from '../shared/probe-status';
import {
  PROBE_REASON_LABEL,
  createProbeCanceller,
  describeProbeFeedback,
  describeProbeRoundItem,
  formatProbeRoundProgress,
  probeRoundItemOf,
  type ProbeRoundSnapshot,
  type SingleProbeResponse,
} from '../src/agentProbe';
import { agentStatusViewOf, type RegisteredAgent } from '../src/types';
import { AgentDetailSections } from '../src/components/AgentDetailSections';

// 隔离副作用：registry 的适配器链路会 import db.ts，绝不能碰真实用户库
process.env.OPC_DATA_DIR = path.join(os.tmpdir(), 'opc-probe-status-gate');

const { registry } = await import('../server/agents/registry.js');

const R = registry as any;
const ROOT = process.cwd();
const PROBE =
  (process.argv.find(a => a.startsWith('--probe=')) || '').slice('--probe='.length) || null;

let pass = 0;
const fails: string[] = [];
function ok(cond: boolean, label: string, detail?: string) {
  if (cond) {
    pass++;
    console.log(`  ✓ ${label}${detail ? ` — ${detail}` : ''}`);
  } else {
    console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`);
    fails.push(label);
  }
}
function eq(actual: unknown, expected: unknown, label: string) {
  ok(
    Object.is(actual, expected),
    label,
    `实际=${JSON.stringify(actual)} 期望=${JSON.stringify(expected)}`
  );
}
function group(title: string) {
  console.log(`\n${title}`);
}

/** 剥注释 + 锚行首（防注释里提到函数名造成假绿） */
function code(rel: string): string {
  const raw = fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');
  const out: string[] = [];
  let inBlock = false;
  for (const line of raw.split('\n')) {
    const t = line.trim();
    if (inBlock) {
      if (t.includes('*/')) inBlock = false;
      out.push('');
      continue;
    }
    if (t.startsWith('/*')) {
      if (!t.includes('*/')) inBlock = true;
      out.push('');
      continue;
    }
    if (t.startsWith('//') || t.startsWith('*')) {
      out.push('');
      continue;
    }
    const cut = line.indexOf('//');
    out.push(cut >= 0 ? line.slice(0, cut) : line);
  }
  return out.join('\n');
}
function hasLine(src: string, re: RegExp): boolean {
  return src.split('\n').some(l => re.test(l));
}

function readyStatus(version = '1.2.3'): AgentStatus {
  return {
    availability: 'ready',
    installed: true,
    version,
    message: `v${version}`,
    probedAt: new Date().toISOString(),
  };
}
function timeoutStatus(): AgentStatus {
  return {
    availability: 'unknown',
    installed: true,
    message: '探测超时：已等待 12 秒仍未返回',
    statusSummary: '探测超时',
    statusDetail: '已等待 12 秒仍未返回',
    probeState: 'timeout',
    probedAt: new Date().toISOString(),
  };
}
function notInstalledStatus(): AgentStatus {
  return {
    availability: 'not-installed',
    installed: false,
    message: 'CLI 未安装',
    probedAt: new Date().toISOString(),
  };
}
function fakeProvider(
  id: string,
  probe: () => Promise<AgentStatus>,
  kind: 'cli' | 'sdk' | 'acp' | 'http' = 'cli'
): AgentProvider {
  return {
    descriptor: {
      id,
      name: id,
      vendor: 'Fake',
      kind,
      capabilities: ['chat'],
      surface: 'cli',
      install: { method: 'none', requires: 'none' },
    },
    probe,
    send: (() => {
      throw new Error('send 不应在探测链路里被调用');
    }) as any,
    dispose: async () => {},
  } as unknown as AgentProvider;
}

interface ProviderSpec {
  probe: (attempt: number) => Promise<AgentStatus>;
  kind?: 'cli' | 'sdk' | 'acp' | 'http';
}

/** 重置 registry 的探测状态（与 verify-a177-agent-probe 同款做法） */
function installProviders(specs: Record<string, ProviderSpec>) {
  const calls: Record<string, number> = {};
  const providers = new Map<string, AgentProvider>();
  for (const [id, spec] of Object.entries(specs)) {
    calls[id] = 0;
    providers.set(
      id,
      fakeProvider(
        id,
        async () => {
          calls[id]++;
          return spec.probe(calls[id]);
        },
        spec.kind
      )
    );
  }
  R.providers = providers;
  R.statuses = new Map<string, AgentStatus>();
  R.probedAt = new Map<string, number>();
  R.inflight = new Map<string, Promise<AgentStatus>>();
  R.probedOnce = true; // 跳过首轮 5s 延迟（启动延迟单独在 [3] 用 probedOnce=false 测）
  R.probeGen = new Map<string, number>();
  R.probeAllRunning = false;
  R.probeCancelListeners = new Map<string, Set<() => void>>();
  R.probeDelayCancels = new Set<() => void>();
  R.probeItemDelayCancels = new Map<string, () => void>();
  R.probeRoundToken = 0;
  R.probeRoundNumber = 0;
  R.probeRoundRunning = false;
  R.probeRoundStartedAt = null;
  R.probeRoundFinishedAt = null;
  R.probeRoundItems = new Map<string, ProbeItemSnapshot>();
  R.probeRetryDelays = PROBE === 'no-retry' ? [] : [20, 20];
  return calls;
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function sleep(ms: number) {
  return new Promise<void>(r => setTimeout(r, ms));
}

async function waitFor(cond: () => boolean, label: string, timeoutMs = 3000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error(`等待超时：${label}`);
    await sleep(2);
  }
}

function roundItem(id: string): ProbeItemSnapshot | undefined {
  return registry.getProbeRound().items.find(i => i.agentId === id);
}

function baseAgent(overrides: Partial<RegisteredAgent> = {}): RegisteredAgent {
  return {
    id: 'alpha',
    name: 'Alpha',
    kind: 'cli',
    capabilities: ['chat'],
    eventCapabilities: [],
    skills: [],
    familyPeers: [],
    install: { method: 'none', requires: 'none', note: '', checkedAt: '' },
    status: {
      availability: 'unknown',
      installed: true,
      message: '探测已取消，可手动重新探测',
      statusSummary: '探测已取消',
      statusDetail: '可手动重新探测',
      probeState: 'cancelled',
      probedAt: '2026-12-20T10:20:30.000Z',
    },
    ...overrides,
  } as RegisteredAgent;
}

function renderAgent(agent: RegisteredAgent, extra: Record<string, unknown> = {}): string {
  return renderToStaticMarkup(
    createElement(AgentDetailSections, {
      agent,
      onReprobe: () => {},
      ...extra,
    } as any)
  );
}

/** 旧顺序：probe 派生的 diagnostic 优先于 probeState（探针用，模拟修复前） */
function legacyStatusViewOf(agent: any) {
  const diag = agent.diagnostic;
  if (diag && diag.class !== 'ok') {
    return { key: `diag-${diag.class}`, label: '未验证' };
  }
  return agentStatusViewOf(agent);
}

async function main() {
  console.log('探测状态闸门（P1）\n');

  /* ══════════ [1] shared/probe-status 契约纯函数 ══════════ */
  group('[1] shared/probe-status 契约纯函数');
  {
    const empty = emptyProbeRound();
    eq(empty.round, 0, '空快照 round=0');
    eq(empty.running, false, '空快照 running=false');
    eq(empty.startedAt, null, '空快照不编造 startedAt');
    eq(empty.finishedAt, null, '空快照不编造 finishedAt');
    eq(empty.total, 0, '空快照 total=0');
    eq(empty.items.length, 0, '空快照 items=[]');

    eq(PROBE_MAX_ATTEMPTS, 3, '默认最多尝试 3 次（首次 + 2 次重试）');
    eq(PROBE_RETRY_BACKOFF_MS.length, 2, '默认退避表 2 档');
    eq(PROBE_RETRY_BACKOFF_MS[0], 1000, '第 1 次失败退避 1s');
    eq(PROBE_RETRY_BACKOFF_MS[1], 3000, '第 2 次失败退避 3s');
    eq(probeRetryDelayMs(1), 1000, '第 1 次失败 → 1000ms');
    eq(probeRetryDelayMs(2), 3000, '第 2 次失败 → 3000ms');
    eq(probeRetryDelayMs(3), null, '超出退避表 → null（不再自动重试）');
    eq(probeRetryDelayMs(0), null, '0 次失败 → null（不编造 0ms 重试）');
    eq(probeRetryDelayMs(-1), null, '负数 → null');
    eq(probeRetryDelayMs(1.5), null, '非整数 → null');
    eq(probeRetryDelayMs(Number.NaN), null, 'NaN → null');
    eq(probeRetryDelayMs(1, [5, 10]), 5, '可注入退避表（第 1 档）');
    eq(probeRetryDelayMs(2, [5, 10]), 10, '可注入退避表（第 2 档）');
    eq(probeRetryDelayMs(3, [5, 10]), null, '可注入退避表越界 → null');
    eq(probeRetryDelayMs(1, [Number.NaN]), null, '非法退避值 → null');

    eq(isAutoRetryableProbeState('timeout'), true, 'timeout 可自动重试');
    eq(isAutoRetryableProbeState('probe-failed'), true, 'probe-failed 可自动重试');
    eq(isAutoRetryableProbeState('credential-invalid'), false, '凭据无效是结论，不自动重试');
    eq(isAutoRetryableProbeState('session-invalid'), false, '登录态失效是结论，不自动重试');
    eq(isAutoRetryableProbeState('cancelled'), false, '已取消不自动重试');
    eq(isAutoRetryableProbeState('probing'), false, 'probing 不是失败');
    eq(isAutoRetryableProbeState(undefined), false, 'undefined 不自动重试');

    eq(isTerminalProbePhase('done'), true, 'done 是终态');
    eq(isTerminalProbePhase('failed'), true, 'failed 是终态（带 retryable）');
    eq(isTerminalProbePhase('cancelled'), true, 'cancelled 是终态');
    eq(isTerminalProbePhase('queued'), false, 'queued 不是终态');
    eq(isTerminalProbePhase('running'), false, 'running 不是终态');
    eq(isTerminalProbePhase('retry-wait'), false, 'retry-wait 是明确的重试状态（非终态）');

    const items: ProbeItemSnapshot[] = [
      { agentId: 'a', phase: 'queued', attempt: 0, maxAttempts: 3, startedAt: null, finishedAt: null, nextRetryAt: null, retryable: false },
      { agentId: 'b', phase: 'running', attempt: 1, maxAttempts: 3, startedAt: 1, finishedAt: null, nextRetryAt: null, retryable: false },
      { agentId: 'c', phase: 'retry-wait', attempt: 1, maxAttempts: 3, startedAt: 1, finishedAt: 2, nextRetryAt: 102, reason: 'timeout', retryable: true },
      { agentId: 'd', phase: 'done', attempt: 1, maxAttempts: 3, startedAt: 1, finishedAt: 2, nextRetryAt: null, retryable: false },
      { agentId: 'e', phase: 'failed', attempt: 3, maxAttempts: 3, startedAt: 1, finishedAt: 2, nextRetryAt: null, reason: 'timeout', retryable: true },
      { agentId: 'f', phase: 'cancelled', attempt: 1, maxAttempts: 3, startedAt: 1, finishedAt: 2, nextRetryAt: null, retryable: true },
    ];
    const round = summarizeProbeRound({
      round: 4,
      running: true,
      startedAt: 100,
      finishedAt: null,
      items,
    });
    eq(round.round, 4, 'summarize 保留轮次号');
    eq(round.total, 6, 'total=6');
    eq(round.queued, 1, 'queued=1');
    eq(round.runningCount, 1, 'runningCount=1');
    eq(round.retrying, 1, 'retrying=1（retry-wait）');
    eq(round.failed, 1, 'failed=1（仅重试用尽的失败）');
    eq(round.settled, 3, 'settled=3（done + failed + cancelled）');
    eq(round.items.length, 6, 'items 原样保留');
    eq(round.items[0] === items[0], false, 'items 为浅拷贝（不暴露内部引用）');
    items[0].phase = 'cancelled';
    eq(round.items[0].phase, 'queued', '修改入参不影响已生成快照');
  }

  /* ══════════ [2] registry 轮次状态机 + 自动重试 ══════════ */
  group('[2] registry 轮次状态机与退避重试');
  {
    // —— 轮次快照流转：queued / running / done（not-installed 是结论）——
    const dAlpha = deferred<AgentStatus>();
    const calls = installProviders({
      alpha: { probe: () => dAlpha.promise },
      beta: { probe: async () => readyStatus('b') },
      gamma: { probe: async () => notInstalledStatus() },
    });
    const run = registry.probeAll(false);
    await waitFor(
      () => roundItem('beta')?.phase === 'done' && roundItem('gamma')?.phase === 'done',
      'beta/gamma 落 done'
    );
    const mid = registry.getProbeRound();
    eq(mid.round >= 1, true, '轮次号递增（>=1）');
    eq(mid.running, true, '轮次运行中 running=true');
    eq(typeof mid.startedAt, 'number', '轮次有 startedAt 时间戳');
    eq(mid.finishedAt, null, '运行中 finishedAt=null');
    eq(mid.total, 3, '本轮 total=3');
    eq(roundItem('alpha')?.phase, 'running', 'alpha 正在探测 running');
    eq(roundItem('alpha')?.attempt, 1, 'alpha 第 1 次尝试');
    eq(roundItem('alpha')?.maxAttempts, 3, '后台轮次 maxAttempts=3');
    eq(roundItem('beta')?.phase, 'done', 'beta 明确结论 → done');
    eq(roundItem('beta')?.retryable, false, 'done 不带可重试标记');
    eq(roundItem('gamma')?.phase, 'done', 'not-installed 是探测完成后的结论 → done（不重试）');
    eq(mid.settled, 2, '已确认 2 项');
    eq(mid.runningCount, 1, '探测中 1 项');
    eq(mid.queued, 0, '排队 0 项');
    dAlpha.resolve(readyStatus('a'));
    await run;
    const end = registry.getProbeRound();
    eq(end.running, false, '轮次结束 running=false');
    eq(typeof end.finishedAt, 'number', '轮次结束有 finishedAt');
    eq(end.settled, 3, '结束时 3 项全部终态');
    eq(end.failed, 0, '无失败');
    eq(end.queued + end.runningCount + end.retrying, 0, '结束时不允许停在 queued/running/retry-wait');
    eq(end.items.every(i => i.phase === 'done'), true, '每项都是 done');
    eq(calls.alpha, 1, 'alpha 只探一次');
    eq(registry.get('alpha')?.status.availability, 'ready', 'alpha 结果落库');
    ok(
      (() => {
        const snap = registry.getProbeRound();
        const copy = probeRoundItemOf(snap, 'alpha');
        return copy?.phase === 'done' && copy?.agentId === 'alpha';
      })(),
      'probeRoundItemOf 能按 agentId 取条目'
    );

    // —— 自动重试：失败两次后第 3 次成功 ——
    const stamps: number[] = [];
    const flakyCalls = installProviders({
      flaky: {
        probe: async n => {
          stamps.push(Date.now());
          if (n < 3) throw new Error(`boom-${n}`);
          return readyStatus('flaky-ok');
        },
      },
    });
    const flakyRun = registry.probeAll(false);
    const seen = new Set<string>();
    let flakyDone = false;
    void flakyRun.then(() => {
      flakyDone = true;
    });
    while (!flakyDone) {
      const it = roundItem('flaky');
      if (it) seen.add(it.phase);
      await sleep(1);
    }
    await flakyRun;
    eq(flakyCalls.flaky, 3, '失败两次后第 3 次成功（自动重试至 maxAttempts）');
    eq(seen.has('retry-wait'), true, '重试前进入 retry-wait（明确的重试等待状态）');
    ok(stamps.length === 3 && stamps[1] - stamps[0] >= 12, `第 1 次退避确实等待（${stamps[1] - stamps[0]}ms）`);
    ok(stamps.length === 3 && stamps[2] - stamps[1] >= 12, `第 2 次退避确实等待（${stamps[2] - stamps[1]}ms）`);
    const flakyItem = roundItem('flaky')!;
    eq(flakyItem.phase, 'done', '重试成功 → done');
    eq(flakyItem.attempt, 3, 'attempt=3');
    eq(flakyItem.retryable, false, 'done 不再可重试');
    eq(flakyItem.nextRetryAt, null, 'done 清掉 nextRetryAt');
    eq(registry.get('flaky')?.status.version, 'flaky-ok', '最终结论为第 3 次结果');

    // —— C2：退避不占 worker 并发槽（慢条目集体 retry-wait 时，后续快条目立即跑完）——
    const nbSpecs: Record<string, ProviderSpec> = {};
    const slowIds = ['nb-slow-1', 'nb-slow-2', 'nb-slow-3', 'nb-slow-4', 'nb-slow-5', 'nb-slow-6'];
    const fastIds = ['nb-fast-1', 'nb-fast-2', 'nb-fast-3', 'nb-fast-4'];
    for (const id of slowIds) {
      nbSpecs[id] = { probe: async n => (n === 1 ? timeoutStatus() : readyStatus(`${id}-ok`)) };
    }
    for (const id of fastIds) {
      nbSpecs[id] = { probe: async () => readyStatus(`${id}-ok`) };
    }
    const nbCalls = installProviders(nbSpecs);
    R.probeRetryDelays = [400]; // 400ms 退避窗口，足够暴露「抱着槽睡 1s/3s」的旧行为
    const nbStart = Date.now();
    const nbRun = registry.probeAll(false);
    await waitFor(() => fastIds.every(id => roundItem(id)?.phase === 'done'), '退避期间快条目全部完成', 2000);
    const fastDoneMs = Date.now() - nbStart;
    ok(
      slowIds.every(id => roundItem(id)?.phase === 'retry-wait'),
      '快条目跑完时慢条目仍在 retry-wait（worker 未被退避占用）',
      `fastDoneMs=${fastDoneMs}`
    );
    ok(
      fastDoneMs < 380 && slowIds.every(id => nbCalls[id] === 1),
      `快条目在慢条目退避到期前完成（耗时 ${fastDoneMs}ms < 380ms，慢条目尚未第 2 次尝试）`
    );
    await nbRun;
    ok(
      [...slowIds, ...fastIds].every(id => roundItem(id)?.phase === 'done'),
      '退避调度结束后快慢条目全部 done'
    );

    // —— 重试用尽：failed + retryable=true（明确的手动重试状态）——
    const deadCalls = installProviders({
      dead: {
        probe: async () => {
          throw new Error('boom');
        },
      },
    });
    await registry.probeAll(false);
    eq(deadCalls.dead, 3, '重试用尽：共 3 次尝试');
    const deadItem = roundItem('dead')!;
    eq(deadItem.phase, 'failed', '重试用尽 → failed');
    eq(deadItem.attempt, 3, 'failed 记录 attempt=3');
    eq(deadItem.maxAttempts, 3, 'failed 记录 maxAttempts=3');
    eq(deadItem.retryable, true, 'failed 带 retryable=true（手动重试入口）');
    eq(deadItem.nextRetryAt, null, 'failed 不再等待自动重试');
    eq(deadItem.reason, 'unknown', 'probe-failed 归为 unknown 原因');
    eq(registry.getProbeRound().failed, 1, '轮次 failed 计数=1');
    eq(registry.get('dead')?.status.probeState, 'probe-failed', '状态保留 probe-failed');

    // —— 超时也属于可自动重试状态 ——
    const slowCalls = installProviders({
      slow: {
        probe: async n => (n === 1 ? timeoutStatus() : readyStatus('slow-ok')),
      },
    });
    await registry.probeAll(false);
    eq(slowCalls.slow, 2, 'timeout 属于可自动重试状态 → 第 2 次成功');
    eq(roundItem('slow')?.phase, 'done', '超时重试成功后 done');
    eq(roundItem('slow')?.attempt, 2, 'attempt=2');

    // —— force 轮次只跑一次（保 A177：同步抛错立即 probe-failed）——
    const forceCalls = installProviders({
      boom: {
        probe: async () => {
          throw new Error('sync boom');
        },
      },
    });
    const infos = await registry.probeAll(true);
    eq(forceCalls.boom, 1, 'force 轮次只跑一次（不自动重试）');
    const boomItem = roundItem('boom')!;
    eq(boomItem.phase, 'failed', 'force 失败 → failed');
    eq(boomItem.maxAttempts, 1, 'force 轮次 maxAttempts=1');
    eq(boomItem.retryable, true, 'failed 仍标可手动重试');
    eq(infos.find(i => i.id === 'boom')?.status.probeState, 'probe-failed', '保留 A177：同步抛错 → probe-failed');

    // —— TTL 命中：不重复起进程，条目也是明确终态 ——
    const freshCalls = installProviders({
      fresh: { probe: async () => readyStatus('new') },
    });
    R.statuses.set('fresh', readyStatus('old'));
    R.probedAt.set('fresh', Date.now());
    await registry.probeAll(false);
    eq(freshCalls.fresh, 0, 'TTL 内不重复起进程');
    eq(roundItem('fresh')?.phase, 'done', '缓存命中也是明确终态 done');
  }

  /* ══════════ [3] 取消与代次失效 ══════════ */
  group('[3] 取消（单项 / 排队 / 整轮 / 启动延迟 / 单探测）与代次失效');
  {
    if (PROBE === 'no-cancel') {
      // 探针：取消入口失效（保持 promise 不挂起：原实现仍在跑）
      R.cancelProbe = () => true;
      R.cancelAllProbes = () => 0;
    }

    // —— 取消轮次中正在跑的一项 ——
    const dA = deferred<AgentStatus>();
    const dB = deferred<AgentStatus>();
    const dC = deferred<AgentStatus>();
    installProviders({
      alpha: { probe: () => dA.promise },
      beta: { probe: () => dB.promise },
      gamma: { probe: () => dC.promise },
    });
    const run = registry.probeAll(false);
    await waitFor(
      () => roundItem('alpha')?.phase === 'running' && roundItem('beta')?.phase === 'running',
      'alpha/beta running'
    );
    eq(registry.cancelProbe('alpha'), true, '取消进行中的条目返回 true');
    const alphaItem = roundItem('alpha')!;
    eq(alphaItem.phase, 'cancelled', '条目落终态 cancelled');
    eq(alphaItem.retryable, true, 'cancelled 带 retryable=true');
    eq(alphaItem.nextRetryAt, null, 'cancelled 清掉 nextRetryAt');
    eq(typeof alphaItem.finishedAt, 'number', 'cancelled 有 finishedAt');
    eq(R.statuses.get('alpha')?.probeState, 'cancelled', '状态写 probeState=cancelled');
    eq(R.hasProbedResult('alpha'), false, '取消不写 probedAt（不算真实结果）');
    eq(R.inflight.has('alpha'), false, '取消后 inflight 清掉');
    eq(registry.getProbeRound().running, true, '取消单项后整轮仍在跑');
    dA.resolve(readyStatus('stale'));
    await sleep(20);
    eq(R.statuses.get('alpha')?.probeState, 'cancelled', '取消后迟到回包不得覆盖已取消状态');
    eq(R.statuses.get('alpha')?.version, undefined, '迟到回包不得写入版本');
    dB.resolve(readyStatus('b'));
    dC.resolve(readyStatus('c'));
    await run;
    const end = registry.getProbeRound();
    eq(end.running, false, '其余条目跑完后轮次收口');
    eq(roundItem('alpha')?.phase, 'cancelled', '轮次结束 alpha 仍为 cancelled');
    eq(roundItem('beta')?.phase, 'done', 'beta done');
    eq(roundItem('gamma')?.phase, 'done', 'gamma done');
    eq(end.settled, 3, '三项均终态');

    // —— 取消排队中的条目：不会起进程 ——
    const qA = deferred<AgentStatus>();
    const qB = deferred<AgentStatus>();
    const qC = deferred<AgentStatus>();
    const qCalls = installProviders({
      alpha: { probe: () => qA.promise },
      beta: { probe: () => qB.promise },
      gamma: { probe: () => qC.promise },
    });
    const qRun = registry.probeAll(false);
    await waitFor(
      () => roundItem('alpha')?.phase === 'running' && roundItem('beta')?.phase === 'running',
      'queued 用例 alpha/beta running'
    );
    eq(roundItem('gamma')?.phase, 'queued', '第三个条目排队中 queued');
    eq(registry.cancelProbe('gamma'), true, '取消排队中的条目');
    eq(roundItem('gamma')?.phase, 'cancelled', '排队条目取消 → cancelled');
    eq(R.statuses.get('gamma')?.probeState, 'cancelled', '排队条目状态写 cancelled');
    qA.resolve(readyStatus('a'));
    qB.resolve(readyStatus('b'));
    await qRun;
    eq(qCalls.gamma, 0, '已取消的排队条目不会起进程');
    eq(roundItem('gamma')?.phase, 'cancelled', '跑完后仍是 cancelled');

    // —— 取消整轮：立即收口、迟到全部丢弃、之后可手动重试 ——
    const rA = deferred<AgentStatus>();
    const rB = deferred<AgentStatus>();
    const rC = deferred<AgentStatus>();
    const rCalls = installProviders({
      alpha: { probe: () => rA.promise },
      beta: { probe: () => rB.promise },
      gamma: { probe: () => rC.promise },
    });
    const rRun = registry.probeAll(false);
    await waitFor(
      () => roundItem('alpha')?.phase === 'running' && roundItem('beta')?.phase === 'running',
      'cancelAll 用例 alpha/beta running'
    );
    const t0 = Date.now();
    const cancelledCount = registry.cancelAllProbes();
    eq(cancelledCount, 3, '整轮取消：3 个未终结条目都被取消');
    const snap = registry.getProbeRound();
    eq(snap.running, false, '取消后轮次立即收口 running=false');
    eq(snap.items.every(i => i.phase === 'cancelled'), true, '全部条目 cancelled');
    eq(snap.items.every(i => i.retryable === true), true, '全部条目 retryable=true');
    eq(snap.settled, 3, 'settled=3');
    eq(
      ['alpha', 'beta', 'gamma'].every(id => R.statuses.get(id)?.probeState === 'cancelled'),
      true,
      '所有条目状态写 cancelled'
    );
    const runDone = await Promise.race([
      rRun.then(() => true),
      sleep(800).then(() => false),
    ]);
    eq(runDone, true, '取消整轮后 await probeAll 迅速返回（不等底层探测预算）');
    ok(Date.now() - t0 < 800, `取消整轮耗时短（${Date.now() - t0}ms）`);
    if (!runDone) {
      rA.resolve(readyStatus('a'));
      rB.resolve(readyStatus('b'));
      rC.resolve(readyStatus('c'));
      await rRun;
    }
    eq(rCalls.gamma, 0, '取消整轮后排队条目没有起进程');
    rA.resolve(readyStatus('a'));
    rB.resolve(readyStatus('b'));
    rC.resolve(readyStatus('c'));
    await sleep(20);
    eq(
      ['alpha', 'beta', 'gamma'].every(id => R.statuses.get(id)?.probeState === 'cancelled'),
      true,
      '取消整轮后迟到回包全部丢弃'
    );
    eq(registry.cancelAllProbes(), 0, '没有进行中的探测时取消返回 0');

    // —— 取消后可手动重新探测 ——
    R.providers.set('alpha', fakeProvider('alpha', async () => readyStatus('retry-ok')));
    const retried = await registry.probeSingle('alpha', { timeoutMs: 1000 });
    eq(retried?.ok, true, '取消后手动重新探测成功');
    eq(retried?.status.version, 'retry-ok', '手动重试写入新结果');
    eq(roundItem('alpha')?.phase, 'cancelled', '单探测不改写已取消的轮次条目');

    // —— 启动 5s 延迟期间取消：提前唤醒、不起进程 ——
    const sCalls = installProviders({
      alpha: { probe: async () => readyStatus('a') },
    });
    R.probedOnce = false;
    const sRun = registry.probeAll(false);
    await sleep(30);
    const during = registry.getProbeRound();
    eq(during.running, true, '首轮启动延迟期间轮次已建立（running）');
    eq(during.items[0]?.phase, 'queued', '启动延迟期间条目为 queued');
    const tDelay = Date.now();
    eq(registry.cancelAllProbes(), 1, '启动延迟期间可取消');
    await sRun;
    ok(Date.now() - tDelay < 800, `取消提前唤醒 5s 启动延迟（${Date.now() - tDelay}ms）`);
    eq(sCalls.alpha, 0, '取消后没有起探测进程');
    eq(roundItem('alpha')?.phase, 'cancelled', '启动延迟取消后条目 cancelled');
    eq(registry.hasProbedOnce(), true, '取消后仍标记已跑过一轮（不自动重启）');

    // —— 单探测取消：即时返回 cancelled、迟到不落库 ——
    const dSingle = deferred<AgentStatus>();
    installProviders({ beta: { probe: () => dSingle.promise } });
    const p = registry.probeSingle('beta', { timeoutMs: 1000 });
    await waitFor(() => R.inflight.has('beta'), 'beta inflight');
    const tSingle = Date.now();
    eq(registry.cancelProbe('beta'), true, '取消单探测返回 true');
    const res = await p;
    const elapsed = Date.now() - tSingle;
    eq(res?.reason, 'cancelled', '被取消的单探测返回 reason=cancelled');
    eq(res?.ok, false, '被取消的单探测 ok=false');
    eq(res?.status.probeState, 'cancelled', '返回状态 probeState=cancelled');
    ok(elapsed < 500, `取消即时返回（不等 1000ms 预算），实际 ${elapsed}ms`);
    dSingle.resolve(readyStatus('late'));
    await sleep(20);
    eq(R.statuses.get('beta')?.probeState, 'cancelled', '单探测取消后迟到回包不落库');

    // —— 超时后取消 + 迟到回包：代次失效，不覆盖已取消 ——
    const dLate = deferred<AgentStatus>();
    installProviders({ alpha: { probe: () => dLate.promise } });
    const timedOut = await registry.probeSingle('alpha', { timeoutMs: 30 });
    eq(timedOut?.reason, 'timeout', '先超时返回（底层任务仍挂着）');
    eq(registry.cancelProbe('alpha'), true, '超时后仍可取消（底层任务还在跑）');
    eq(R.statuses.get('alpha')?.probeState, 'cancelled', '取消覆盖超时标记为 cancelled');
    dLate.resolve(readyStatus('stale'));
    await sleep(30);
    eq(R.statuses.get('alpha')?.probeState, 'cancelled', '取消后迟到回包不得覆盖已取消状态（代次失效）');
    eq(R.statuses.get('alpha')?.availability, 'unknown', '迟到回包不得写入 availability=ready');
    eq(R.hasProbedResult('alpha'), false, '迟到回包不得写 probedAt');

    // —— inflight 按 Promise 身份清理：旧任务收尾不误删新一代 ——
    const d1 = deferred<AgentStatus>();
    const d2 = deferred<AgentStatus>();
    let n = 0;
    installProviders({
      alpha: { probe: () => (++n === 1 ? d1.promise : d2.promise) },
    });
    const r1 = await registry.probeSingle('alpha', { timeoutMs: 30 });
    eq(r1?.reason, 'timeout', '第一次探测超时返回（底层任务仍挂着）');
    const task1 = R.inflight.get('alpha');
    ok(!!task1, '超时后 inflight 仍保留旧任务');
    R.inflight.delete('alpha'); // 模拟硬超时释放槽位（A177 同款）
    const p2 = registry.probeSingle('alpha', { timeoutMs: 5000 });
    await waitFor(
      () => R.inflight.has('alpha') && R.inflight.get('alpha') !== task1,
      '第二次探测登记新任务'
    );
    const task2 = R.inflight.get('alpha');
    d1.resolve(readyStatus('old'));
    await sleep(20);
    eq(
      R.inflight.get('alpha'),
      task2,
      '旧任务收尾不得删掉新一代 inflight（按 Promise 身份匹配）'
    );
    d2.resolve(readyStatus('new'));
    const r2 = await p2;
    eq(r2?.status.version, 'new', '新一代结果正常写入');
    await sleep(10);
    eq(R.inflight.has('alpha'), false, '新任务收尾后 inflight 正常清理');
  }

  /* ══════════ [4] 前端状态词与文案 ══════════ */
  group('[4] 前端状态词：已取消 + probeState 不被 probe 派生 diagnostic 盖掉');
  {
    const viewOf = PROBE === 'old-diag-order' ? legacyStatusViewOf : agentStatusViewOf;

    const cancelled = viewOf(
      baseAgent({
        diagnostic: { class: 'unknown', at: '2026-12-20T10:20:30.000Z', source: 'probe' } as any,
      })
    );
    eq(cancelled.label, '已取消', '真实名册（带 probe 派生 diagnostic）下已取消显示「已取消」');
    eq(cancelled.key, 'probe-cancelled', '状态 key=probe-cancelled');

    const timeout = viewOf(
      baseAgent({
        status: { availability: 'unknown', installed: true, message: '探测超时', probeState: 'timeout', probedAt: '' },
        diagnostic: { class: 'unknown', at: '', source: 'probe' } as any,
      })
    );
    eq(timeout.label, '探测超时', 'probe 派生 diagnostic 不再盖掉 probeState=timeout');

    const runtimeDiag = viewOf(
      baseAgent({
        diagnostic: {
          class: 'network',
          at: '2026-12-20T10:21:00.000Z',
          detail: 'ECONNREFUSED',
          source: 'runtime',
        } as any,
      })
    );
    eq(runtimeDiag.label, '网络不通', '运行期诊断仍优先于 probeState（更新的坏消息不被盖住）');

    const login = viewOf(baseAgent({ status: { availability: 'needs-auth', installed: true, message: '未登录', probedAt: '' } }));
    const invalid = viewOf(baseAgent({ status: { availability: 'needs-auth', installed: true, message: '凭据无效', probeState: 'credential-invalid', probedAt: '' } }));
    const failedView = viewOf(baseAgent({ status: { availability: 'needs-auth', installed: true, message: '探测失败', probeState: 'probe-failed', probedAt: '' } }));
    const cancelledPlain = viewOf(baseAgent());
    const labels = new Set([login.label, invalid.label, timeout.label, failedView.label, cancelledPlain.label]);
    eq(labels.size, 5, '未登录 / 凭据无效 / 探测超时 / 探测失败 / 已取消 五态互不相同');

    // —— 文案：describeProbeFeedback ——
    eq(Object.keys(PROBE_REASON_LABEL).length, 4, 'PROBE_REASON_LABEL 保持四分类（取消不混入）');
    const fbCancelled = describeProbeFeedback({
      state: 'done',
      ok: false,
      reason: 'cancelled',
      probeState: 'cancelled',
      message: '探测已取消，可手动重新探测',
      at: '2026-12-20T10:20:30.000Z',
      durationMs: 120,
    });
    ok(fbCancelled.startsWith('已取消'), `取消反馈以「已取消」开头：${fbCancelled}`);
    ok(/\d{2}:\d{2}:\d{2}/.test(fbCancelled), '取消反馈带时间戳');
    ok(!fbCancelled.includes('探测失败'), '取消不得说成探测失败');
    const fbDone = describeProbeFeedback({
      state: 'done',
      ok: true,
      at: '2026-12-20T10:20:30.000Z',
      durationMs: 1234,
    });
    ok(/^探测完成 · \d{2}:\d{2}:\d{2} · 1\.2 s$/.test(fbDone), `成功反馈格式不变：${fbDone}`);

    // —— 文案：describeProbeRoundItem 六阶段 ——
    const itemBase: ProbeItemSnapshot = {
      agentId: 'a',
      phase: 'queued',
      attempt: 0,
      maxAttempts: 3,
      startedAt: null,
      finishedAt: null,
      nextRetryAt: null,
      retryable: false,
    };
    eq(describeProbeRoundItem({ ...itemBase, phase: 'queued' }), '排队中', 'queued 文案');
    eq(describeProbeRoundItem({ ...itemBase, phase: 'running', attempt: 1 }), '探测中…', 'running 首次文案');
    ok(
      describeProbeRoundItem({ ...itemBase, phase: 'running', attempt: 2, startedAt: 1 }).includes('2/3'),
      'running 重试时带尝试次数'
    );
    const waitText = describeProbeRoundItem({
      ...itemBase,
      phase: 'retry-wait',
      attempt: 1,
      reason: 'timeout',
      retryable: true,
      nextRetryAt: 123,
    });
    ok(waitText.includes('等待自动重试') && waitText.includes('探测超时'), `retry-wait 文案：${waitText}`);
    const failedText = describeProbeRoundItem({
      ...itemBase,
      phase: 'failed',
      attempt: 3,
      reason: 'unknown',
      retryable: true,
    });
    ok(failedText.includes('可手动重试') && failedText.includes('探测失败'), `failed 文案：${failedText}`);
    ok(describeProbeRoundItem({ ...itemBase, phase: 'cancelled', retryable: true }).includes('已取消'), 'cancelled 文案');
    eq(describeProbeRoundItem({ ...itemBase, phase: 'done' }), '已完成', 'done 文案');

    // —— 文案：formatProbeRoundProgress ——
    eq(formatProbeRoundProgress(null), '', '无快照不占行');
    eq(formatProbeRoundProgress(emptyProbeRound()), '', '空快照不占行');
    const runningRound: ProbeRoundSnapshot = {
      ...emptyProbeRound(),
      round: 2,
      running: true,
      startedAt: 1,
      total: 5,
      settled: 2,
      runningCount: 1,
      retrying: 1,
      queued: 1,
      items: [],
    };
    const runningText = formatProbeRoundProgress(runningRound);
    ok(
      runningText.includes('已确认 2/5') &&
        runningText.includes('探测中 1') &&
        runningText.includes('等待重试 1') &&
        runningText.includes('排队 1'),
      `运行中进度：${runningText}`
    );
    const finishedFailed: ProbeRoundSnapshot = {
      ...emptyProbeRound(),
      round: 2,
      running: false,
      total: 5,
      settled: 5,
      failed: 2,
      items: [],
    };
    const finishedText = formatProbeRoundProgress(finishedFailed);
    ok(finishedText.includes('已确认 5/5') && finishedText.includes('2 项失败可重试'), `结束进度：${finishedText}`);
    const finishedOk = formatProbeRoundProgress({
      ...emptyProbeRound(),
      round: 2,
      total: 3,
      settled: 3,
      items: [],
    });
    eq(finishedOk, '已确认 3/3', '全部成功只给已确认数');

    // —— 取消请求器（离线 fetchImpl）——
    const hits: string[] = [];
    const canceller = createProbeCanceller({
      fetchImpl: (async (url: string, init?: RequestInit) => {
        hits.push(`${init?.method ?? 'GET'} ${url}`);
        return new Response('{}', { status: 200 });
      }) as any,
    });
    eq(await canceller.cancelOne('alpha'), true, 'cancelOne 成功');
    eq(await canceller.cancelAll(), true, 'cancelAll 成功');
    eq(hits[0], 'POST /api/agents/alpha/probe/cancel', '单项取消打 /api/agents/:id/probe/cancel');
    eq(hits[1], 'POST /api/agents/probe/cancel', '整轮取消打 /api/agents/probe/cancel');
    const failing = createProbeCanceller({
      fetchImpl: (async () => new Response('{}', { status: 500 })) as any,
    });
    eq(await failing.cancelAll(), false, 'HTTP 500 → 取消返回 false');
    const throwing = createProbeCanceller({
      fetchImpl: (async () => {
        throw new Error('network down');
      }) as any,
    });
    eq(await throwing.cancelOne('alpha'), false, '网络异常 → 取消返回 false（不抛）');
  }

  /* ══════════ [5] SSR：资料页取消按钮 / 轮次条目 / 已取消反馈 ══════════ */
  group('[5] SSR：资料页取消入口与轮次条目展示');
  {
    const probingHtml = renderAgent(baseAgent(), {
      probing: true,
      onCancelProbe: () => {},
    });
    ok(probingHtml.includes('data-agent-probe-cancel'), '探测中显示取消按钮');
    eq((probingHtml.match(/data-agent-reprobe/g) || []).length, 1, '重新探测按钮仍只有一颗');
    ok(probingHtml.includes('data-agent-probe-state="probing"'), '探测中反馈态不变');
    ok(probingHtml.includes('探测中…'), '按钮文案不变');

    const idleHtml = renderAgent(baseAgent());
    ok(!idleHtml.includes('data-agent-probe-cancel'), '空闲时不显示取消按钮');

    const failedRound: ProbeRoundSnapshot = {
      ...emptyProbeRound(),
      round: 1,
      running: false,
      total: 1,
      settled: 1,
      failed: 1,
      items: [
        {
          agentId: 'alpha',
          phase: 'failed',
          attempt: 3,
          maxAttempts: 3,
          startedAt: 1,
          finishedAt: 2,
          nextRetryAt: null,
          reason: 'timeout',
          retryable: true,
        },
      ],
    };
    const failedHtml = renderAgent(baseAgent(), { probeRound: failedRound });
    ok(failedHtml.includes('data-agent-probe-round-item="failed"'), '轮次失败条目行存在');
    ok(failedHtml.includes('data-agent-probe-retryable="1"'), '失败条目标 retryable=1');
    ok(failedHtml.includes('可手动重试'), '失败条目文案给出可手动重试');
    ok(failedHtml.includes('探测超时'), '失败条目带原因词');

    const retryRound: ProbeRoundSnapshot = {
      ...failedRound,
      running: true,
      settled: 0,
      failed: 0,
      items: [
        {
          agentId: 'alpha',
          phase: 'retry-wait',
          attempt: 1,
          maxAttempts: 3,
          startedAt: 1,
          finishedAt: 2,
          nextRetryAt: Date.now() + 1000,
          reason: 'timeout',
          retryable: true,
        },
      ],
    };
    const retryHtml = renderAgent(baseAgent(), { probeRound: retryRound });
    ok(retryHtml.includes('data-agent-probe-round-item="retry-wait"'), '等待重试条目行存在');
    ok(retryHtml.includes('等待自动重试'), '等待重试文案明确');

    const cancelledFbHtml = renderAgent(
      baseAgent({
        status: { availability: 'unknown', installed: true, message: '探测已取消，可手动重新探测', probeState: 'cancelled', probedAt: '2026-12-20T10:20:30.000Z' },
      }),
      {
        probeFeedback: {
          state: 'done',
          ok: false,
          reason: 'cancelled',
          probeState: 'cancelled',
          message: '探测已取消，可手动重新探测',
          at: '2026-12-20T10:20:30.000Z',
          durationMs: 120,
        },
      }
    );
    ok(cancelledFbHtml.includes('已取消'), '资料页展示已取消反馈');
    ok(cancelledFbHtml.includes('data-agent-probe-state="done"'), '取消反馈属于已结束态 done');

    const doneHtml = renderAgent(
      baseAgent({ status: { availability: 'ready', installed: true, message: '已登录', probedAt: '2026-12-20T10:20:30.000Z' } }),
      { probeFeedback: { state: 'done', ok: true, at: '2026-12-20T10:20:30.000Z', durationMs: 1234 } }
    );
    ok(/探测完成 · \d{2}:\d{2}:\d{2} · 1\.2 s/.test(doneHtml), '既有成功反馈格式未被破坏');
  }

  /* ══════════ [6] 源码契约（剥注释 + 锚行首） ══════════ */
  group('[6] 源码契约：轮次下发 / 取消端点 / 前端接线');
  {
    const shared = code('shared/probe-status.ts');
    ok(hasLine(shared, /export const PROBE_MAX_ATTEMPTS = 3;/), '契约：PROBE_MAX_ATTEMPTS = 3');
    ok(hasLine(shared, /export const PROBE_RETRY_BACKOFF_MS: readonly number\[\] = \[1000, 3000\];/), '契约：退避表 [1000, 3000]');
    ok(hasLine(shared, /export function probeRetryDelayMs\(/), '契约：probeRetryDelayMs');
    ok(hasLine(shared, /export function summarizeProbeRound\(/), '契约：summarizeProbeRound');
    ok(hasLine(shared, /export function emptyProbeRound\(/), '契约：emptyProbeRound');

    const reg = code('server/agents/registry.ts');
    ok(hasLine(reg, /private probeRoundItems = new Map<string, ProbeItemSnapshot>\(\);/), 'registry 持有轮次条目表');
    ok(hasLine(reg, /private probeRetryDelays: readonly number\[\] = PROBE_RETRY_BACKOFF_MS;/), 'registry 默认退避表来自契约');
    ok(hasLine(reg, /getProbeRound\(\): ProbeRoundSnapshot \{/), 'registry 暴露 getProbeRound()');
    ok(hasLine(reg, /cancelProbe\(id: string\): boolean \{/), 'registry 暴露 cancelProbe');
    ok(hasLine(reg, /cancelAllProbes\(\): number \{/), 'registry 暴露 cancelAllProbes');
    ok(hasLine(reg, /this\.probeGen\.set\(id, \(this\.probeGen\.get\(id\) \?\? 0\) \+ 1\);/), '取消时递增 probeGen（代次失效）');
    ok(hasLine(reg, /if \(this\.inflight\.get\(id\) === tracked\) this\.inflight\.delete\(id\);/), 'inflight 按 Promise 身份清理');
    ok(hasLine(reg, /await this\.waitProbeDelay\(PROBE_START_DELAY_MS\);/), '启动延迟可被取消唤醒');
    ok(hasLine(reg, /phase: 'retry-wait',/), '失败可重试时写 retry-wait 阶段');
    ok(hasLine(reg, /if \(token !== this\.probeRoundToken\) return;/), 'worker 按轮次 token 提前退出');
    ok(hasLine(reg, /probeState: 'cancelled',/), '取消写 probeState=cancelled');
    ok(hasLine(reg, /if \(status\.probeState === 'cancelled'\) \{/), 'probeSingle 识别取消结果');

    const serverTypes = code('server/agents/types.ts');
    ok(hasLine(serverTypes, /\| 'cancelled';/), '服务端 AgentProbeState 含 cancelled');

    const roster = code('server/routes/agent-roster.ts');
    ok(hasLine(roster, /probeRound: registry\.getProbeRound\(\),/), '名册响应下发 probeRound');
    ok(hasLine(roster, /app\.post\("\/api\/agents\/probe\/cancel", \(_req, res\) => \{/), '整轮取消端点存在');
    ok(hasLine(roster, /app\.post\("\/api\/agents\/:agentId\/probe\/cancel", \(req, res\) => \{/), '单项取消端点存在');
    ok(hasLine(roster, /registry\.cancelAllProbes\(\)/), '整轮取消端点调用 registry.cancelAllProbes');
    ok(hasLine(roster, /registry\.cancelProbe\(agentId\)/), '单项取消端点调用 registry.cancelProbe');

    const indexSrc = code('server/index.ts');
    const rosterPos = indexSrc.indexOf('registerAgentRosterRoutes(app)');
    const customPos = indexSrc.indexOf('registerCustomAgentRoutes(app');
    ok(rosterPos >= 0 && customPos > rosterPos, '路由顺序：名册路由（含取消端点）注册在自建参数路由之前');

    const types = code('src/types.ts');
    ok(hasLine(types, /\| 'cancelled';/), '前端 AgentStatus.probeState 含 cancelled');
    ok(hasLine(types, /if \(probeState === 'cancelled'\) \{/), 'agentStatusViewOf 处理 cancelled');
    ok(hasLine(types, /key: 'probe-cancelled',/), 'cancelled 状态 key=probe-cancelled');
    ok(hasLine(types, /label: '已取消',/), 'cancelled 状态词「已取消」');
    ok(hasLine(types, /!\(diag\.source === 'probe' && probeState\)/), 'probe 派生 diagnostic 让位 probeState');
    ok(hasLine(types, /if \(probeState === 'session-invalid'\) \{/), 'A222 session-invalid 锚点保留');

    const probeSrc = code('src/agentProbe.ts');
    ok(hasLine(probeSrc, /export function formatProbeRoundProgress\(/), '前端暴露 formatProbeRoundProgress');
    ok(hasLine(probeSrc, /export function describeProbeRoundItem\(/), '前端暴露 describeProbeRoundItem');
    ok(hasLine(probeSrc, /export function createProbeCanceller\(/), '前端暴露 createProbeCanceller');
    ok(hasLine(probeSrc, /fb\.reason === 'cancelled' \|\| fb\.probeState === 'cancelled'/), '反馈文案识别 cancelled');

    const hook = code('src/hooks/useAgentRegistry.ts');
    ok(hasLine(hook, /setProbeRound\(data\.probeRound \?\? null\);/), 'hook 读取 probeRound');
    ok(hasLine(hook, /const roundRunning = probeRound\?\.running === true;/), '轮询条件覆盖轮次运行中');
    ok(hasLine(hook, /const cancelProbe = useCallback\(/), 'hook 暴露 cancelProbe');
    ok(hasLine(hook, /const cancelAllProbes = useCallback\(/), 'hook 暴露 cancelAllProbes');

    const contacts = code('src/components/ContactsPanel.tsx');
    ok(hasLine(contacts, /t\('contacts\.probingCount'/), '通讯录保留既有探测中文案（轮次进度）');
    ok(hasLine(contacts, /t\('contacts\.probingShort'\)/), '通讯录保留既有探测中文案（单行短提示）');
    ok(hasLine(contacts, /data-contacts-probe-round/), '通讯录轮次进度容器锚点');
    ok(hasLine(contacts, /data-contacts-probe-cancel/), '通讯录取消探测按钮锚点');
    ok(hasLine(contacts, /data-contacts-probe-progress/), '通讯录轮次进度文案锚点');
    ok(
      !hasLine(contacts, /ContactRowSkeleton|data-contact-skeleton|pendingAgentIds/),
      'C3：通讯录探测中不再用匿名骨架替换真实行'
    );
    ok(hasLine(contacts, /data-agent-probe-phase=\{phase\}/), 'C3：通讯录行内探测阶段锚点');
    ok(
      hasLine(hook, /data\.diagnostic \? \{ diagnostic: data\.diagnostic \} : \{\}/),
      'B1：单探测响应把同源 diagnostic 合并进目标 Agent'
    );

    const sections = code('src/components/AgentDetailSections.tsx');
    ok(hasLine(sections, /data-agent-probe-cancel/), '资料页取消探测按钮锚点');
    ok(hasLine(sections, /data-agent-probe-round-item=\{roundItem\.phase\}/), '资料页轮次条目行锚点');
    ok(hasLine(sections, /onCancelProbe &&/), '资料页取消按钮受 onCancelProbe 控制');

    const chatHeader = code('src/components/ChatHeader.tsx');
    ok(hasLine(chatHeader, /'probe-cancelled': 'status\.cancelled',/), 'ChatHeader 映射已取消状态词');
    ok(hasLine(chatHeader, /'probe-probing': 'status\.probe-probing',/), 'ChatHeader 映射探测中状态词');
    ok(hasLine(chatHeader, /STATUS_KEY\[meta\.key\] \?\? 'status\.unknown'/), 'ChatHeader 未知回退保持原样');

    const zh = code('src/i18n/zh.ts');
    const en = code('src/i18n/en.ts');
    ok(hasLine(zh, /'status\.cancelled': '已取消',/), 'zh 有 status.cancelled');
    ok(hasLine(zh, /'status\.probe-probing': '探测中…',/), 'zh 有 status.probe-probing');
    ok(hasLine(zh, /'contacts\.cancelProbe': '取消探测',/), 'zh 有 contacts.cancelProbe');
    ok(hasLine(en, /'status\.cancelled': 'Cancelled',/), 'en 有 status.cancelled');
    ok(hasLine(en, /'status\.probe-probing': 'Probing…',/), 'en 有 status.probe-probing');
    ok(hasLine(en, /'contacts\.cancelProbe': 'Cancel probe',/), 'en 有 contacts.cancelProbe');

    const app = code('src/App.tsx');
    ok(hasLine(app, /probeRound=\{registry\.probeRound\}/), 'App 把 probeRound 透传给面板');
    ok(hasLine(app, /onCancelProbe=\{registry\.cancelAllProbes\}/), 'App 把整轮取消透传给通讯录');
    ok(hasLine(app, /onCancelProbe=\{registry\.cancelProbe\}/), 'App 把单项取消透传给资料页');
  }

  /* ══════════ 收口 ══════════ */
  console.log(`\n${pass}/${pass + fails.length} 通过`);
  if (PROBE) {
    const worked = fails.length >= 1;
    console.log(
      worked
        ? `探针生效：${PROBE} → ${fails.length} 条断言如期变红（${fails.slice(0, 4).join(' / ')}${fails.length > 4 ? ' …' : ''}）`
        : `探针失效：${PROBE} 未让任何断言变红`
    );
    process.exit(worked ? 0 : 1);
  }
  if (fails.length) {
    console.error(`\n失败：\n - ${fails.join('\n - ')}`);
    process.exit(1);
  }
  console.log('GATE:pass');
  process.exit(0);
}

main().catch(err => {
  console.error(err);
  process.exitCode = 1;
});
