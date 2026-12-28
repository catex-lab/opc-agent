/**
 * 重做 P1 闸门：新执行层骨架（Run / Supervisor / Store / Service / ProcessHost / 路由）。
 *
 * 全部用**假时钟 + `:memory:` 数据库**，不碰真 CLI、不碰用户数据：
 *   · 60 分钟持续输出不被停（V1）
 *   · 审批等 30 分钟后答复，任务继续（V3）
 *   · 真静默超过空闲窗口 → idle_timeout（V12）
 *   · 预算超限 → budget_exceeded；取消 → cancelled
 *   · 网络错误重试 n 次后成功；已有实际产出后不再重试（V9）
 *   · 订阅先回放、退订不中止任务
 *   · KeyedMutex 按顺序串行
 *   · 静态：engine 目录除 clock.ts 外没有 setTimeout/setInterval；adapters 不 import engine
 *   · 反向探针：把「审批期间暂停计时」从源码里去掉，本闸门必须判红
 *
 * 用法：`npx tsx scripts/verify-engine-skeleton.ts [--only=approval|static|...]`
 * 判据：末行 `ENGINE-SKELETON EXIT=0`。
 */
import fs from 'node:fs';
import { readChatRouteSources } from './lib/chat-source.mjs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import express from 'express';
import type { AddressInfo } from 'node:net';
import type { AgentEvent } from '../server/agents/types.js';
import type { TurnState } from '../server/agents/adapters/sdk.js';
import { RunStore } from '../server/engine/run-store.js';
import { RunService } from '../server/engine/service.js';
import { supervise } from '../server/engine/supervisor.js';
import { KeyedMutex, ProcessHost, dataRootKey } from '../server/engine/process-host.js';
import { MockPort, type MockStep } from '../server/engine/ports/mock.js';
import type { Clock, TimerHandle } from '../server/engine/clock.js';
import type { OpenContext, PromptBlock, RunOutcome } from '../server/engine/types.js';

// ── 计数 ────────────────────────────────────────────────────────────────────
let pass = 0;
const failures: string[] = [];

function say(label: string, ok: boolean, detail?: string): void {
  if (ok) pass += 1;
  else failures.push(label + (detail ? ` — ${detail}` : ''));
  console.log(`  ${ok ? '✓' : '✗'} ${label}${detail ? ' — ' + detail : ''}`);
}

const ONLY = (process.argv.find(a => a.startsWith('--only=')) ?? '').slice('--only='.length);
const want = (section: string): boolean => !ONLY || ONLY === section;

// ── 假时钟 ──────────────────────────────────────────────────────────────────
//
// 关键点：`advance()` 必须**分片推进**并在每片之间让出事件循环。一次性把
// 时钟跳到终点会让「事件之间的相对顺序」全部塌陷——那样连「审批期间暂停计时」
// 这种 bug 都测不出来（计时器只会在最后一刻统一触发）。
const settle = async (rounds = 2): Promise<void> => {
  for (let i = 0; i < rounds; i += 1) await new Promise<void>(r => setImmediate(r));
};

class FakeClock implements Clock {
  private t = 0;
  private seq = 0;
  private timers: Array<{ at: number; id: number; fn: () => void }> = [];

  now(): number {
    return this.t;
  }

  after(ms: number, fn: () => void): TimerHandle {
    const id = (this.seq += 1);
    this.timers.push({ at: this.t + Math.max(0, ms), id, fn });
    return {
      cancel: () => {
        this.timers = this.timers.filter(x => x.id !== id);
      },
    };
  }

  /** 已注册但未触发的计时器数量（断言「审批期间没有计时器」用） */
  pending(): number {
    return this.timers.length;
  }

  async advance(totalMs: number, stepMs = 1000): Promise<void> {
    let left = totalMs;
    while (left > 0) {
      const step = Math.min(stepMs, left);
      left -= step;
      this.t += step;
      await this.fireDue();
      await settle();
    }
  }

  private async fireDue(): Promise<void> {
    for (;;) {
      const due = this.timers.filter(x => x.at <= this.t).sort((a, b) => a.at - b.at || a.id - b.id);
      const first = due[0];
      if (!first) return;
      this.timers = this.timers.filter(x => x.id !== first.id);
      first.fn();
      await settle();
    }
  }
}

/** 端口里的「等待」也走假时钟：不然 60 分钟要真等 */
function fakeSleep(clock: FakeClock) {
  return (ms: number): Promise<void> =>
    new Promise<void>(resolve => {
      clock.after(ms, resolve);
    });
}

/** 真实时间的短等待（只给 KeyedMutex 这类不涉及假时钟的段用） */
const runDelay = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

/** 等 done 落定（带真实时间兜底，避免闸门自己挂住） */
async function outcomeOf(done: Promise<RunOutcome>, realMs = 5000): Promise<RunOutcome | null> {
  let timer: NodeJS.Timeout | undefined;
  const guard = new Promise<null>(resolve => {
    // 不能 unref：done 永远不落定时（例如超时没触发）这就是唯一还活着的句柄，
    // unref 会让进程直接退出、连失败汇总都不打（假绿）。
    timer = setTimeout(() => resolve(null), realMs);
  });
  const out = await Promise.race([done, guard]);
  if (timer) clearTimeout(timer);
  return out;
}

const text = (t: string): AgentEvent => ({ type: 'text', content: t });

function openCtx(sessionId: string): OpenContext {
  return { sessionId, cwd: process.cwd() };
}

const input: PromptBlock[] = [{ type: 'text', text: 'go' }];

function makeStore(): { db: DatabaseSync; store: RunStore } {
  const db = new DatabaseSync(':memory:');
  return { db, store: new RunStore(db) };
}

// ════════════════════════════════════════════════════════════════════════════
// [0] 注册入口：v2 是唯一执行路径，开关已退役
// ════════════════════════════════════════════════════════════════════════════

async function sectionSwitch(): Promise<void> {
  console.log('\n[0] 引擎注册：无开关，注册即生效（v2 唯一执行路径）');
  const mod = await import('../server/engine/index.js');
  const { registerEngine } = mod;

  // 反向探针：开关一旦被加回来，这条立刻红 —— 它正是「静默落回 v1」的来源。
  say('开关已退役（不再导出 isEngineV2Enabled）', !('isEngineV2Enabled' in mod));
  say('开关环境变量常量已删除', !('ENGINE_SWITCH_ENV' in mod));

  const hasTable = (db: DatabaseSync, name: string): boolean => {
    const row = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(name) as
      | { name?: string }
      | undefined;
    return !!row?.name;
  };

  // 不给任何环境变量也必须注册（v1 时代这里会返回 null）
  {
    const db = new DatabaseSync(':memory:');
    const app = express();
    const svc = registerEngine(app, { db });
    say('无环境变量也返回 RunService', svc !== null && svc !== undefined);
    say('注册即建 runs 表', hasTable(db, 'runs'));
    say('注册即建 run_events 表', hasTable(db, 'run_events'));
    say('复用传入的同一个 DatabaseSync', svc.get('nope') === null);
  }
}

// ════════════════════════════════════════════════════════════════════════════
// [1] 静态契约
// ════════════════════════════════════════════════════════════════════════════

/**
 * 剥注释再找计时器。
 *
 * 必须剥：supervisor.ts 的注释里明写「不直接用 setTimeout」，不剥就会假红；
 * 而 clock.ts 的实现是真的有 setTimeout —— 这两个方向都得对。
 */
export function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');
}

/** 纯函数：给一组「文件名 → 内容」，返回违规文件。反向探针直接喂假输入。 */
export function scanForTimers(files: ReadonlyMap<string, string>): string[] {
  const bad: string[] = [];
  for (const [name, src] of files) {
    if (path.basename(name) === 'clock.ts') continue;
    const code = stripComments(src);
    if (/\bsetTimeout\s*\(/.test(code) || /\bsetInterval\s*\(/.test(code)) bad.push(name);
  }
  return bad;
}

function walkTs(dir: string, out: string[] = []): string[] {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) walkTs(p, out);
    else if (ent.name.endsWith('.ts')) out.push(p);
  }
  return out;
}

function sectionStatic(): void {
  console.log('\n[1] 静态契约：engine 目录无计时器 / adapters 不反向依赖 engine');
  const engineDir = path.resolve(process.cwd(), 'server/engine');
  const files = walkTs(engineDir);
  say('engine 目录扫到源文件', files.length >= 8, `files=${files.length}`);

  const map = new Map<string, string>();
  for (const f of files) map.set(f, fs.readFileSync(f, 'utf8'));

  const bad = scanForTimers(map);
  say('除 clock.ts 外没有 setTimeout / setInterval', bad.length === 0, bad.map(b => path.relative(engineDir, b)).join(', '));

  // 肯定式对照：clock.ts 里确实有 setTimeout（否则「没扫到」可能只是因为扫错目录）
  const clockSrc = stripComments(map.get(path.join(engineDir, 'clock.ts')) ?? '');
  say('对照：clock.ts 里确实有 setTimeout（扫描目标正确）', /\bsetTimeout\s*\(/.test(clockSrc));

  // 注释里的 setTimeout 不算违规（supervisor.ts 的注释就写着这个词）
  const commented = new Map([['x.ts', '// 这里不许用 setTimeout(\nconst a = 1;\n']]);
  say('剥注释有效：只在注释里出现的 setTimeout 不判违规', scanForTimers(commented).length === 0);

  // 反向探针：真出现一个计时器必须被抓到（否则「没扫到」也可能只是判据写错）
  const planted = new Map([['bad.ts', 'export const x = setTimeout(() => {}, 1);\n']]);
  say('反向探针：注入 setTimeout 必须被判违规', scanForTimers(planted).length === 1, scanForTimers(planted).join(','));
  const plantedInterval = new Map([['bad2.ts', 'export const y = setInterval(() => {}, 1);\n']]);
  say('反向探针：注入 setInterval 必须被判违规', scanForTimers(plantedInterval).length === 1);
  say('反向探针：clock.ts 即使有 setTimeout 也豁免', scanForTimers(new Map([['clock.ts', 'setTimeout(()=>{},1)']])).length === 0);

  // adapters 不许反向依赖 engine（否则「替换即删除」会变成循环依赖）
  const adaptersDir = path.resolve(process.cwd(), 'server/agents/adapters');
  const offenders: string[] = [];
  for (const f of walkTs(adaptersDir)) {
    const src = stripComments(fs.readFileSync(f, 'utf8'));
    if (/from\s+['"][^'"]*\/engine\//.test(src) || /from\s+['"]\.\.\/engine\//.test(src)) {
      offenders.push(path.relative(adaptersDir, f));
    }
  }
  say('adapters 没有 import engine', offenders.length === 0, offenders.join(', '));
}

// ════════════════════════════════════════════════════════════════════════════
// [2] V1：60 分钟持续有输出，不被停
// ════════════════════════════════════════════════════════════════════════════

async function sectionLongRun(): Promise<void> {
  console.log('\n[2] V1：持续输出 60 分钟的长任务正常完成');
  const clock = new FakeClock();
  // 每分钟吐一块正文，共 60 分钟
  const script: MockStep[] = [];
  for (let i = 0; i < 60; i += 1) {
    script.push({ wait: 60_000 }, { emit: text(`t=${i}`) });
  }
  script.push({ emit: { type: 'done' } as AgentEvent });

  const port = new MockPort({ script, sleep: fakeSleep(clock) });
  const run = supervise(port, openCtx('long'), input, {}, { clock });
  await settle();

  let stoppedEarly = false;
  for (let i = 0; i < 60 && !stoppedEarly; i += 1) {
    await clock.advance(60_000, 60_000);
    if (run.state() === 'failed' || run.state() === 'cancelled') stoppedEarly = true;
  }
  const out = await outcomeOf(run.done);

  say('60 分钟后没有被判死', !stoppedEarly);
  say('正常完成', out?.state === 'completed', out ? `${out.state}/${out.errorClass ?? '-'}` : 'no outcome');
  say('事件数覆盖整轮（≥ 60）', (out?.events ?? 0) >= 60, `events=${out?.events}`);
  say('没有 idle_timeout', out?.errorClass !== 'idle_timeout');
}

// ════════════════════════════════════════════════════════════════════════════
// [3] V3：审批等 30 分钟后答复，任务继续
// ════════════════════════════════════════════════════════════════════════════

async function sectionApproval(): Promise<void> {
  console.log('\n[3] V3：审批卡等 30 分钟后才答复，任务继续执行');
  const clock = new FakeClock();
  const script: MockStep[] = [
    { wait: 60_000 },
    { emit: text('before') },
    { permission: 'req-1', toolName: 'Bash' },
    { wait: 60_000 },
    { emit: text('after') },
    { emit: { type: 'done' } as AgentEvent },
  ];
  const port = new MockPort({ script, sleep: fakeSleep(clock) });
  const run = supervise(port, openCtx('perm'), input, {}, { clock });
  await settle();

  // 走到审批卡：2 分钟（1 分钟到正文，再过一会儿到 permission_request）
  await clock.advance(120_000, 1_000);
  say('进入 awaiting_permission', run.state() === 'awaiting_permission', `state=${run.state()}`);
  say('审批期间没有挂着的计时器（暂停计时）', clock.pending() === 0, `pending=${clock.pending()}`);

  // 人离开 30 分钟
  await clock.advance(30 * 60_000, 60_000);
  say('30 分钟后任务仍在等审批（没被误杀）', run.state() === 'awaiting_permission', `state=${run.state()}`);

  const answered = run.respondPermission('req-1', { behavior: 'allow' });
  say('答复命中待处理请求', answered);
  await settle();
  say('答复后恢复 running', run.state() === 'running', `state=${run.state()}`);

  await clock.advance(180_000, 60_000);
  const out = await outcomeOf(run.done);
  say('任务继续并正常完成', out?.state === 'completed', out ? `${out.state}/${out.errorClass ?? '-'}` : 'no outcome');
  say('端口确实收到了答复', port.replies.length === 1 && port.replies[0].decision.behavior === 'allow');

  // ── R-16：显式 permissionWaitMs 才启用审批等待超时（默认不限时契约在上面守住）──
  console.log('  ── R-16 审批等待超时 ──');
  {
    // 16-1 到期自动拒绝并中止：failed / permission_timeout，端口收到 deny(timeout)
    const c1 = new FakeClock();
    const p1 = new MockPort({
      script: [
        { wait: 60_000 },
        { emit: text('before') },
        { permission: 'req-t1', toolName: 'Bash' },
        { wait: 60_000 },
        { emit: text('after') },
        { emit: { type: 'done' } as AgentEvent },
      ],
      sleep: fakeSleep(c1),
    });
    const r1 = supervise(p1, openCtx('perm-timeout'), input, {}, { clock: c1, permissionWaitMs: 10 * 60_000 });
    await settle();
    await c1.advance(60_000, 1_000);
    say('R-16 进入 awaiting_permission', r1.state() === 'awaiting_permission', `state=${r1.state()}`);
    say('R-16 审批等待计时器已挂起', c1.pending() === 1, `pending=${c1.pending()}`);
    const entry1 = c1.now();
    await c1.advance(entry1 + 9 * 60_000 - c1.now(), 60_000);
    say(
      'R-16 9 分钟时仍在等审批（未到 10 分钟）',
      r1.state() === 'awaiting_permission' && c1.now() - entry1 === 9 * 60_000,
      `state=${r1.state()} elapsed=${Math.round((c1.now() - entry1) / 60000)}m`
    );
    await c1.advance(entry1 + 10 * 60_000 - c1.now(), 10_000);
    const o1 = await outcomeOf(r1.done);
    say('R-16 10 分钟整进入 failed', o1?.state === 'failed', o1 ? `${o1.state}/${o1.errorClass ?? '-'}` : 'no outcome');
    say('R-16 归类为 permission_timeout', o1?.errorClass === 'permission_timeout', `class=${o1?.errorClass}`);
    say(
      'R-16 文案带等待分钟数',
      /等待审批超过 10 分钟/.test(o1?.errorMessage ?? ''),
      o1?.errorMessage
    );
    const deny = p1.replies.find(x => x.requestId === 'req-t1')?.decision;
    say(
      'R-16 端口收到 deny + reasonCode=timeout',
      deny?.behavior === 'deny' && deny?.reasonCode === 'timeout',
      JSON.stringify(deny)
    );
    say('R-16 超时后端口已关闭（中止兜底生效）', p1.closes >= 1 && p1.cancels >= 1, `closes=${p1.closes} cancels=${p1.cancels}`);
  }
  {
    // 16-2 超时前答复：定时器被取消，任务继续完成
    const c2 = new FakeClock();
    const p2 = new MockPort({
      script: [
        { wait: 60_000 },
        { emit: text('before') },
        { permission: 'req-t2', toolName: 'Bash' },
        { wait: 60_000 },
        { emit: text('after') },
        { emit: { type: 'done' } as AgentEvent },
      ],
      sleep: fakeSleep(c2),
    });
    const r2 = supervise(p2, openCtx('perm-early'), input, {}, { clock: c2, permissionWaitMs: 10 * 60_000 });
    await settle();
    await c2.advance(120_000, 1_000);
    say('R-16(提前答复) 进入 awaiting_permission', r2.state() === 'awaiting_permission', `state=${r2.state()}`);
    await c2.advance(60_000, 10_000);
    const ok2 = r2.respondPermission('req-t2', { behavior: 'allow' });
    say('R-16(提前答复) 答复命中', ok2);
    await settle();
    say('R-16(提前答复) 答复后恢复 running', r2.state() === 'running', `state=${r2.state()}`);
    await c2.advance(12 * 60_000, 60_000);
    const o2 = await outcomeOf(r2.done);
    say(
      'R-16(提前答复) 越过等待窗口仍正常完成（定时器已取消）',
      o2?.state === 'completed',
      o2 ? `${o2.state}/${o2.errorClass ?? '-'}` : 'no outcome'
    );
  }
  {
    // 16-3 两次审批：答复后再次进入审批重新计时（不累计）
    const c3 = new FakeClock();
    const p3 = new MockPort({
      script: [
        { wait: 60_000 },
        { emit: text('a') },
        { permission: 'req-t3a', toolName: 'Bash' },
        { wait: 60_000 },
        { permission: 'req-t3b', toolName: 'Bash' },
        { emit: text('b') },
        { emit: { type: 'done' } as AgentEvent },
      ],
      sleep: fakeSleep(c3),
    });
    const r3 = supervise(p3, openCtx('perm-rearm'), input, {}, { clock: c3, permissionWaitMs: 10 * 60_000 });
    await settle();
    await c3.advance(120_000, 1_000);
    say('R-16(二次审批) 首次进入 awaiting_permission', r3.state() === 'awaiting_permission', `state=${r3.state()}`);
    // 第一次审批在 2 分钟时就答复（t=2min）；随后 1 分钟等待，第二次审批在 t=3min 进入
    const ok3a = r3.respondPermission('req-t3a', { behavior: 'allow' });
    say('R-16(二次审批) 首次答复命中', ok3a);
    await settle();
    await c3.advance(60_000, 10_000);
    say('R-16(二次审批) 再次进入 awaiting_permission', r3.state() === 'awaiting_permission', `state=${r3.state()}`);
    const t2 = c3.now();
    // 从第二次进入起已过 9 分钟：仍应在等（若按首次进入累计，早已在 10 分钟处超时）
    await c3.advance(9 * 60_000, 60_000);
    say(
      'R-16(二次审批) 第二次 9 分钟仍在等（重新计时，不累计）',
      r3.state() === 'awaiting_permission',
      `state=${r3.state()} elapsed=${Math.round((c3.now() - t2) / 60000)}m`
    );
    await c3.advance(60_000, 10_000);
    const o3 = await outcomeOf(r3.done);
    say(
      'R-16(二次审批) 第二次满 10 分钟超时',
      o3?.state === 'failed' && o3?.errorClass === 'permission_timeout',
      o3 ? `${o3.state}/${o3.errorClass ?? '-'}` : 'no outcome'
    );
    const denyB = p3.replies.find(x => x.requestId === 'req-t3b')?.decision;
    say(
      'R-16(二次审批) 第二条请求收到 deny(timeout)',
      denyB?.behavior === 'deny' && denyB?.reasonCode === 'timeout',
      JSON.stringify(denyB)
    );
  }
}

// ════════════════════════════════════════════════════════════════════════════
// [4] V12：真静默超空闲窗口
// ════════════════════════════════════════════════════════════════════════════

async function sectionIdle(): Promise<void> {
  console.log('\n[4] V12：真静默超过空闲窗口 → idle_timeout');
  const clock = new FakeClock();
  const script: MockStep[] = [{ wait: 60_000 }, { emit: text('once') }, { hang: true }];
  const port = new MockPort({ script, sleep: fakeSleep(clock) });
  const run = supervise(port, openCtx('idle'), input, {}, { clock, idleMs: 15 * 60_000 });
  await settle();

  // 先确认「还活着」：5 分钟不够触发 15 分钟空闲窗口
  await clock.advance(5 * 60_000, 60_000);
  say('5 分钟无输出仍在跑（窗口未到）', run.state() === 'running' || run.state() === 'starting', `state=${run.state()}`);

  await clock.advance(16 * 60_000, 60_000);
  const out = await outcomeOf(run.done);
  say('超过空闲窗口被判死', out?.state === 'failed', out ? `${out.state}/${out.errorClass ?? '-'}` : 'no outcome');
  say('归类为 idle_timeout', out?.errorClass === 'idle_timeout', `class=${out?.errorClass}`);
  say('文案带「没有活动」解释', /没有任何活动/.test(out?.errorMessage ?? ''), out?.errorMessage);
}

// ════════════════════════════════════════════════════════════════════════════
// [5] 预算 / 取消
// ════════════════════════════════════════════════════════════════════════════

async function sectionBudgetCancel(): Promise<void> {
  console.log('\n[5] 预算超限 → budget_exceeded；用户取消 → cancelled');

  // 5-1 预算
  {
    const clock = new FakeClock();
    const port = new MockPort({ script: [{ hang: true }], sleep: fakeSleep(clock) });
    const run = supervise(port, openCtx('budget'), input, {}, { clock, budgetMs: 5 * 60_000 });
    await settle();
    await clock.advance(6 * 60_000, 60_000);
    const out = await outcomeOf(run.done);
    say('预算到点判死', out?.state === 'failed', out ? `${out.state}/${out.errorClass ?? '-'}` : 'no outcome');
    say('归类为 budget_exceeded', out?.errorClass === 'budget_exceeded', `class=${out?.errorClass}`);
  }

  // 5-2 不传预算 = 不限总时长（只有空闲兜底）
  {
    const clock = new FakeClock();
    const script: MockStep[] = [];
    for (let i = 0; i < 90; i += 1) script.push({ wait: 60_000 }, { emit: text(`t=${i}`) });
    script.push({ emit: { type: 'done' } as AgentEvent });
    const port = new MockPort({ script, sleep: fakeSleep(clock) });
    const run = supervise(port, openCtx('nobudget'), input, {}, { clock });
    await settle();
    await clock.advance(90 * 60_000, 60_000);
    const out = await outcomeOf(run.done);
    say('不传预算时 90 分钟也不被总时长停掉', out?.state === 'completed', out ? `${out.state}/${out.errorClass ?? '-'}` : 'no outcome');
  }

  // 5-3 取消
  {
    const clock = new FakeClock();
    const port = new MockPort({ script: [{ hang: true }], sleep: fakeSleep(clock) });
    const run = supervise(port, openCtx('cancel'), input, {}, { clock });
    await settle();
    await clock.advance(60_000, 60_000);
    run.cancel();
    const out = await outcomeOf(run.done);
    say('取消后判定为 cancelled', out?.state === 'cancelled', out ? `${out.state}/${out.errorClass ?? '-'}` : 'no outcome');
    say('取消不是 failed（不产生错误归类）', out?.errorClass === undefined, `class=${out?.errorClass}`);
    say('端口收到 cancel', port.cancels >= 1, `cancels=${port.cancels}`);
  }
}

// ════════════════════════════════════════════════════════════════════════════
// [6] V9：网络错误重试 / 已有产出不重试
// ════════════════════════════════════════════════════════════════════════════

async function sectionRetry(): Promise<void> {
  console.log('\n[6] V9：网络错误重试 n 次后成功；已有实际产出后不再重试');

  // 6-1 前两次 ECONNRESET，第三次成功
  {
    const clock = new FakeClock();
    const port = new MockPort({
      script: (attempt: number): MockStep[] =>
        attempt < 3
          ? [{ fail: 'ECONNRESET: socket hang up', mode: 'event' }]
          : [{ emit: text('ok') }, { emit: { type: 'done' } as AgentEvent }],
      sleep: fakeSleep(clock),
    });
    const states: string[] = [];
    const run = supervise(
      port,
      openCtx('retry'),
      input,
      { onState: s => states.push(s) },
      { clock, retryMax: 2, retryBaseMs: 1_000 }
    );
    await settle();
    // 每次退避 1s / 2s，推进 30 秒足够跑完
    await clock.advance(30_000, 1_000);
    const out = await outcomeOf(run.done);
    say('重试后成功', out?.state === 'completed', out ? `${out.state}/${out.errorClass ?? '-'}` : 'no outcome');
    say('共尝试 3 次（首次 + 2 次重试）', out?.attempts === 3, `attempts=${out?.attempts}`);
    say('每次重试都重新 open（带 resumeToken 接回）', port.opens === 3, `opens=${port.opens}`);
    say('退避期间上报了「正在重连」', states.length > 0);
  }

  // 6-2 已经有实际正文产出 → 不再重试
  {
    const clock = new FakeClock();
    const port = new MockPort({
      script: [{ emit: text('半句话') }, { fail: 'ECONNRESET: socket hang up', mode: 'event' }],
      sleep: fakeSleep(clock),
    });
    const run = supervise(port, openCtx('retry-out'), input, {}, { clock, retryMax: 3, retryBaseMs: 1_000 });
    await settle();
    await clock.advance(30_000, 1_000);
    const out = await outcomeOf(run.done);
    say('已有产出后不重试（直接 failed）', out?.state === 'failed', out ? `${out.state}/${out.errorClass ?? '-'}` : 'no outcome');
    say('只尝试 1 次', out?.attempts === 1, `attempts=${out?.attempts}`);
    say('错误归类保留为 network', out?.errorClass === 'network', `class=${out?.errorClass}`);
  }

  // 6-3 端口担保可重试（PortError.retryable）——即使已有产出也重试
  {
    const clock = new FakeClock();
    const port = new MockPort({
      script: (attempt: number): MockStep[] =>
        attempt === 1
          ? [{ emit: text('半句话') }, { fail: '会话已失效，可安全重来', mode: 'throw', retryable: true }]
          : [{ emit: text('ok') }, { emit: { type: 'done' } as AgentEvent }],
      sleep: fakeSleep(clock),
    });
    const run = supervise(port, openCtx('retry-port'), input, {}, { clock, retryMax: 2, retryBaseMs: 1_000 });
    await settle();
    await clock.advance(30_000, 1_000);
    const out = await outcomeOf(run.done);
    say('端口担保可重试时，已有产出也重试', out?.state === 'completed' && out?.attempts === 2, `state=${out?.state} attempts=${out?.attempts}`);
  }

  // 6-4 启动看门狗：首轮只有 init、没有任何实质事件 → startup_timeout → 换新进程重试成功
  {
    const clock = new FakeClock();
    const port = new MockPort({
      startupStallMs: 45_000,
      script: (attempt: number): MockStep[] =>
        attempt === 1
          ? [{ hang: true }]
          : [{ emit: text('ok') }, { emit: { type: 'done' } as AgentEvent }],
      sleep: fakeSleep(clock),
    });
    const states: string[] = [];
    const run = supervise(
      port,
      openCtx('stall'),
      input,
      { onState: (s, d) => states.push(`${s}${d.errorClass ? ':' + d.errorClass : ''}`) },
      { clock, retryMax: 2, retryBaseMs: 1_000 }
    );
    await settle();
    await clock.advance(60_000, 1_000);
    const out = await outcomeOf(run.done);
    say(
      '启动看门狗：无实质事件 → 换新进程重试后成功',
      out?.state === 'completed' && out?.attempts === 2,
      `state=${out?.state} attempts=${out?.attempts}`
    );
    say('首轮按 startup_timeout 归因并上报', states.some(s => s.includes('startup_timeout')), states.join(','));
    say('被卡的会话已关闭（不留孤儿进程）', port.closes >= 1, `closes=${port.closes}`);
  }

  // 6-5 启动看门狗不误伤：已收到实质事件（raw 旁路）后撤防，模型排队多久都不重试
  {
    const clock = new FakeClock();
    const port = new MockPort({
      script: [
        { emit: { type: 'raw', channel: 'sdk:system/status', payload: {} } as AgentEvent },
        { wait: 120_000 },
        { emit: text('ok') },
        { emit: { type: 'done' } as AgentEvent },
      ],
      sleep: fakeSleep(clock),
    });
    const run = supervise(
      port,
      openCtx('stall-ok'),
      input,
      {},
      { clock, retryMax: 2, retryBaseMs: 1_000, startupStallMs: 45_000 }
    );
    await settle();
    await clock.advance(200_000, 1_000);
    const out = await outcomeOf(run.done);
    say(
      '已有实质事件后看门狗撤防（模型排队不误杀）',
      out?.state === 'completed' && out?.attempts === 1,
      `state=${out?.state} attempts=${out?.attempts}`
    );
  }
}

// ════════════════════════════════════════════════════════════════════════════
// [7] 订阅：回放 + 退订不中止
// ════════════════════════════════════════════════════════════════════════════

async function sectionSubscribe(): Promise<void> {
  console.log('\n[7] 订阅：先回放库里的事件，退订不中止任务');
  const clock = new FakeClock();
  const { store } = makeStore();
  const service = new RunService(store, { clock, idleMs: 15 * 60_000 });

  const script: MockStep[] = [
    { wait: 60_000 },
    { emit: text('e1') },
    { wait: 60_000 },
    { emit: text('e2') },
    { wait: 60_000 },
    { emit: text('e3') },
    { emit: { type: 'done' } as AgentEvent },
  ];
  const port = new MockPort({ script, sleep: fakeSleep(clock) });
  const { runId, done } = service.start({
    sessionId: 's-sub',
    agentId: 'mock',
    port,
    open: openCtx('s-sub'),
    input,
  });
  await settle();
  await clock.advance(60_000, 60_000); // 到 e1
  await settle();

  const row1 = service.get(runId);
  say('run 已落库（engine=v2）', !!row1 && row1.state !== 'failed', `state=${row1?.state} seq=${row1?.lastEventSeq}`);

  // 从 0 订阅：必须把 e1（seq=1）回放出来
  const seen: number[] = [];
  const unsubscribe = service.subscribe(runId, 0, msg => {
    if (msg.kind === 'event') seen.push(msg.seq);
  });
  say('订阅能回放已落库事件', seen.length >= 1 && seen[0] === 1, `seqs=${seen.join(',')}`);
  say('订阅后登记为 1 个监听者', service.listenerCount(runId) === 1, `listeners=${service.listenerCount(runId)}`);

  // R-12：回放期写失败的订阅者（返回 false）不得留在 listeners 里（否则死订阅残留）
  service.subscribe(runId, 0, () => false);
  say(
    'R-12：回放期写失败的订阅不留死订阅',
    service.listenerCount(runId) === 1,
    `listeners=${service.listenerCount(runId)}`
  );

  // R-12：回放后实时到达的事件与回放不重复、按序（此刻库里有 seq 1..2，推进 60s 后新增 seq 3）
  const replayCount = seen.length;
  await clock.advance(60_000, 60_000); // 到 e2
  await settle();
  const strictlyAscending = seen.every((s, i) => i === 0 || s > seen[i - 1]);
  say(
    'R-12：回放 + 实时恰好一次且升序',
    strictlyAscending && seen.length === replayCount + 1 && seen[seen.length - 1] === replayCount + 1,
    `seqs=${seen.join(',')} replay=${replayCount}`
  );

  const before = seen.length;
  unsubscribe();
  say('退订后监听者清零', service.listenerCount(runId) === 0, `listeners=${service.listenerCount(runId)}`);

  // 退订之后任务必须照常跑完（旧实现里断开=开始倒计时）
  await clock.advance(300_000, 60_000);
  const out = await outcomeOf(done);
  say('退订不影响任务（跑完了）', out?.state === 'completed', out ? `${out.state}/${out.errorClass ?? '-'}` : 'no outcome');
  say('退订后没有再收到事件', seen.length === before, `before=${before} after=${seen.length}`);

  // after 续订（终态）：只补 seq > N、带终态 state、不留监听者
  const tail: number[] = [];
  let terminalState = '';
  service.subscribe(runId, 2, msg => {
    if (msg.kind === 'event') tail.push(msg.seq);
    else terminalState = msg.state;
  })();
  say('after=N 只补 N 之后的事件', tail.every(s => s > 2), `seqs=${tail.join(',')}`);
  say('事件序号连续递增', tail.length === 0 || tail[0] === 3, `first=${tail[0]}`);
  say(
    '终态 run 订阅收到终态 state 且不留监听者',
    terminalState === 'completed' && service.listenerCount(runId) === 0,
    `state=${terminalState} listeners=${service.listenerCount(runId)}`
  );
}

// ════════════════════════════════════════════════════════════════════════════
// [8] KeyedMutex
// ════════════════════════════════════════════════════════════════════════════

async function sectionMutex(): Promise<void> {
  console.log('\n[8] ProcessHost：KeyedMutex 按顺序串行 + 不同 key 并发');
  const order: string[] = [];
  const m = new KeyedMutex();

  const job = (tag: string, holdMs: number) => async () => {
    const release = await m.acquire('k');
    order.push(`${tag}-start`);
    await runDelay(holdMs);
    order.push(`${tag}-end`);
    release();
  };

  await Promise.all([job('a', 30)(), job('b', 5)(), job('c', 1)()]);
  say('同 key 严格串行（a→b→c）', order.join(',') === 'a-start,a-end,b-start,b-end,c-start,c-end', order.join(','));

  // 不同 key 不应互相阻塞
  const m2 = new KeyedMutex();
  const r1 = await m2.acquire('x');
  const t0 = Date.now();
  const r2 = await m2.acquire('y');
  say('不同 key 不互相阻塞', Date.now() - t0 < 200, `${Date.now() - t0}ms`);
  r1();
  r2();

  // 占用中 → 探测只能只读
  const host = new ProcessHost();
  const key = dataRootKey('workbuddy', 'C:\\Users\\x\\.workbuddy-ai');
  const release = await host.locks.acquire(key);
  say('数据根占用时探测降级为只读', host.probeMode(key) === 'readonly');
  release();
  say('释放后恢复完整探测', host.probeMode(key) === 'full');
  say('同一数据根（大小写不同）归并到同一 key', dataRootKey('a', 'C:\\A\\b') === dataRootKey('b', 'c:\\a\\B'));
}

// ════════════════════════════════════════════════════════════════════════════
// [9] 路由：台账 / SSE 回放 / 停止 / 审批
// ════════════════════════════════════════════════════════════════════════════

async function sectionRoutes(): Promise<void> {
  console.log('\n[9] 路由：/api/v2/runs/*（台账、SSE 回放、停止、审批、断开只退订）');
  const clock = new FakeClock();
  const { store } = makeStore();
  const service = new RunService(store, { clock, idleMs: 15 * 60_000 });

  const app = express();
  app.use(express.json());
  const { registerEngineRoutes } = await import('../server/engine/routes.js');
  registerEngineRoutes(app, { service });
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>(r => server.once('listening', () => r()));
  const port = (server.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}`;

  try {
    // 9-1 不存在的 run → 404
    const r404 = await fetch(`${base}/api/v2/runs/nope`);
    say('不存在的 run 返回 404', r404.status === 404, `status=${r404.status}`);

    // 起一个会跑完的 run
    const script: MockStep[] = [
      { wait: 60_000 },
      { emit: text('a') },
      { emit: text('b') },
      { emit: { type: 'done' } as AgentEvent },
    ];
    const portA = new MockPort({ script, sleep: fakeSleep(clock) });
    const started = service.start({ sessionId: 's-r', agentId: 'mock', port: portA, open: openCtx('s-r'), input });
    await settle();
    await clock.advance(120_000, 60_000);
    await outcomeOf(started.done);

    // 9-2 台账
    const r1 = await fetch(`${base}/api/v2/runs/${started.runId}`);
    const j1 = (await r1.json()) as { run?: { state?: string; lastEventSeq?: number } };
    say('台账返回 200 且状态已终态', r1.status === 200 && j1.run?.state === 'completed', `status=${r1.status} state=${j1.run?.state}`);
    say('台账带事件序号', (j1.run?.lastEventSeq ?? 0) >= 2, `seq=${j1.run?.lastEventSeq}`);

    // 9-3 SSE 回放（已结束的 run：回放完要 end）
    const sse = await fetch(`${base}/api/v2/runs/${started.runId}/stream?after=0`);
    const body = await sse.text();
    const dataLines = body.split('\n').filter(l => l.startsWith('data: '));
    say('SSE 返回 text/event-stream', (sse.headers.get('content-type') ?? '').includes('text/event-stream'), sse.headers.get('content-type') ?? '');
    say('SSE 回放了库里的事件', dataLines.length >= 3, `frames=${dataLines.length}`);
    say('终态 run 的回放以 end 帧收口', body.includes('event: end'), body.slice(-40).replace(/\n/g, '\\n'));
    say('回放帧按 seq 递增', (() => {
      const seqs = dataLines
        .map(l => { try { return (JSON.parse(l.slice(6)) as { seq?: number }).seq; } catch { return undefined; } })
        .filter((s): s is number => typeof s === 'number');
      return seqs.every((s, i) => i === 0 || s > seqs[i - 1]);
    })());

    // 9-4 after=N 只补后面的事件
    const sse2 = await fetch(`${base}/api/v2/runs/${started.runId}/stream?after=2`);
    const body2 = await sse2.text();
    const seqs2 = body2
      .split('\n')
      .filter(l => l.startsWith('data: '))
      .map(l => { try { return (JSON.parse(l.slice(6)) as { seq?: number }).seq; } catch { return undefined; } })
      .filter((s): s is number => typeof s === 'number');
    say('after=N 不重放更早的事件', seqs2.every(s => s > 2), `seqs=${seqs2.join(',')}`);

    // 9-5 停止一个已结束的 run：不是错误，如实说明
    const rc = await fetch(`${base}/api/v2/runs/${started.runId}/cancel`, { method: 'POST' });
    const jc = (await rc.json()) as { cancelled?: boolean; reason?: string };
    say('停止已结束的 run 返回 200 且 cancelled=false', rc.status === 200 && jc.cancelled === false, `status=${rc.status} body=${JSON.stringify(jc)}`);

    // 9-6 审批：非法 body → 400；没有待处理请求 → 409
    const rBad = await fetch(`${base}/api/v2/runs/${started.runId}/permission`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ requestId: 'x', decision: { behavior: 'maybe' } }),
    });
    say('非法 decision 返回 400（不静默纠正）', rBad.status === 400, `status=${rBad.status}`);
    const rNo = await fetch(`${base}/api/v2/runs/${started.runId}/permission`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ requestId: 'nope', decision: { behavior: 'allow' } }),
    });
    say('没有待处理请求返回 409', rNo.status === 409, `status=${rNo.status}`);

    // 9-7 断开只退订，不中止任务
    const portB = new MockPort({ script: [{ hang: true }], sleep: fakeSleep(clock) });
    const live = service.start({ sessionId: 's-live', agentId: 'mock', port: portB, open: openCtx('s-live'), input });
    await settle();
    await clock.advance(60_000, 60_000);

    const liveRes = await fetch(`${base}/api/v2/runs/${live.runId}/stream?after=0`);
    const reader = liveRes.body!.getReader();
    await reader.read(); // 至少收到一帧
    say('运行中的 run 订阅后登记监听者', service.listenerCount(live.runId) === 1, `listeners=${service.listenerCount(live.runId)}`);
    await reader.cancel();
    await new Promise<void>(r => setTimeout(r, 200));
    say('客户端断开后监听者清零', service.listenerCount(live.runId) === 0, `listeners=${service.listenerCount(live.runId)}`);
    say('客户端断开不中止任务（仍活着）', service.isLive(live.runId), `live=${service.isLive(live.runId)}`);

    // 收尾：真的停掉它
    const rc2 = await fetch(`${base}/api/v2/runs/${live.runId}/cancel`, { method: 'POST' });
    const jc2 = (await rc2.json()) as { cancelled?: boolean };
    say('运行中的 run 可以停下', rc2.status === 200 && jc2.cancelled === true, `status=${rc2.status} body=${JSON.stringify(jc2)}`);
    const outLive = await outcomeOf(live.done);
    say('停下后进入 cancelled', outLive?.state === 'cancelled', `${outLive?.state}`);
  } finally {
    await new Promise<void>(r => server.close(() => r()));
  }
}

// ════════════════════════════════════════════════════════════════════════════
// [11] AcpPort：ACP 通道（假 ACP 服务端）
// ════════════════════════════════════════════════════════════════════════════

function readJsonl(file: string): Array<Record<string, unknown>> {
  try {
    return fs
      .readFileSync(file, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map(l => JSON.parse(l) as Record<string, unknown>);
  } catch {
    return [];
  }
}

async function sectionAcpPort(): Promise<void> {
  console.log('\n[11] AcpPort：ACP 通道（假 ACP 服务端，不碰真 CLI）');
  const fake = path.resolve(process.cwd(), 'scripts/fixtures/fake-acp-agent.mjs');
  if (!fs.existsSync(fake)) {
    say('假 ACP 服务端存在', false, fake);
    return;
  }
  // 动态 import：ports/acp.ts → permission-grants.ts → db.ts 会打开数据库。
  // 必须等 OPC_DATA_DIR 指到临时目录之后再加载（main() 开头已设置）。
  const { AcpPort } = await import('../server/engine/ports/acp.js');
  const { spawn } = await import('node:child_process');
  type Def = Parameters<typeof AcpPort>[0] extends never ? never : import('../server/agents/definitions.js').AgentDefinition;

  const fakeDef = (): Def =>
    ({
      descriptor: { id: 'fake-acp', name: 'Fake ACP', kind: 'acp', command: 'fake-acp' },
    }) as unknown as Def;

  const mkDir = (): string => fs.mkdtempSync(path.join(process.cwd(), '.tmp', 'acp-'));
  const makePort = (dir: string, env: Record<string, string> = {}, opts: Record<string, unknown> = {}) =>
    new AcpPort(fakeDef(), {
      ...opts,
      spawnChild: () =>
        spawn(process.execPath, [fake], {
          stdio: ['pipe', 'pipe', 'pipe'],
          env: { ...process.env, FAKE_ACP_DIR: dir, ...env },
        }),
    });
  const requests = (dir: string) => readJsonl(path.join(dir, 'requests.jsonl'));
  const methods = (dir: string) => requests(dir).filter(r => typeof r.method === 'string' && r.id !== undefined).map(r => String(r.method));
  const drain = async (iter: AsyncIterable<AgentEvent>, limit = 50): Promise<AgentEvent[]> => {
    const out: AgentEvent[] = [];
    for await (const ev of iter) {
      out.push(ev);
      if (out.length > limit) break;
    }
    return out;
  };

  // 11-1 能力：握手前一律 false，握手后按 agentCapabilities 报告
  {
    const dir = mkDir();
    const port = makePort(dir);
    const before = port.capabilities();
    say('握手前不猜能力（loadSession/images/resources 全 false）',
      before.loadSession === false && before.images === false && before.resources === false);
    say('ACP 声明不支持「追加系统提示」（没有这个通道）', before.appendSystemPrompt === false);
    say('审批是可交互的', before.approval === 'interactive');

    const session = await port.open({ sessionId: 's-acp-1', cwd: process.cwd() });
    const after = port.capabilities();
    say('握手后按 Agent 声明报告（loadSession/image/resources）',
      after.loadSession && after.images && after.resources,
      `load=${after.loadSession} img=${after.images} res=${after.resources}`);
    say('新建会话走 session/new', methods(dir).includes('session/new'), methods(dir).join(','));
    say('resumeToken 就是 ACP 的 sessionId', session.resumeToken() === 'fake-sess-1', String(session.resumeToken()));
    await session.close();
    await port.waitForExit();
    say('close() 后子进程真的退出', true);
  }

  // 11-2 续接：支持 loadSession 时走 session/load，不再新建
  {
    const dir = mkDir();
    const port = makePort(dir);
    const session = await port.open({ sessionId: 's-acp-2', cwd: process.cwd(), resumeToken: 'prev-sess' });
    const ms = methods(dir);
    say('带 resumeToken 时走 session/load', ms.includes('session/load'), ms.join(','));
    say('接回后不再 session/new', !ms.includes('session/new'), ms.join(','));
    say('resumeToken 保持为原会话', session.resumeToken() === 'prev-sess', String(session.resumeToken()));
    await session.close();
    await port.waitForExit();
  }

  // 11-3 接不回就退回新建（不假装接上了）
  {
    const dir = mkDir();
    const port = makePort(dir, { FAKE_ACP_LOAD_FAIL: '1' });
    const session = await port.open({ sessionId: 's-acp-3', cwd: process.cwd(), resumeToken: 'gone' });
    const ms = methods(dir);
    say('session/load 失败后退回 session/new', ms.includes('session/load') && ms.includes('session/new'), ms.join(','));
    say('退回后用的是新会话 id', session.resumeToken() === 'fake-sess-1', String(session.resumeToken()));
    await session.close();
    await port.waitForExit();
  }

  // 11-4 不支持 loadSession 的 Agent：不发 session/load
  {
    const dir = mkDir();
    const port = makePort(dir, { FAKE_ACP_CAPS: 'minimal' });
    const session = await port.open({ sessionId: 's-acp-4', cwd: process.cwd(), resumeToken: 'prev' });
    const ms = methods(dir);
    say('未声明 loadSession 时不发 session/load', !ms.includes('session/load'), ms.join(','));
    say('能力声明如实为 false', port.capabilities().loadSession === false);
    await session.close();
    await port.waitForExit();
  }

  // 11-5 事件映射：session/update → text，prompt 结束 → done
  {
    const dir = mkDir();
    const port = makePort(dir);
    const session = await port.open({ sessionId: 's-acp-5', cwd: process.cwd() });
    const ac = new AbortController();
    const events = await drain(session.send([{ type: 'text', text: 'hi' }], ac.signal));
    const types = events.map(e => e.type);
    const text = events.find(e => e.type === 'text') as { content?: string } | undefined;
    say('收到 text 事件（mapUpdate 翻译了 session/update）', text?.content === 'hello from fake acp', text?.content);
    say('收到 done 事件', types.includes('done'), types.join(','));
    say('没有 error 事件', !types.includes('error'), types.join(','));
    await session.close();
    await port.waitForExit();
  }

  // 11-6 审批往返：permission_request → 答复 → 继续
  {
    const dir = mkDir();
    const port = makePort(dir, { FAKE_ACP_PERMISSION: '1' });
    const session = await port.open({ sessionId: 's-acp-6', cwd: process.cwd() });
    const ac = new AbortController();
    const iter = session.send([{ type: 'text', text: 'go' }], ac.signal)[Symbol.asyncIterator]();
    const seen: AgentEvent[] = [];
    let perm: { requestId: string; toolName?: string } | null = null;
    for (let i = 0; i < 10; i += 1) {
      const step = await iter.next();
      if (step.done) break;
      seen.push(step.value);
      if (step.value.type === 'permission_request') {
        perm = step.value as { requestId: string; toolName?: string };
        break;
      }
    }
    say('收到 permission_request', !!perm, `tool=${perm?.toolName}`);
    say('审批事件带工具名（Bash）', perm?.toolName === 'Bash', String(perm?.toolName));

    const ok = perm ? session.respondPermission(perm.requestId, { behavior: 'allow' }) : false;
    say('答复命中待处理请求', ok);
    for (;;) {
      const step = await iter.next();
      if (step.done) break;
      seen.push(step.value);
      if (seen.length > 30) break;
    }
    const types = seen.map(e => e.type);
    say('答复后本轮正常收尾（done）', types.includes('done'), types.join(','));
    const reply = requests(dir).find(r => r.id === 900 && r.result);
    const outcome = (reply?.result as { outcome?: { outcome?: string; optionId?: string } })?.outcome;
    say('回给 ACP 的是「选中 allow 那一档」', outcome?.outcome === 'selected' && outcome?.optionId === 'opt-allow', JSON.stringify(outcome));
    await session.close();
    await port.waitForExit();
  }

  // 11-7 场景白名单：不满足直接拒绝，不弹卡
  {
    const dir = mkDir();
    const port = makePort(dir, { FAKE_ACP_PERMISSION: '1' }, { allowTools: [] });
    const session = await port.open({ sessionId: 's-acp-7', cwd: process.cwd() });
    const ac = new AbortController();
    const events = await drain(session.send([{ type: 'text', text: 'go' }], ac.signal));
    say('白名单为空时不产生 permission_request', !events.some(e => e.type === 'permission_request'), events.map(e => e.type).join(','));
    const reply = requests(dir).find(r => r.id === 900 && r.result);
    const outcome = (reply?.result as { outcome?: { outcome?: string; optionId?: string } })?.outcome;
    say('直接回了拒绝档（opt-deny）', outcome?.optionId === 'opt-deny', JSON.stringify(outcome));
    await session.close();
    await port.waitForExit();
  }

  // 11-8 多模态：按 promptCapabilities 决定发块还是降级
  {
    const dirFull = mkDir();
    const portFull = makePort(dirFull);
    const s1 = await portFull.open({ sessionId: 's-acp-8a', cwd: process.cwd() });
    await drain(s1.send([
      { type: 'text', text: '看图' },
      { type: 'image', mimeType: 'image/png', data: 'AAA' },
      { type: 'resource', uri: 'file:///a.txt', text: 'R' },
    ], new AbortController().signal));
    const promptFull = (requests(dirFull).find(r => r.method === 'session/prompt')?.params as { prompt?: Array<{ type?: string }> })?.prompt ?? [];
    say('声明支持时图片作为 image 块送达', promptFull.some(b => b.type === 'image'), promptFull.map(b => b.type).join(','));
    say('声明支持时资源作为 resource 块送达', promptFull.some(b => b.type === 'resource'), promptFull.map(b => b.type).join(','));
    await s1.close();
    await portFull.waitForExit();

    const dirMin = mkDir();
    const portMin = makePort(dirMin, { FAKE_ACP_CAPS: 'minimal' });
    const s2 = await portMin.open({ sessionId: 's-acp-8b', cwd: process.cwd() });
    await drain(s2.send([
      { type: 'text', text: '看图' },
      { type: 'image', mimeType: 'image/png', data: 'AAA' },
    ], new AbortController().signal));
    const promptMin = (requests(dirMin).find(r => r.method === 'session/prompt')?.params as { prompt?: Array<{ type?: string; text?: string }> })?.prompt ?? [];
    say('未声明 image 时降级成一行说明（不丢块、不整轮失败）',
      !promptMin.some(b => b.type === 'image') && promptMin.some(b => String(b.text ?? '').includes('图片已省略')),
      promptMin.map(b => b.type).join(','));
    await s2.close();
    await portMin.waitForExit();
  }

  // 11-9 系统追加只注入一次
  {
    const dir = mkDir();
    const port = makePort(dir);
    const session = await port.open({ sessionId: 's-acp-9', cwd: process.cwd(), systemAppend: 'SYS-APPEND' });
    await drain(session.send([{ type: 'text', text: 'first' }], new AbortController().signal));
    await drain(session.send([{ type: 'text', text: 'second' }], new AbortController().signal));
    const prompts = requests(dir)
      .filter(r => r.method === 'session/prompt')
      .map(r => ((r.params as { prompt?: Array<{ type?: string; text?: string }> }).prompt ?? []));
    say('第一轮带系统追加', prompts[0]?.[0]?.text === 'SYS-APPEND', JSON.stringify(prompts[0]?.[0]));
    say('第二轮不再重复注入（不每轮污染上下文）',
      prompts.length >= 2 && !prompts[1]?.some(b => String(b.text ?? '').includes('SYS-APPEND')),
      JSON.stringify(prompts[1]?.[0]));
    await session.close();
    await port.waitForExit();
  }

  // 11-10 中止：signal 触发 → 发 session/cancel
  {
    const dir = mkDir();
    // prompt 永不回包：否则假服务端秒回，abort 根本来不及插进去
    const port = makePort(dir, { FAKE_ACP_HANG_PROMPT: '1' });
    const session = await port.open({ sessionId: 's-acp-10', cwd: process.cwd() });
    const ac = new AbortController();
    const iter = session.send([{ type: 'text', text: 'go' }], ac.signal)[Symbol.asyncIterator]();
    await iter.next(); // 至少拿到一条
    ac.abort();
    for (let i = 0; i < 10; i += 1) {
      const step = await iter.next();
      if (step.done) break;
    }
    // 通知是写进子进程 stdin 的，落盘要过一根管道：给夹具一点真实时间
    await runDelay(300);
    const notified = requests(dir).some(r => r.method === 'session/cancel');
    say('中止后向 ACP 发了 session/cancel', notified, requests(dir).map(r => String(r.method ?? 'resp')).join(','));
    await session.close();
    await port.waitForExit();
  }

  // 11-11 端到端：supervise + 真子进程 + runs 表落 resume_token
  {
    const dir = mkDir();
    const { store } = makeStore();
    const service = new RunService(store, { idleMs: 60_000 });
    const port = makePort(dir);
    const started = service.start({
      sessionId: 's-acp-e2e',
      agentId: 'fake-acp',
      port,
      open: { sessionId: 's-acp-e2e', cwd: process.cwd() },
      input: [{ type: 'text', text: 'hello' }],
    });
    const out = await outcomeOf(started.done, 20_000);
    say('端到端跑完（supervise 包住真子进程）', out?.state === 'completed', `${out?.state}/${out?.errorClass ?? '-'}`);
    const row = store.get(started.runId);
    say('resume_token 落库（下次能 session/load 接回）', row?.resumeToken === 'fake-sess-1', String(row?.resumeToken));
    say('事件已落库可回放', (row?.lastEventSeq ?? 0) >= 2, `seq=${row?.lastEventSeq}`);
    const replayed: number[] = [];
    service.subscribe(started.runId, 0, m => {
      if (m.kind === 'event') replayed.push(m.seq);
    })();
    say('订阅能从库回放整轮事件', replayed.length >= 2, `n=${replayed.length}`);
    await port.waitForExit();
  }

  // 11-12 带 provider 的模型路由：现场发现的路由要经归属闸后显式下发（P5）
  {
    const dir = mkDir();
    const port = makePort(dir, { FAKE_ACP_CONFIG_MODELS: '1' });
    const route = {
      modelId: 'deepseek-v4-flash',
      providerId: 'sensenova',
      origin: 'user',
    } as import('../../shared/model-route.js').ModelRoute;
    const session = await port.open({ sessionId: 's-acp-route', cwd: process.cwd(), modelRoute: route });
    const setCalls = requests(dir).filter(r => r.method === 'session/set_config_option');
    say('provider 路由触发 session/set_config_option', setCalls.length === 1, `n=${setCalls.length}`);
    say('下发的 configId 是 model', setCalls[0]?.params?.configId === 'model', JSON.stringify(setCalls[0]?.params ?? {}));
    say('下发的值是 ["provider","model"] 原文',
      setCalls[0]?.params?.value === JSON.stringify(['sensenova', 'deepseek-v4-flash']),
      String(setCalls[0]?.params?.value));
    await session.close();
    await port.waitForExit();

    // 归属闸：不认的 provider 必须报错（不能静默用默认模型回「成功」）
    const dir2 = mkDir();
    const port2 = makePort(dir2, { FAKE_ACP_CONFIG_MODELS: '1' });
    const unknown = {
      modelId: 'secret-model', providerId: 'not-discovered', origin: 'user',
    } as import('../../shared/model-route.js').ModelRoute;
    let rejected = false;
    try {
      await port2.open({ sessionId: 's-acp-badroute', cwd: process.cwd(), modelRoute: unknown });
    } catch {
      rejected = true;
    }
    say('不认的 provider 路由被归属闸拒绝', rejected);
    await port2.waitForExit();
  }
}

// ════════════════════════════════════════════════════════════════════════════
// [12] CodexAppServerPort：Codex 走 app-server（假服务端，不碰真 codex）
// ════════════════════════════════════════════════════════════════════════════

/**
 * 为什么用假服务端而不是真 `codex app-server`：
 *   · 真机要 OpenAI 凭据与额度（实测本机账号已触达用量上限，turn 直接 failed）；
 *   · 「审批往返」「turn/interrupt」「willRetry」这些分支在真机上无法稳定复现。
 * 假服务端的线格式与真实服务逐条对齐（JSONL、响应只有 id/result、无 jsonrpc
 * 字段），字段名全部来自 `codex app-server generate-ts` 的生成物。
 */
async function sectionCodexPort(): Promise<void> {
  console.log('\n[12] CodexAppServerPort：Codex app-server 通道（假服务端）');
  const fake = path.resolve(process.cwd(), 'scripts/fixtures/fake-codex-appserver.mjs');
  if (!fs.existsSync(fake)) {
    say('假 Codex app-server 存在', false, fake);
    return;
  }
  const { CodexAppServerPort } = await import('../server/engine/ports/codex-appserver.js');
  const { spawn } = await import('node:child_process');
  type Def = import('../server/agents/definitions.js').AgentDefinition;

  const fakeDef = (): Def =>
    ({
      descriptor: { id: 'codex', name: 'Codex', kind: 'sdk', command: 'codex' },
      sdk: { provider: 'codex' },
    }) as unknown as Def;

  // 刻意不落 .tmp/：那里膨胀后会让项目内 Edit/Write 报 ModifyBackup 超时
  const mkDir = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'codex-fake-'));
  const makePort = (dir: string, env: Record<string, string> = {}, opts: Record<string, unknown> = {}) =>
    new CodexAppServerPort(fakeDef(), {
      ...opts,
      spawnChild: () =>
        spawn(process.execPath, [fake], {
          stdio: ['pipe', 'pipe', 'pipe'],
          env: { ...process.env, FAKE_CODEX_DIR: dir, ...env },
        }),
    });
  const requests = (dir: string) => readJsonl(path.join(dir, 'requests.jsonl'));
  const methods = (dir: string) =>
    requests(dir)
      .filter(r => typeof r.method === 'string' && r.id !== undefined)
      .map(r => String(r.method));
  const drain = async (iter: AsyncIterable<AgentEvent>, limit = 80): Promise<AgentEvent[]> => {
    const out: AgentEvent[] = [];
    for await (const ev of iter) {
      out.push(ev);
      if (out.length > limit) break;
    }
    return out;
  };

  // 12-1 能力声明：只报拿得到证据的
  {
    const port = makePort(mkDir());
    const caps = port.capabilities();
    say('声明支持按 threadId 接回（loadSession）', caps.loadSession === true);
    say('声明支持追加系统提示（developerInstructions）', caps.appendSystemPrompt === true);
    say('如实声明不支持内联图片（协议只有 url / path）', caps.images === false);
    say('如实声明不支持资源块', caps.resources === false);
    say('默认审批策略下如实声明 approval=none', caps.approval === 'none', caps.approval);
    const interactive = makePort(mkDir(), {}, { approvalPolicy: 'on-request' });
    say('显式打开 on-request 时才声明 interactive', interactive.capabilities().approval === 'interactive');
  }

  // 12-2 握手：initialize → thread/start，resumeToken 就是 threadId
  {
    const dir = mkDir();
    const port = makePort(dir);
    const session = await port.open({ sessionId: 's-cx-1', cwd: process.cwd() });
    const ms = methods(dir);
    say('握手先 initialize 再 thread/start',
      ms[0] === 'initialize' && ms.includes('thread/start'), ms.join(','));
    say('resumeToken 就是 thread.id', session.resumeToken() === 'thread-fake-1', String(session.resumeToken()));
    await session.close();
    await port.waitForExit();
    say('close() 后子进程真的退出', true);
  }

  // 12-3 续接：带 resumeToken 走 thread/resume，不再新建
  {
    const dir = mkDir();
    const port = makePort(dir);
    const session = await port.open({ sessionId: 's-cx-2', cwd: process.cwd(), resumeToken: 'prev-thread' });
    const ms = methods(dir);
    say('带 resumeToken 时走 thread/resume', ms.includes('thread/resume'), ms.join(','));
    say('接回后不再 thread/start', !ms.includes('thread/start'), ms.join(','));
    say('接回后 resumeToken 保持为原线程', session.resumeToken() === 'prev-thread', String(session.resumeToken()));
    await session.close();
    await port.waitForExit();
  }

  // 12-4 接不回就退回新建（不假装接上了）
  {
    const dir = mkDir();
    const port = makePort(dir, { FAKE_CODEX_MODE: 'resume-fail' });
    const session = await port.open({ sessionId: 's-cx-3', cwd: process.cwd(), resumeToken: 'gone' });
    const ms = methods(dir);
    say('thread/resume 失败后退回 thread/start',
      ms.includes('thread/resume') && ms.includes('thread/start'), ms.join(','));
    say('退回后用新线程 id', session.resumeToken() === 'thread-fake-1', String(session.resumeToken()));
    await session.close();
    await port.waitForExit();
  }

  // 12-5 系统追加走 developerInstructions（追加语义，不传 baseInstructions）
  {
    const dir = mkDir();
    const port = makePort(dir);
    const session = await port.open({
      sessionId: 's-cx-4',
      cwd: process.cwd(),
      systemAppend: 'SYS-APPEND',
    });
    const params = requests(dir).find(r => r.method === 'thread/start')?.params as
      | Record<string, unknown>
      | undefined;
    say('系统追加落到 developerInstructions', params?.developerInstructions === 'SYS-APPEND', String(params?.developerInstructions));
    say('绝不传 baseInstructions（那是整体替换原生提示）', params?.baseInstructions === undefined);
    await session.close();
    await port.waitForExit();
  }

  // 12-6 事件映射：增量正文 / 工具 / 思考摘要 / done
  {
    const dir = mkDir();
    const port = makePort(dir);
    const session = await port.open({ sessionId: 's-cx-5', cwd: process.cwd() });
    const events = await drain(session.send([{ type: 'text', text: 'hi' }], new AbortController().signal));
    const types = events.map(e => e.type);
    const text = events
      .filter(e => e.type === 'text')
      .map(e => (e as { content: string }).content)
      .join('');
    say('正文是真增量（多条 delta 拼成整句）', text === '你好，这是假服务端', JSON.stringify(text));
    say('收到 init 且带续接令牌',
      events.some(e => e.type === 'init' && (e as { resumeToken?: string }).resumeToken === 'thread-fake-1'));
    say('工具开始/结束各一条（shell）',
      types.filter(t => t === 'tool').length === 1 && types.includes('tool_result'), types.join(','));
    say('命令输出只出现一次（增量与 completed 的整段不重复发）',
      types.filter(t => t === 'tool_output').length === 1,
      `n=${types.filter(t => t === 'tool_output').length}`);
    say('思考内容只出现一次（同样不重复）',
      types.filter(t => t === 'thinking').length === 1,
      `n=${types.filter(t => t === 'thinking').length}`);
    say('思考摘要按 summary 标注（不冒充原始思维链）',
      events.some(e => e.type === 'thinking' && (e as { format?: string }).format === 'summary'));
    say('收到 done', types.includes('done'), types.join(','));
    say('没有 error 事件', !types.includes('error'), types.join(','));
    const turnStart = requests(dir).find(r => r.method === 'turn/start')?.params as
      | { input?: Array<{ type?: string; text?: string; text_elements?: unknown[] }> }
      | undefined;
    say('turn/start 的 input 是协议要求的 UserInput（带 text_elements）',
      turnStart?.input?.[0]?.type === 'text' && Array.isArray(turnStart?.input?.[0]?.text_elements),
      JSON.stringify(turnStart?.input?.[0]));
    await session.close();
    await port.waitForExit();
  }

  // 12-6b 兜底：服务端不发增量时，用 item/completed 里的整段补上
  {
    const dir = mkDir();
    const port = makePort(dir, { FAKE_CODEX_MODE: 'no-delta' });
    const session = await port.open({ sessionId: 's-cx-5b', cwd: process.cwd() });
    const events = await drain(session.send([{ type: 'text', text: 'hi' }], new AbortController().signal));
    const out = events.filter(e => e.type === 'tool_output') as Array<{ content?: string }>;
    say('无增量时命令输出由 completed 兜底（仍有一条）', out.length === 1, `n=${out.length}`);
    say('兜底内容就是 aggregatedOutput', out[0]?.content === 'hi\n', JSON.stringify(out[0]?.content));
    say('无增量时思考内容由 completed 兜底',
      events.filter(e => e.type === 'thinking').length === 1,
      `n=${events.filter(e => e.type === 'thinking').length}`);
    await session.close();
    await port.waitForExit();
  }

  // 12-7 审批往返：requestApproval → permission_request → 答复 → 继续
  {
    const dir = mkDir();
    const port = makePort(dir, { FAKE_CODEX_MODE: 'approval' }, { approvalPolicy: 'on-request' });
    const session = await port.open({ sessionId: 's-cx-6', cwd: process.cwd() });
    const iter = session.send([{ type: 'text', text: 'go' }], new AbortController().signal)[Symbol.asyncIterator]();
    const seen: AgentEvent[] = [];
    let perm: { requestId: string; toolName?: string } | null = null;
    for (let i = 0; i < 15; i += 1) {
      const step = await iter.next();
      if (step.done) break;
      seen.push(step.value);
      if (step.value.type === 'permission_request') {
        perm = step.value as { requestId: string; toolName?: string };
        break;
      }
    }
    say('收到 permission_request', !!perm, `tool=${perm?.toolName}`);
    say('审批事件带工具名（shell）', perm?.toolName === 'shell', String(perm?.toolName));
    const ok = perm ? session.respondPermission(perm.requestId, { behavior: 'allow' }) : false;
    say('答复命中待处理请求', ok);
    for (;;) {
      const step = await iter.next();
      if (step.done) break;
      seen.push(step.value);
      if (seen.length > 60) break;
    }
    say('答复后本轮正常收尾（done）', seen.some(e => e.type === 'done'), seen.map(e => e.type).join(','));
    await runDelay(300);
    const reply = requests(dir).find(r => r.approvalResult);
    const decision = (reply?.approvalResult as { decision?: string } | undefined)?.decision;
    say('回给 app-server 的是 accept', decision === 'accept', String(decision));
    await session.close();
    await port.waitForExit();
  }

  // 12-8 拒绝档：allow_always → acceptForSession，deny → decline
  {
    const dir = mkDir();
    const port = makePort(dir, { FAKE_CODEX_MODE: 'approval' }, { approvalPolicy: 'on-request' });
    const session = await port.open({ sessionId: 's-cx-7', cwd: process.cwd() });
    const iter = session.send([{ type: 'text', text: 'go' }], new AbortController().signal)[Symbol.asyncIterator]();
    let perm: { requestId: string } | null = null;
    for (let i = 0; i < 15; i += 1) {
      const step = await iter.next();
      if (step.done) break;
      if (step.value.type === 'permission_request') {
        perm = step.value as { requestId: string };
        break;
      }
    }
    session.respondPermission(perm!.requestId, { behavior: 'allow', optionId: 'allow_always' });
    for (let i = 0; i < 40; i += 1) {
      const step = await iter.next();
      if (step.done) break;
    }
    await runDelay(300);
    const decision = (requests(dir).find(r => r.approvalResult)?.approvalResult as { decision?: string } | undefined)?.decision;
    say('「本会话始终允许」映射成 acceptForSession', decision === 'acceptForSession', String(decision));
    await session.close();
    await port.waitForExit();
  }

  // 12-9 失败路径：turn/completed status=failed → error，不发 done
  {
    const dir = mkDir();
    const port = makePort(dir, { FAKE_CODEX_MODE: 'fail' });
    const session = await port.open({ sessionId: 's-cx-8', cwd: process.cwd() });
    const events = await drain(session.send([{ type: 'text', text: 'go' }], new AbortController().signal));
    const types = events.map(e => e.type);
    const err = events.find(e => e.type === 'error') as { message?: string } | undefined;
    say('失败轮次产出 error 事件', !!err, types.join(','));
    say('错误文案来自 turn.error.message', String(err?.message ?? '').includes('额度不足'), String(err?.message));
    say('失败轮次不发 done（避免假成功）', !types.includes('done'), types.join(','));
    await session.close();
    await port.waitForExit();
  }

  // 12-10 willRetry 的错误只是叙述，不判死这一轮
  {
    const dir = mkDir();
    const port = makePort(dir, { FAKE_CODEX_MODE: 'retry' });
    const session = await port.open({ sessionId: 's-cx-9', cwd: process.cwd() });
    const events = await drain(session.send([{ type: 'text', text: 'go' }], new AbortController().signal));
    const types = events.map(e => e.type);
    say('willRetry 的 error 降级成 note', types.includes('note') && !types.includes('error'), types.join(','));
    say('重试后本轮仍正常收尾（done）', types.includes('done'), types.join(','));
    await session.close();
    await port.waitForExit();
  }

  // 12-11 中止：signal 触发 → 发 turn/interrupt
  {
    const dir = mkDir();
    const port = makePort(dir, { FAKE_CODEX_MODE: 'hang' });
    const session = await port.open({ sessionId: 's-cx-10', cwd: process.cwd() });
    const ac = new AbortController();
    const iter = session.send([{ type: 'text', text: 'go' }], ac.signal)[Symbol.asyncIterator]();
    await iter.next(); // 至少拿到 init
    ac.abort();
    for (let i = 0; i < 10; i += 1) {
      const step = await iter.next();
      if (step.done) break;
    }
    // 请求是写进子进程 stdin 的，落盘要过一根管道：给夹具一点真实时间
    await runDelay(300);
    say('中止后向 app-server 发了 turn/interrupt',
      methods(dir).includes('turn/interrupt'), methods(dir).join(','));
    await session.close();
    await port.waitForExit();
  }

  // 12-12 端到端：supervise + 真子进程 + runs 表落 resume_token
  {
    const dir = mkDir();
    const { store } = makeStore();
    const service = new RunService(store, { idleMs: 60_000 });
    const port = makePort(dir);
    const started = service.start({
      sessionId: 's-cx-e2e',
      agentId: 'codex',
      port,
      open: { sessionId: 's-cx-e2e', cwd: process.cwd() },
      input: [{ type: 'text', text: 'hello' }],
    });
    const out = await outcomeOf(started.done, 20_000);
    say('端到端跑完（supervise 包住真子进程）', out?.state === 'completed', `${out?.state}/${out?.errorClass ?? '-'}`);
    const row = store.get(started.runId);
    say('resume_token 落库（下次能 thread/resume 接回）',
      row?.resumeToken === 'thread-fake-1', String(row?.resumeToken));
    say('事件已落库可回放', (row?.lastEventSeq ?? 0) >= 2, `seq=${row?.lastEventSeq}`);
    await port.waitForExit();
  }

  // 12-13 静态：新端口零计时器（[1] 段整体扫过，这里点名钉一次）
  {
    const file = path.resolve(process.cwd(), 'server/engine/ports/codex-appserver.ts');
    const src = stripComments(fs.readFileSync(file, 'utf8'));
    say('端口源码里没有 setTimeout / setInterval',
      !/\bsetTimeout\s*\(/.test(src) && !/\bsetInterval\s*\(/.test(src));
    // 肯定式对照：同一份源码里确实有我们期待的东西（否则「没扫到」可能是读错了文件）
    say('对照：同一份源码里确实有 turn/start 与 turn/interrupt',
      src.includes("'turn/start'") && src.includes("'turn/interrupt'"));
  }
}

// ════════════════════════════════════════════════════════════════════════════
// [13] SDK 端口：WorkBuddy / Claude（假会话，不发真实模型请求）
// ════════════════════════════════════════════════════════════════════════════

/**
 * 为什么用假会话：SDK 端口的价值是「翻译 + 零计时」，用真模型跑只能证明
 * 网络通。这里把 `sessionFactory` / `queryFactory` 换成夹具，直接钉住
 * 选项形状（append 而非 replace、无 maxTurns）、审批不设超时、result 收尾。
 */
async function sectionSdkPorts(): Promise<void> {
  console.log('\n[13] SDK 端口：WorkBuddy / Claude（假会话，零网络）');
  const { WorkbuddySdkPort, ClaudeSdkPort } = await import('../server/engine/ports/sdk.js');
  type Def = import('../server/agents/definitions.js').AgentDefinition;
  const defFor = (id: string, provider: string): Def =>
    ({ descriptor: { id, name: id, kind: 'sdk', command: id }, sdk: { provider } }) as unknown as Def;

  const drain = async (iter: AsyncIterable<AgentEvent>, limit = 60): Promise<AgentEvent[]> => {
    const out: AgentEvent[] = [];
    for await (const ev of iter) {
      out.push(ev);
      if (out.length > limit) break;
    }
    return out;
  };

  // 13-1 能力声明（Claude 2026-12-27 改回 CLI 通道，其能力断言在 verify-a156）
  {
    const wb = new WorkbuddySdkPort(defFor('workbuddy', 'tencent'));
    say('WorkBuddy 声明原生追加系统提示', wb.capabilities().appendSystemPrompt === true);
    say('SDK 通道声明可交互审批', wb.capabilities().approval === 'interactive');
    say('SDK 通道如实声明不支持内联图片', wb.capabilities().images === false);
  }

  // 13-2 WorkBuddy：选项形状（原生优先）+ 事件收尾
  {
    const calls: Array<{ options: Record<string, unknown>; resumeFrom: string | null }> = [];
    const sent: string[] = [];
    let interrupted = 0;
    let canUseTool: ((...a: unknown[]) => Promise<unknown>) | null = null;
    const fakeSession = {
      sessionId: 'cli-session-1',
      setCanUseTool: (fn: (...a: unknown[]) => Promise<unknown>) => {
        canUseTool = fn;
      },
      send: async (p: string) => {
        sent.push(p);
      },
      stream: async function* () {
        yield { type: 'system', subtype: 'init', session_id: 'cli-session-2' };
        yield { type: 'assistant', message: { content: [{ type: 'text', text: '你好' }] } };
        yield { type: 'result', subtype: 'success' };
      },
      interrupt: async () => {
        interrupted += 1;
      },
      close: async () => {},
    };
    const port = new WorkbuddySdkPort(defFor('workbuddy', 'tencent'), {
      sessionFactory: (options, resumeFrom) => {
        calls.push({ options, resumeFrom });
        return fakeSession as never;
      },
    });
    const session = await port.open({
      sessionId: 's-sdk-1',
      cwd: process.cwd(),
      systemAppend: 'SYS-APPEND',
      answerLanguage: 'zh',
      resumeToken: 'prev-cli',
    });
    const ac = new AbortController();
    const events = await drain(session.send([{ type: 'text', text: 'hi' }], ac.signal));
    const opts = calls[0]?.options ?? {};
    const sp = opts.systemPrompt as { append?: string } | undefined;
    say('系统追加用 {append}，不整体替换原生提示', typeof sp?.append === 'string', JSON.stringify(sp));
    say('追加内容含人设、并经回答语言层加工', String(sp?.append ?? '').includes('SYS-APPEND'), String(sp?.append).slice(0, 60));
    say('不传 maxTurns（P0-B2：不人为截断复杂任务）', opts.maxTurns === undefined);
    say('打开 includePartialMessages（正文逐块到达）', opts.includePartialMessages === true);
    say('带 resumeToken 时走 resumeSession', calls[0]?.resumeFrom === 'prev-cli', String(calls[0]?.resumeFrom));
    // 端口先推一条 init（带 SDK 自己的会话 id），映射器报出 CLI 侧 session_id 时
    // 续接令牌会变化 —— 此时必须补推一条（否则下一轮无法续接）。
    // 因此允许两条 init，但**同一续接令牌不许重复推**。
    const initEvents = events.filter(e => e.type === 'init') as Array<{ resumeToken?: string }>;
    const initTokens = initEvents.map(e => e.resumeToken);
    say('init 不重复推（同一续接令牌只出现一次）',
      new Set(initTokens).size === initTokens.length,
      `tokens=${initTokens.join(',')}`);
    say('CLI 回报新会话 id 时补推 init（续接令牌跟进）',
      initTokens.includes('cli-session-1') && initTokens.includes('cli-session-2'),
      `tokens=${initTokens.join(',')}`);
    say('init 带 SDK 会话 id 作为续接令牌',
      initTokens.includes('cli-session-1'),
      `tokens=${initTokens.join(',')}`);
    say('收到正文', events.some(e => e.type === 'text'), events.map(e => e.type).join(','));
    say('result 收尾为 done、无 error',
      events.some(e => e.type === 'done') && !events.some(e => e.type === 'error'),
      events.map(e => e.type).join(','));
    say('resumeToken() 跟随 CLI 回报更新', session.resumeToken() === 'cli-session-2', String(session.resumeToken()));
    say('本轮 canUseTool 已装到会话上（fail-closed 占位被覆盖）', canUseTool !== null);
    await session.cancel();
    say('cancel() 调了 SDK interrupt', interrupted === 1, `n=${interrupted}`);
    await session.close();
  }

  // 13-3 WorkBuddy：审批往返，且**没有 expiresAt**（新引擎不设上限）
  {
    let captured: Record<string, unknown> | null = null;
    let approve: ((...a: unknown[]) => Promise<unknown>) | null = null;
    // 夹具必须等审批答完再发 result：否则这一轮已经收尾，replies.clear()
    // 会在前端答复之前把待处理项兑现掉，测出来的是夹具竞态而不是端口缺陷。
    let releaseApproval!: () => void;
    const approvalDone = new Promise<void>(resolve => {
      releaseApproval = resolve;
    });
    const fakeSession = {
      sessionId: 'cli-perm-1',
      setCanUseTool: (fn: (...a: unknown[]) => Promise<unknown>) => {
        approve = fn;
      },
      send: async () => {},
      stream: async function* () {
        yield { type: 'system', subtype: 'init', session_id: 'cli-perm-1' };
        await approvalDone;
        yield { type: 'result', subtype: 'success' };
      },
      interrupt: async () => {},
      close: async () => {},
    };
    const port = new WorkbuddySdkPort(defFor('workbuddy', 'tencent'), {
      sessionFactory: () => fakeSession as never,
    });
    const session = await port.open({ sessionId: 's-sdk-2', cwd: process.cwd() });
    const iter = session.send([{ type: 'text', text: 'go' }], new AbortController().signal)[Symbol.asyncIterator]();
    const first = await iter.next();
    say('拿到 init（会话已就绪）', !first.done && first.value.type === 'init');
    // 直接调用 SDK 侧的 canUseTool：这就是工具请求进入权限桥的入口
    const pending = approve!('Bash', { command: 'echo hi' }, { toolUseID: 'tu-1' });
    // 权限请求通过 sink 推到事件队列：多读几条直到拿到
    let perm: { requestId: string } | null = null;
    for (let i = 0; i < 5; i += 1) {
      const step = await iter.next();
      if (step.done) break;
      captured = step.value as unknown as Record<string, unknown>;
      if (step.value.type === 'permission_request') {
        perm = step.value as { requestId: string };
        break;
      }
    }
    say('权限桥产出 permission_request', !!perm, JSON.stringify(captured));
    say('审批事件不带 expiresAt（无超时，不画假倒计时）',
      captured !== null && !('expiresAt' in captured), JSON.stringify(captured));
    const ok = perm ? session.respondPermission(perm.requestId, { behavior: 'allow' }) : false;
    say('答复命中待处理请求', ok);
    const verdict = await pending as { behavior?: string };
    say('答复兑现为 allow', verdict?.behavior === 'allow', JSON.stringify(verdict));
    releaseApproval();
    while (!(await iter.next()).done) { /* drain */ }
    await session.close();
  }

  // 13-4 Claude：preset 追加 + resume + result 收尾
  {
    const calls: Array<Record<string, unknown>> = [];
    const port = new ClaudeSdkPort(defFor('claude', 'claude'), {
      queryFactory: options => {
        calls.push(options);
        return (async function* () {
          yield { type: 'system', subtype: 'init', session_id: 'claude-session-9' };
          yield { type: 'result', subtype: 'success' };
        })() as AsyncIterable<Record<string, unknown>>;
      },
    });
    const session = await port.open({
      sessionId: 's-claude-1',
      cwd: process.cwd(),
      systemAppend: 'SYS-APPEND',
      resumeToken: 'prev-claude',
    });
    const events = await drain(session.send([{ type: 'text', text: 'hi' }], new AbortController().signal));
    const opts = calls[0] ?? {};
    const sp = opts.systemPrompt as { type?: string; preset?: string; append?: string } | undefined;
    say('Claude 用 preset + append（不替换原生工具规范）',
      sp?.type === 'preset' && sp?.preset === 'claude_code' && String(sp?.append ?? '').includes('SYS-APPEND'),
      JSON.stringify(sp));
    say('Claude 带 resume 令牌', opts.resume === 'prev-claude', String(opts.resume));
    say('Claude 打开 includePartialMessages', opts.includePartialMessages === true);
    say('Claude 从 init 消息更新续接令牌', session.resumeToken() === 'claude-session-9', String(session.resumeToken()));
    say('Claude result 收尾为 done、无 error',
      events.some(e => e.type === 'done') && !events.some(e => e.type === 'error'),
      events.map(e => e.type).join(','));
    await session.close();
  }

  // 13-5 静态：SDK 端口零计时器（肯定式对照见 Codex 段同一判据）
  {
    const file = path.resolve(process.cwd(), 'server/engine/ports/sdk.ts');
    const src = stripComments(fs.readFileSync(file, 'utf8'));
    say('SDK 端口源码里没有 setTimeout / setInterval',
      !/\bsetTimeout\s*\(/.test(src) && !/\bsetInterval\s*\(/.test(src));
    say('对照：审批桥确实传了 expiresInMs: 0', /expiresInMs:\s*0/.test(src));
  }
}

// ════════════════════════════════════════════════════════════════════════════
// [14] CLI / HTTP 端口（假子进程 + 假请求，不碰真实 CLI 与网络）
// ════════════════════════════════════════════════════════════════════════════

async function sectionCliHttpPorts(): Promise<void> {
  console.log('\n[14] CLI / HTTP 端口（假子进程 + 假请求）');
  const { CliPort } = await import('../server/engine/ports/cli.js');
  const { HttpPort } = await import('../server/engine/ports/http.js');
  const { EventEmitter } = await import('node:events');
  const { PassThrough } = await import('node:stream');
  type Def = import('../server/agents/definitions.js').AgentDefinition;

  const drain = async (iter: AsyncIterable<AgentEvent>, limit = 40): Promise<AgentEvent[]> => {
    const out: AgentEvent[] = [];
    for await (const ev of iter) {
      out.push(ev);
      if (out.length > limit) break;
    }
    return out;
  };

  // 14-1 CLI：jsonl 解析 / init 来源 / 收尾
  {
    const def = {
      descriptor: { id: 'fake-cli', name: 'Fake', kind: 'cli', command: 'fake' },
      cli: {
        bin: 'fake',
        parse: 'jsonl',
        buildArgs: (p: string) => ['--prompt', p],
        mapLine: (o: unknown) => {
          const t = (o as { text?: string }).text;
          return t ? ({ type: 'text', content: t } as AgentEvent) : null;
        },
        extractResumeToken: (o: unknown) => (o as { token?: string }).token ?? null,
      },
    } as unknown as Def;
    const port = new CliPort(def, {
      binPath: 'fake-bin',
      spawnChild: () => {
        const cp = new EventEmitter() as never as {
          stdout: PassThrough;
          stderr: PassThrough;
          killed: boolean;
          exitCode: number;
          kill: () => boolean;
          emit: (e: string, ...a: unknown[]) => boolean;
        };
        cp.stdout = new PassThrough();
        cp.stderr = new PassThrough();
        cp.killed = false;
        cp.exitCode = 0;
        cp.kill = () => true;
        queueMicrotask(() => {
          cp.stdout.write('{"text":"你"}\n');
          cp.stdout.write('{"text":"好","token":"cli-t-1"}\n');
          cp.stdout.end();
          cp.emit('close', 0);
        });
        return cp as never;
      },
    });
    say('CLI 有 extractResumeToken 时声明可接回', port.capabilities().loadSession === true);
    say('CLI 如实声明没有逐次审批', port.capabilities().approval === 'none');
    say('CLI 如实声明没有原生系统提示追加', port.capabilities().appendSystemPrompt === false);
    const session = await port.open({ sessionId: 's-cli-1', cwd: process.cwd() });
    const events = await drain(session.send([{ type: 'text', text: 'hi' }], new AbortController().signal));
    const types = events.map(e => e.type);
    say('init 标注为结构化 CLI', events.some(e => e.type === 'init' && (e as { source?: string }).source === 'structured_cli'));
    say('jsonl 每行映射成 text', events.filter(e => e.type === 'text').length === 2, types.join(','));
    say('close 后补 done', types.includes('done'), types.join(','));
    say('从结构化输出提取续接令牌', session.resumeToken() === 'cli-t-1', String(session.resumeToken()));
    await session.close();
  }

  // 14-2 CLI：text 解析 + 非零退出如实报错
  {
    const def = {
      descriptor: { id: 'fake-text', name: 'Fake', kind: 'cli', command: 'fake' },
      cli: {
        bin: 'fake',
        parse: 'text',
        buildArgs: (p: string) => [p],
      },
    } as unknown as Def;
    const make = (code: number) =>
      new CliPort(def, {
        binPath: 'fake-bin',
        spawnChild: () => {
          const cp = new EventEmitter() as never as {
            stdout: PassThrough;
            stderr: PassThrough;
            killed: boolean;
            exitCode: number;
            kill: () => boolean;
            emit: (e: string, ...a: unknown[]) => boolean;
          };
          cp.stdout = new PassThrough();
          cp.stderr = new PassThrough();
          cp.killed = false;
          cp.exitCode = code;
          cp.kill = () => true;
          queueMicrotask(() => {
            if (code === 0) cp.stdout.write('一行输出\n');
            else cp.stderr.write('boom\n');
            cp.stdout.end();
            cp.emit('close', code);
          });
          return cp as never;
        },
      });
    const s1 = await make(0).open({ sessionId: 's-cli-2', cwd: process.cwd() });
    const e1 = await drain(s1.send([{ type: 'text', text: 'hi' }], new AbortController().signal));
    say('text 解析把每行当正文', e1.some(e => e.type === 'text' && (e as { content: string }).content === '一行输出'));
    say('text 解析的 init 标为 parsed_text', e1.some(e => e.type === 'init' && (e as { source?: string }).source === 'parsed_text'));
    await s1.close();

    const s2 = await make(1).open({ sessionId: 's-cli-3', cwd: process.cwd() });
    const e2 = await drain(s2.send([{ type: 'text', text: 'hi' }], new AbortController().signal));
    say('非零退出且无产出时如实报错', e2.some(e => e.type === 'error'), e2.map(e => e.type).join(','));
    await s2.close();
  }

  // 14-3 HTTP：请求体形状（系统提示/历史/回答语言）+ done
  {
    const def = {
      descriptor: { id: 'fake-http', name: 'Fake', kind: 'http', command: '' },
      authEnvs: ['FAKE_HTTP_KEY'],
      http: { dialect: 'openai', url: 'https://example.invalid/v1/chat', defaultModel: 'fake-model' },
    } as unknown as Def;
    process.env.FAKE_HTTP_KEY = 'test-key';
    let captured: { url: string; headers: Record<string, string>; payload: string } | null = null;
    const port = new HttpPort(def, {
      requestFactory: async args => {
        captured = args;
        args.emit({ type: 'text', content: '你好' });
      },
    });
    say('HTTP 如实声明无续接', port.capabilities().loadSession === false);
    const session = await port.open({
      sessionId: 's-http-1',
      systemAppend: 'SYS-APPEND',
      history: [{ role: 'user', content: '上一句' }],
    });
    const events = await drain(session.send([{ type: 'text', text: 'hi' }], new AbortController().signal));
    const body = JSON.parse(captured!.payload) as {
      model: string;
      messages: Array<{ role: string; content: string }>;
      stream: boolean;
    };
    say('init 报出实际生效的模型', events.some(e => e.type === 'init' && (e as { model?: string }).model === 'fake-model'));
    say('历史在前、本轮在后（system 消息另置最前）',
      body.messages[1]?.content === '上一句' && body.messages.at(-1)?.content === 'hi',
      JSON.stringify(body.messages.map(m => m.role)));
    say('系统提示作为 system 消息置于最前',
      body.messages[0]?.role === 'system' && body.messages[0]?.content.includes('SYS-APPEND'),
      String(body.messages[0]?.role));
    say('stream=true', body.stream === true);
    say('带 API Key', captured!.headers.authorization === 'Bearer test-key');
    say('HTTP 请求完成后补 done', events.some(e => e.type === 'done'), events.map(e => e.type).join(','));
    say('resumeToken 恒为 null（无状态）', session.resumeToken() === null);
    await session.close();
  }

  // 14-4 静态：两条端口零计时器；清理握手仍在（KILL_SETTLE_MS 按用户拍板保留）
  {
    for (const [name, marker] of [
      ['cli', 'terminateGracefully'],
      ['http', '.destroy('],
    ] as const) {
      const file = path.resolve(process.cwd(), `server/engine/ports/${name}.ts`);
      const src = stripComments(fs.readFileSync(file, 'utf8'));
      say(`${name} 端口没有活性计时器`,
        !/\bsetTimeout\s*\(/.test(src) && !/\bsetInterval\s*\(/.test(src));
      say(`对照：${name} 端口里有 ${marker}`, src.includes(marker));
    }
    const cliSrc = fs.readFileSync(path.resolve(process.cwd(), 'server/engine/ports/cli.ts'), 'utf8');
    say('清理握手 KILL_SETTLE_MS 仍由 terminateGracefully 承担（用户拍板保留）',
      cliSrc.includes('TERM_GRACE_MS') && cliSrc.includes('terminateGracefully'));
  }
}

// ════════════════════════════════════════════════════════════════════════════
// [15] P5：两本台账统一 runId（前端重连的前提）
// ════════════════════════════════════════════════════════════════════════════

async function sectionLedgerUnify(): Promise<void> {
  console.log('\n[15] P5：runHub 与 RunStore 共用同一个 runId');
  const { startPortRun } = await import('../server/engine/port-run.js');
  const fixedId = 'chat-run-id-1';

  // 15-1 先有 v1 台账行（db.markRunStarted 的效果），再建 v2 行不能撞主键
  {
    const { db, store } = makeStore();
    db.prepare(
      `INSERT INTO runs (id, session_id, agent_id, status, started_at, finished_at)
       VALUES (?, ?, ?, 'running', ?, NULL)`
    ).run(fixedId, 's-1', 'mock', new Date().toISOString());
    let threw = '';
    try {
      store.create(fixedId, 's-1', 'mock');
    } catch (err) {
      threw = (err as Error).message;
    }
    say('已有 run 台账行时建 v2 行不撞主键', threw === '', threw);
    const row = store.get(fixedId);
    say('同一行被接管为 v2', row?.engine === 'v2' || (db.prepare('SELECT engine FROM runs WHERE id=?').get(fixedId) as { engine?: string })?.engine === 'v2');
    const count = (db.prepare('SELECT COUNT(*) AS n FROM runs WHERE id=?').get(fixedId) as { n: number }).n;
    say('没有产生第二行', count === 1, `n=${count}`);
  }

  // 15-2 startPortRun 显式指定 runId：store 里查的就是这个 id
  {
    const { store } = makeStore();
    const service = new RunService(store, { idleMs: 60_000 });
    const port = new MockPort({
      script: [{ emit: text('hi') }, { emit: { type: 'done' } as AgentEvent }],
      sleep: () => new Promise<void>(r => setImmediate(r)),
    });
    const started = startPortRun(service, {
      runId: fixedId,
      sessionId: 's-2',
      agentId: 'mock',
      port,
      open: openCtx('ledger'),
      input,
    });
    say('startPortRun 返回调用方指定的 runId', started.runId === fixedId, started.runId);
    const out = await outcomeOf(started.done, 10_000);
    say('端到端仍正常完成', out?.state === 'completed', `${out?.state}/${out?.errorClass ?? '-'}`);
    say('事件落在同一个 runId 下', (store.get(fixedId)?.lastEventSeq ?? 0) >= 2, `seq=${store.get(fixedId)?.lastEventSeq}`);
  }
}

// ════════════════════════════════════════════════════════════════════════════
// [16] P5：群聊/工作流的一棒走 Run（turn-runner 重做保留编排）
// ════════════════════════════════════════════════════════════════════════════

/**
 * 静态钉住「一棒也是 Run」的四个不变量。为什么不用真群聊 e2e：那条链要
 * 真子进程 + 编排 + SSE，慢且脆；而这四条是这次迁移的**接口契约**，
 * 一旦被改回 v1 就必须红。真机群聊留在 V1–V8 人工验收。
 */
function sectionGroupRuns(): void {
  console.log('\n[16] P5：群聊/工作流的一棒走 Run');
  const runnerPath = path.resolve(process.cwd(), 'server/turn-runner.ts');
  const factoryPath = path.resolve(process.cwd(), 'server/engine/port-factory.ts');
  const chatPath = path.resolve(process.cwd(), 'server/routes/chat.ts');
  const runner = stripComments(fs.readFileSync(runnerPath, 'utf8'));
  const factory = stripComments(fs.readFileSync(factoryPath, 'utf8'));
  const chat = stripComments(readChatRouteSources());

  say('turn-runner 引 engine 与端口工厂',
    /getEngineService/.test(runner) && /createPort/.test(runner) && /startPortRun/.test(runner));
  say('turn-runner 一棒复用 runId 启动 Run',
    /portRunRef\s*=\s*startPortRun/.test(runner) && /\brunId,/.test(runner));
  say('空闲判据透传给 supervisor（idleMs）',
    /idleMs:\s*deps\.idleTimeoutMs/.test(runner));
  say('turn-runner 不再自建空闲计时器（无 setInterval）',
    !/\bsetInterval\s*\(/.test(runner));
  say('停止同时按 v1 与 v2 两段（cancel + registry.abort）',
    /portRunRef\?\.cancel\(\)/.test(runner) && /registry\.abort/.test(runner));

  // 端口工厂：各通道选择分支都在；CLI（含 bidi）统一走 CliPort
  say('端口工厂覆盖 acp/codex/tencent/http/cli',
    ['kind === \'acp\'', 'provider === \'codex\'', 'provider === \'tencent\'',
      'kind === \'http\'', 'kind === \'cli\'',
    ].every(k => factory.includes(k)));
  say('端口工厂不再有 ClaudeSdkPort 分支（claude 走 CliPort）',
    !factory.includes('ClaudeSdkPort') && !factory.includes('provider === \'claude\''));

  /* Windows 垫片：Node 20+ 对 `.cmd` 直接 spawn 会同步抛 EINVAL（CVE-2024-27980
     的硬化）。CLI 端口必须先解析成「node <真实入口>」再 spawn —— 这条一旦被
     改回 `spawn(bin, ...)`，opencode 这类只装了 `.cmd` 的 Agent 会立刻
     「启动失败：spawn EINVAL」，而单测全绿。 */
  const cliPortSrc = fs.readFileSync(path.resolve(process.cwd(), 'server/engine/ports/cli.ts'), 'utf8');
  say('CLI 端口用 resolveAnyLaunchTarget 解析垫片', /resolveAnyLaunchTarget\(bin\)/.test(cliPortSrc));
  say('CLI 端口 spawn 的是 target.command（不是裸 bin）', /spawn\(target\.command/.test(cliPortSrc));
  say('CLI 端口把 target.prefixArgs 前置进 argv', /\.\.\.target\.prefixArgs/.test(cliPortSrc));
  say('CLI 端口合并 target.env（Electron 垫片需要 ELECTRON_RUN_AS_NODE）', /\.\.\.\(target\.env \?\? \{\}\)/.test(cliPortSrc));

  // P6：三处断线宽限（单聊/群聊/工作流）已删除 —— v2 下断开只退订，不中止。
  // 反向探针：谁把 REATTACH_GRACE_MS 或开关短路加回 chat.ts，这两条立刻红。
  const graceHits = (chat.match(/REATTACH_GRACE_MS/g) ?? []).length;
  say('三处断线宽限已删除（chat.ts 不再引用 REATTACH_GRACE_MS）', graceHits === 0, `命中=${graceHits}`);
  const engineOnHits = (chat.match(/engineOn|workflowEngineOn/g) ?? []).length;
  say('v1 兜底分支已删除（无 engineOn 开关短路）', engineOnHits === 0, `命中=${engineOnHits}`);
  // 肯定式对照：单聊主路径必须真的走端口（否则上面两条在「整个函数删掉」时也会绿）
  say('单聊主路径仍由 startPortRun 驱动', /portRun = startPortRun\(engineSvc/.test(chat));

  // 肯定式对照：源码确实是「剥注释后」的 TS，不是空串（否则上面的 ! 断言恒真）
  say('对照：turn-runner 剥注释后仍有可执行代码', runner.length > 2000, `len=${runner.length}`);

  // P5 定时任务预算：scheduler → 请求体 → chat 解构 → turn-runner → supervisor
  const schedulerPath = path.resolve(process.cwd(), 'server/scheduler.ts');
  const scheduler = stripComments(fs.readFileSync(schedulerPath, 'utf8'));
  say('scheduler 请求体带 budgetMs', /budgetMs:\s*RUN_BUDGET_MS/.test(scheduler));
  say('chat 解构 budgetMs 并解析',
    /budgetMs:\s*rawBudgetMs/.test(chat) && /parseBudgetMs\(rawBudgetMs\)/.test(chat));
  say('群聊/工作流的 turn-runner 都收到 budgetMs',
    (chat.match(/\.\.\.\(budgetMs\s*\?\s*\{\s*budgetMs\s*\}/g) ?? []).length >= 2);
  say('turn-runner 把 budgetMs 透传 supervisor', /budgetMs:\s*deps\.budgetMs/.test(runner));

  // P5 过渡链路：v2 下投影层仍把 RunEvent 写进 runHub，前端重连端点
  // /api/runs/:id/stream 读的就是它。这一条必须在「删 runHub」之前保持——
  // 谁要是误把前端切到只发 AgentEvent 的 v2 端点，重连会直接断。
  say('单聊 v2 路径仍写 runHub（publishRunEvent）',
    /publishRunEvent\(event\)/.test(chat));
  say('turn-runner 投影层仍写 runHub（publishRunEvent）',
    /publishRunEvent\(e\)/.test(runner));
  say('前端重连仍走 v1 端点（runHub 的 RunEvent 格式，勿误切 v2）',
    (() => {
      const useChat = fs.readFileSync(path.resolve(process.cwd(), 'src/hooks/useChat.ts'), 'utf8');
      const useGroup = fs.readFileSync(path.resolve(process.cwd(), 'src/hooks/useGroupChat.ts'), 'utf8');
      // 3.3：游标端点搬到共享引擎里，两个 hook 只负责调用它
      const engineSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/lib/run-stream.ts'), 'utf8');
      const endpoint = /\/api\/runs\/\$\{r\.runId\}\/stream\?after=/.test(useChat)
        && /\/api\/runs\/\$\{r\.runId\}\/stream\?after=/.test(useGroup);
      return endpoint && /opts\.resume\(run, after/.test(engineSrc)
        && /stream\.consumeWithReconnect\(response\)/.test(useChat)
        && /stream\.consumeWithReconnect\(response\)/.test(useGroup);
    })());
}

// ════════════════════════════════════════════════════════════════════════════
// [17] P5 补口：端口覆盖率（不许有 Agent 静默落回 v1）
// ════════════════════════════════════════════════════════════════════════════

/**
 * 真机验收 2026-12-09 抓到的缺陷：`port-factory` 的分支写好了，但
 * `definitions.ts` 里 workbuddy 的 `sdk` 块**没有 `provider`** ⇒
 * `createPort()` 返回 null ⇒ 整条通道静默落回 v1，日志只显示
 * 「走新执行层 cli/acp」，不报任何错。V4（刷新接回）因此在 WorkBuddy 上
 * 永远不可能通过，而 P5「六条通道都走 Run」的结论是假的。
 *
 * 这条闸门钉的是**不变量**而不是某个字面量：凡是声明了 kind 的 Agent，
 * 都必须能被端口工厂选到一个端口；只有显式 bidi CLI 允许落回 v1。
 */
async function sectionPortCoverage(): Promise<void> {
  console.log('\n[17] 端口覆盖率：每个 Agent 都要能选到端口');
  // 动态 import：本文件顶层 import 会在 main() 设置 OPC_DATA_DIR 之前执行，
  // 而 definitions/port-factory 会经 ports 打开数据库 —— 必须等临时目录设好。
  const { AGENT_DEFS, RETIRED_AGENT_IDS } = await import('../server/agents/definitions.js');
  const { createPort } = await import('../server/engine/port-factory.js');

  const retired = new Set(RETIRED_AGENT_IDS as readonly string[]);
  const live = AGENT_DEFS.filter(d => !retired.has(d.descriptor.id));

  const missing = live
    .filter(d => {
      return createPort(d) === null;
    })
    .map(d => d.descriptor.id);
  say('所有启用中的 Agent 都能选到端口（无静默落回 v1）',
    missing.length === 0, missing.length ? `落回 v1：${missing.join(', ')}` : `${live.length} 个全覆盖`);

  const wb = live.find(d => d.descriptor.id === 'workbuddy');
  say('workbuddy 声明了 sdk.provider=tencent',
    wb?.sdk?.provider === 'tencent', `实际=${wb?.sdk?.provider ?? '(none)'}`);
  say('workbuddy 选到 WorkbuddySdkPort',
    !!wb && createPort(wb)?.constructor?.name === 'WorkbuddySdkPort',
    `实际=${wb ? (createPort(wb)?.constructor?.name ?? 'null') : 'def 缺失'}`);

  // 前端接回链路：V4 的根因是「挂载时从不问本会话有没有在跑的 run」
  const chat = stripComments(readChatRouteSources());
  say('/api/runs/active 支持按 sessionId 查（不只 exclude）',
    /req\.query\.sessionId/.test(chat) && /r\.sessionId === sessionId/.test(chat));

  const useChatSrc = stripComments(fs.readFileSync(path.resolve(process.cwd(), 'src/hooks/useChat.ts'), 'utf8'));
  say('useChat 挂载时按 sessionId 找回在跑的 run',
    /api\/runs\/active\?sessionId=/.test(useChatSrc) && /resumeActiveRun/.test(useChatSrc));
  say('接回流走 v1 重放端点（after=0，勿切 v2 端点）',
    /\/api\/runs\/\$\{encodeURIComponent\(run\.runId\)\}\/stream\?after=0/.test(useChatSrc));

  // v1 预热与 v2 端口会 resume 同一个 SDK 会话 id，SDK 的锁是进程级 Set，
  // 撞上就 `Session <id> is already in use` 且**永不释放**（真机实测：该会话
  // 之后每条消息都失败）。所以 v2 接管时必须跳过 v1 预热。
  const sessionsSrc = stripComments(fs.readFileSync(path.resolve(process.cwd(), 'server/routes/sessions.ts'), 'utf8'));
  say('v2 接管时跳过 v1 预热（避免同一 SDK 会话被锁两次）',
    /getEngineService\(\)\s*&&\s*def\s*&&\s*createPort\(def\)/.test(sessionsSrc));

  // A115 对齐：v1 在 registry.stream 里对 systemPrompt 过 withUserIdentity()，
  // v2 端口绕开注册表 ⇒ 不补这一句，「设置里改昵称」在 v2 下就再不生效。
  // 钉两件事：import 真的存在 + 单聊 openForPort 的 systemAppend 经过它。
  // 判据钉**不变量**而不是完整调用字面量：B8 起 systemAppend 的参数还要拼
  // 子代理人设，写成 `withUserIdentity(systemPrompt)` 会假红。这里只钉
  // 「同一个字段、同一个函数、参数里仍带着用户设置的 systemPrompt」。
  say('单聊 v2 的 systemAppend 经过 withUserIdentity（与 v1 同语义）',
    /import\s*\{\s*withUserIdentity\s*\}\s*from\s*["'][^"']*user-profile\.js["']/.test(chat) &&
      /systemAppend:\s*withUserIdentity\([\s\S]{0,240}\bsystemPrompt\b/.test(chat),
    '与 v1 注册表同一函数、同一位置（只追加不替换）');
}

// ════════════════════════════════════════════════════════════════════════════
// [18] 去重换算：assistant 的数组下标 ≠ 流里的 content block 下标
// ════════════════════════════════════════════════════════════════════════════

/**
 * 真机现场（12-09，R1）：WorkBuddy 一轮里 thinking 占流 idx=0、text 占 idx=1，
 * 随后那条 assistant 消息的 content 数组**只带 text**（数组下标 0）。
 * 旧代码拿数组下标 0 去查增量缓存 → 查到 thinking 块 → kind 不匹配 →
 * 判「没推过」→ 整段正文再推一遍：落库 648 字，模型只说了 324 字。
 *
 * 这里用纯函数把那个形状钉死，不起进程、不碰网络。
 */
async function sectionOrdinalDedup(): Promise<void> {
  console.log('\n[18] 去重换算：assistant 数组下标 ≠ 流里的 content block 下标');
  const { AsyncQueue } = await import('../server/agents/channel.js');
  const { mapSdkMessage } = await import('../server/agents/adapters/sdk.js');
  const ctx = { sessionId: 'sess-18', prompt: 'hi' } as never;
  const drain = async (q: InstanceType<typeof AsyncQueue>): Promise<Array<Record<string, unknown>>> => {
    q.close();
    const out: Array<Record<string, unknown>> = [];
    for await (const ev of q) out.push(ev as Record<string, unknown>);
    return out;
  };
  const feed =
    (q: InstanceType<typeof AsyncQueue>, s: unknown) =>
    (m: Record<string, unknown>): void => {
      mapSdkMessage(m as never, ctx, q as never, s as never);
    };

  // 18-1 真机形状：增量已覆盖全文，整条消息不得重推
  {
    const q = new AsyncQueue();
    const s: TurnState = { currentToolId: null, openTools: [], started: Date.now() };
    const f = feed(q, s);
    f({ type: 'stream_event', event: { type: 'message_start' } });
    f({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } } });
    f({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '想一想' } } });
    f({ type: 'stream_event', event: { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } } });
    f({ type: 'stream_event', event: { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: '我是 CodeBuddy Code' } } });
    f({ type: 'stream_event', event: { type: 'message_stop' } });
    f({ type: 'assistant', message: { content: [{ type: 'text', text: '我是 CodeBuddy Code' }] } });
    const got = await drain(q);
    const text = got.filter(e => e.type === 'text').map(e => String(e.content)).join('');
    say('18-1 正文只出现一次（thinking 在 idx0 / text 在 idx1，assistant 只带 text）',
      text === '我是 CodeBuddy Code', JSON.stringify(text));
    say('18-1 思考只出现一次', got.filter(e => e.type === 'thinking').length === 1, `n=${got.filter(e => e.type === 'thinking').length}`);
  }

  // 18-2 对照：整条消息比增量多一截时，只补差额（换算不能变成「一律丢弃」）
  {
    const q = new AsyncQueue();
    const s: TurnState = { currentToolId: null, openTools: [], started: Date.now() };
    const f = feed(q, s);
    f({ type: 'stream_event', event: { type: 'message_start' } });
    f({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } });
    f({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ABC' } } });
    f({ type: 'stream_event', event: { type: 'message_stop' } });
    f({ type: 'assistant', message: { content: [{ type: 'text', text: 'ABCDEF' }] } });
    const got = await drain(q);
    const text = got.filter(e => e.type === 'text').map(e => String(e.content)).join('');
    say('18-2 整条消息多出的部分仍会补齐（ABC + DEF）', text === 'ABCDEF', JSON.stringify(text));
  }

  // 18-3 反向探针：把换算退化成「永远回落数组下标」，18-1 必须变红
  const streamTextPath = path.resolve(process.cwd(), 'server/agents/adapters/streamText.ts');
  const original = fs.readFileSync(streamTextPath, 'utf8');
  const anchor = 'return resolved === undefined ? fallback : resolved;';
  if (!original.includes(anchor)) {
    say('探针锚点存在（streamText.ts 改动后本段必须同步更新）', false, anchor);
    return;
  }
  let restored = false;
  const restore = (): void => {
    if (restored) return;
    fs.writeFileSync(streamTextPath, original, 'utf8');
    restored = fs.readFileSync(streamTextPath, 'utf8') === original;
  };
  process.once('exit', restore);
  try {
    fs.writeFileSync(streamTextPath, original.replace(anchor, 'return fallback;'), 'utf8');
    const child = spawnSync(process.execPath, ['--import', 'tsx', fileURLToPath(import.meta.url), '--only=ordinal'], {
      cwd: process.cwd(),
      encoding: 'utf8',
      timeout: 180_000,
      env: { ...process.env, OPC_ENGINE_PROBE_CHILD: '1' },
    });
    const out = `${child.stdout ?? ''}${child.stderr ?? ''}`;
    say('探针有效：换算退化成数组下标后 18-1 真变红', child.status !== 0 && /✗ 18-1 正文只出现一次/.test(out), `exit=${child.status}`);
  } finally {
    restore();
    process.removeListener('exit', restore);
  }
  say('streamText.ts 已逐字节还原', restored);
}

// ════════════════════════════════════════════════════════════════════════════
// [10] 反向探针：真退版本
// ════════════════════════════════════════════════════════════════════════════

/**
 * 把「审批期间暂停计时」从源码里去掉，再起一个子进程跑本脚本的 [3] 段。
 *
 * 为什么必须真改文件：这是本闸门最核心的判据（方案 §3-3）。如果只在内存里
 * 假装，「暂停计时」被删掉时本闸门照样会绿——那就成了假检查。
 *
 * 安全性：原文先进内存，finally 里写回并**逐字节比对**；子进程超时 120s。
 */
function sectionReverseProbe(): void {
  console.log('\n[10] 反向探针：去掉「审批期间暂停计时」，[3] 必须判红');
  const supervisorPath = path.resolve(process.cwd(), 'server/engine/supervisor.ts');
  const original = fs.readFileSync(supervisorPath, 'utf8');

  // 「审批期间暂停计时」由**两处**共同实现，探针必须两处都退掉，否则退一半
  // 仍然绿（第一版探针只改了 armIdle 的守卫，实测 exit=0 —— 这就是假探针）：
  //   ① permission_request 分支里的 disarmIdle()：把已经挂着的空闲计时撤掉；
  //   ② armIdle() 里的守卫：审批未答复期间不再重新计时。
  const mutations: ReadonlyArray<readonly [string, string]> = [
    ['pendingPermissions.add(ev.requestId);\n              disarmIdle();', 'pendingPermissions.add(ev.requestId);'],
    ['if (pendingPermissions.size > 0) return;', 'if (pendingPermissions.size > 0 && false) return;'],
  ];
  let mutated = original;
  const missing: string[] = [];
  for (const [from, to] of mutations) {
    if (!mutated.includes(from)) missing.push(from.split('\n')[0]);
    mutated = mutated.replace(from, to);
  }
  if (missing.length || mutated === original) {
    say('探针锚点全部存在（源码改动后本段必须同步更新）', false, `找不到：${missing.join(' / ') || '无变化'}`);
    return;
  }

  let restored = false;
  const restore = (): void => {
    if (restored) return;
    fs.writeFileSync(supervisorPath, original, 'utf8');
    restored = fs.readFileSync(supervisorPath, 'utf8') === original;
  };
  process.once('exit', restore);

  try {
    fs.writeFileSync(supervisorPath, mutated, 'utf8');
    const child = spawnSync(process.execPath, ['--import', 'tsx', fileURLToPath(import.meta.url), '--only=approval'], {
      cwd: process.cwd(),
      encoding: 'utf8',
      timeout: 120_000,
      env: { ...process.env, OPC_ENGINE_PROBE_CHILD: '1' },
    });
    const out = `${child.stdout ?? ''}${child.stderr ?? ''}`;
    const redOnApproval = /✗ .*30 分钟后任务仍在等审批/.test(out) || /✗ .*审批期间没有挂着的计时器/.test(out);
    say('探针有效：去掉暂停后 [3] 真变红', child.status !== 0 && redOnApproval, `exit=${child.status}`);
    say('探针只在目标处退化（不是整段跑不起来）', /\[3\] V3/.test(out), out.split('\n').slice(0, 2).join(' | '));
  } finally {
    restore();
    process.removeListener('exit', restore);
  }
  say('源码已逐字节还原', restored);

  // ── 探针 2：Codex 端口的两个不变量 ────────────────────────────────────────
  //
  // 为什么还要第二个：上面那条只证明「审批暂停计时」这一条判据真的会红。
  // [12] 段是 P3 新加的，必须同样证明它会红 —— 否则新增的 45 项全绿可能只是
  // 因为断言写成了恒真。这里退两个**语义不同**的地方：
  //   ① 去掉增量去重 → 同一段输出出现两次（12-6 的「只出现一次」必须红）；
  //   ② 去掉 developerInstructions → 系统追加丢失（12-5 必须红）。
  const codexPath = path.resolve(process.cwd(), 'server/engine/ports/codex-appserver.ts');
  const codexOriginal = fs.readFileSync(codexPath, 'utf8');
  const dedupeLine = 'if (typeof params.itemId === \'string\') deltaItems.add(params.itemId);';
  const appendLine =
    '...(ctx.systemAppend?.trim() ? { developerInstructions: ctx.systemAppend.trim() } : {}),';
  let codexMutated = codexOriginal;
  const codexMissing: string[] = [];
  for (const from of [dedupeLine, appendLine]) {
    if (!codexMutated.includes(from)) codexMissing.push(from.slice(0, 40));
    codexMutated = codexMutated.split(from).join('');
  }
  if (codexMissing.length || codexMutated === codexOriginal) {
    say('Codex 探针锚点全部存在（端口改动后本段必须同步更新）', false, codexMissing.join(' / ') || '无变化');
    return;
  }

  let codexRestored = false;
  const restoreCodex = (): void => {
    if (codexRestored) return;
    fs.writeFileSync(codexPath, codexOriginal, 'utf8');
    codexRestored = fs.readFileSync(codexPath, 'utf8') === codexOriginal;
  };
  process.once('exit', restoreCodex);
  try {
    fs.writeFileSync(codexPath, codexMutated, 'utf8');
    const child = spawnSync(process.execPath, ['--import', 'tsx', fileURLToPath(import.meta.url), '--only=codex'], {
      cwd: process.cwd(),
      encoding: 'utf8',
      timeout: 180_000,
      env: { ...process.env, OPC_ENGINE_PROBE_CHILD: '1' },
    });
    const out = `${child.stdout ?? ''}${child.stderr ?? ''}`;
    const redOnDedupe = /✗ 命令输出只出现一次/.test(out);
    const redOnAppend = /✗ 系统追加落到 developerInstructions/.test(out);
    say('探针有效：去掉增量去重后 [12] 真变红', child.status !== 0 && redOnDedupe, `exit=${child.status}`);
    say('探针有效：去掉系统追加后 [12] 真变红', child.status !== 0 && redOnAppend, `exit=${child.status}`);
  } finally {
    restoreCodex();
    process.removeListener('exit', restoreCodex);
  }
  say('Codex 端口源码已逐字节还原', codexRestored);

  // ── 探针 3：SDK 端口的「审批不设上限」──────────────────────────────────────
  const sdkPath = path.resolve(process.cwd(), 'server/engine/ports/sdk.ts');
  const sdkOriginal = fs.readFileSync(sdkPath, 'utf8');
  const noExpiryLine = 'expiresInMs: 0,';
  if (!sdkOriginal.includes(noExpiryLine)) {
    say('SDK 探针锚点存在（端口改动后本段必须同步更新）', false, noExpiryLine);
    return;
  }
  const sdkMutated = sdkOriginal.replace(noExpiryLine, 'expiresInMs: 300000,');
  let sdkRestored = false;
  const restoreSdk = (): void => {
    if (sdkRestored) return;
    fs.writeFileSync(sdkPath, sdkOriginal, 'utf8');
    sdkRestored = fs.readFileSync(sdkPath, 'utf8') === sdkOriginal;
  };
  process.once('exit', restoreSdk);
  try {
    fs.writeFileSync(sdkPath, sdkMutated, 'utf8');
    const child = spawnSync(process.execPath, ['--import', 'tsx', fileURLToPath(import.meta.url), '--only=sdk'], {
      cwd: process.cwd(),
      encoding: 'utf8',
      timeout: 180_000,
      env: { ...process.env, OPC_ENGINE_PROBE_CHILD: '1' },
    });
    const out = `${child.stdout ?? ''}${child.stderr ?? ''}`;
    say('探针有效：恢复 5 分钟审批超时后 [13] 真变红',
      child.status !== 0 && /✗ 审批事件不带 expiresAt/.test(out), `exit=${child.status}`);
  } finally {
    restoreSdk();
    process.removeListener('exit', restoreSdk);
  }
  say('SDK 端口源码已逐字节还原', sdkRestored);

  // ── 探针 4：CLI 端口的续接令牌提取 ─────────────────────────────────────────
  const cliPortPath = path.resolve(process.cwd(), 'server/engine/ports/cli.ts');
  const cliOriginal = fs.readFileSync(cliPortPath, 'utf8');
  const tokenLine = '            if (t && t !== token) {';
  if (!cliOriginal.includes(tokenLine)) {
    say('CLI 探针锚点存在（端口改动后本段必须同步更新）', false, tokenLine);
    return;
  }
  const cliMutated = cliOriginal.replace(tokenLine, '            if (false && t !== token) {');
  let cliRestored = false;
  const restoreCliPort = (): void => {
    if (cliRestored) return;
    fs.writeFileSync(cliPortPath, cliOriginal, 'utf8');
    cliRestored = fs.readFileSync(cliPortPath, 'utf8') === cliOriginal;
  };
  process.once('exit', restoreCliPort);
  try {
    fs.writeFileSync(cliPortPath, cliMutated, 'utf8');
    const child = spawnSync(process.execPath, ['--import', 'tsx', fileURLToPath(import.meta.url), '--only=clihttp'], {
      cwd: process.cwd(),
      encoding: 'utf8',
      timeout: 180_000,
      env: { ...process.env, OPC_ENGINE_PROBE_CHILD: '1' },
    });
    const out = `${child.stdout ?? ''}${child.stderr ?? ''}`;
    say('探针有效：去掉续接令牌提取后 [14] 真变红',
      child.status !== 0 && /✗ 从结构化输出提取续接令牌/.test(out), `exit=${child.status}`);
  } finally {
    restoreCliPort();
    process.removeListener('exit', restoreCliPort);
  }
  say('CLI 端口源码已逐字节还原', cliRestored);

  // ── 探针 5：v2 接管已有台账行（不能 DO NOTHING）────────────────────────────
  const storePath = path.resolve(process.cwd(), 'server/engine/run-store.ts');
  const storeOriginal = fs.readFileSync(storePath, 'utf8');
  const conflictLine = 'ON CONFLICT(id) DO UPDATE SET';
  if (!storeOriginal.includes(conflictLine)) {
    say('台账探针锚点存在（run-store 改动后本段必须同步更新）', false, conflictLine);
    return;
  }
  const storeMutated = storeOriginal.replace(conflictLine, 'ON CONFLICT(id) DO NOTHING --');
  let storeRestored = false;
  const restoreStore = (): void => {
    if (storeRestored) return;
    fs.writeFileSync(storePath, storeOriginal, 'utf8');
    storeRestored = fs.readFileSync(storePath, 'utf8') === storeOriginal;
  };
  process.once('exit', restoreStore);
  try {
    fs.writeFileSync(storePath, storeMutated, 'utf8');
    const child = spawnSync(process.execPath, ['--import', 'tsx', fileURLToPath(import.meta.url), '--only=ledger'], {
      cwd: process.cwd(),
      encoding: 'utf8',
      timeout: 180_000,
      env: { ...process.env, OPC_ENGINE_PROBE_CHILD: '1' },
    });
    const out = `${child.stdout ?? ''}${child.stderr ?? ''}`;
    say('探针有效：改成 DO NOTHING 后 [15] 真变红',
      child.status !== 0 && /✗ 同一行被接管为 v2/.test(out), `exit=${child.status}`);
  } finally {
    restoreStore();
    process.removeListener('exit', restoreStore);
  }
  say('run-store.ts 已逐字节还原', storeRestored);

  // ── 探针 6：ACP 端口不显式下发 provider 路由 → [11] 必须判红 ──────────────
  const acpPath = path.resolve(process.cwd(), 'server/engine/ports/acp.ts');
  const acpOriginal = fs.readFileSync(acpPath, 'utf8');
  // 只退化「下发动作」，保留归属闸：否则「不认的路由被拒」那条测试不再抛错，
  // 子进程会挂在 waitForExit() 上直到超时（exit=null 的假红），判据不够干净。
  const routeAnchor = `        await wire.request(application.method, {
          sessionId,
          ...application.params,
          ...(optionValue ? { value: optionValue } : {}),
        });`;
  if (!acpOriginal.includes(routeAnchor)) {
    say('ACP 路由探针锚点存在（acp.ts 改动后本段必须同步更新）', false, routeAnchor);
    return;
  }
  const acpMutated = acpOriginal.replace(routeAnchor, '        // [probe] 下发被退化');
  let acpRestored = false;
  const restoreAcp = (): void => {
    if (acpRestored) return;
    fs.writeFileSync(acpPath, acpOriginal, 'utf8');
    acpRestored = fs.readFileSync(acpPath, 'utf8') === acpOriginal;
  };
  process.once('exit', restoreAcp);
  try {
    fs.writeFileSync(acpPath, acpMutated, 'utf8');
    const child = spawnSync(process.execPath, ['--import', 'tsx', fileURLToPath(import.meta.url), '--only=acp'], {
      cwd: process.cwd(),
      encoding: 'utf8',
      timeout: 180_000,
      env: { ...process.env, OPC_ENGINE_PROBE_CHILD: '1' },
    });
    const out = `${child.stdout ?? ''}${child.stderr ?? ''}`;
    say('探针有效：去掉 provider 下发后 [11] 真变红',
      child.status !== 0 && /✗ provider 路由触发 session\/set_config_option/.test(out), `exit=${child.status}`);
  } finally {
    restoreAcp();
    process.removeListener('exit', restoreAcp);
  }
  say('ports/acp.ts 已逐字节还原', acpRestored);

  // ── 探针 7：turn-runner 不再启动 v2 Run → [16] 必须判红 ──────────────────
  const runnerPath = path.resolve(process.cwd(), 'server/turn-runner.ts');
  const runnerOriginal = fs.readFileSync(runnerPath, 'utf8');
  const runAnchor = 'portRunRef = startPortRun(engineSvc, {';
  if (!runnerOriginal.includes(runAnchor)) {
    say('群聊迁 Run 探针锚点存在（turn-runner 改动后本段必须同步更新）', false, runAnchor);
    return;
  }
  // 退化成「永远不启动 v2」——等价于把群聊改回 v1，[16] 必须红
  const runnerMutated = runnerOriginal.replace(runAnchor, 'portRunRef = null && startPortRun(engineSvc, {');
  let runnerRestored = false;
  const restoreRunner = (): void => {
    if (runnerRestored) return;
    fs.writeFileSync(runnerPath, runnerOriginal, 'utf8');
    runnerRestored = fs.readFileSync(runnerPath, 'utf8') === runnerOriginal;
  };
  process.once('exit', restoreRunner);
  try {
    fs.writeFileSync(runnerPath, runnerMutated, 'utf8');
    const child = spawnSync(process.execPath, ['--import', 'tsx', fileURLToPath(import.meta.url), '--only=groupruns'], {
      cwd: process.cwd(),
      encoding: 'utf8',
      timeout: 120_000,
      env: { ...process.env, OPC_ENGINE_PROBE_CHILD: '1' },
    });
    const out = `${child.stdout ?? ''}${child.stderr ?? ''}`;
    say('探针有效：群聊不启动 v2 Run 后 [16] 真变红',
      child.status !== 0 && /✗ turn-runner 一棒复用 runId 启动 Run/.test(out), `exit=${child.status}`);
  } finally {
    restoreRunner();
    process.removeListener('exit', restoreRunner);
  }
  say('turn-runner.ts 已逐字节还原', runnerRestored);

  // ── 探针 8：scheduler 不再传预算 → [16] 必须判红 ─────────────────────────
  const schedPath = path.resolve(process.cwd(), 'server/scheduler.ts');
  const schedOriginal = fs.readFileSync(schedPath, 'utf8');
  const schedAnchor = 'budgetMs: RUN_BUDGET_MS,';
  if (!schedOriginal.includes(schedAnchor)) {
    say('预算探针锚点存在（scheduler 改动后本段必须同步更新）', false, schedAnchor);
    return;
  }
  const schedMutated = schedOriginal.replaceAll(schedAnchor, '// [probe] 预算被退化');
  let schedRestored = false;
  const restoreSched = (): void => {
    if (schedRestored) return;
    fs.writeFileSync(schedPath, schedOriginal, 'utf8');
    schedRestored = fs.readFileSync(schedPath, 'utf8') === schedOriginal;
  };
  process.once('exit', restoreSched);
  try {
    fs.writeFileSync(schedPath, schedMutated, 'utf8');
    const child = spawnSync(process.execPath, ['--import', 'tsx', fileURLToPath(import.meta.url), '--only=groupruns'], {
      cwd: process.cwd(),
      encoding: 'utf8',
      timeout: 120_000,
      env: { ...process.env, OPC_ENGINE_PROBE_CHILD: '1' },
    });
    const out = `${child.stdout ?? ''}${child.stderr ?? ''}`;
    say('探针有效：scheduler 不传预算后 [16] 真变红',
      child.status !== 0 && /✗ scheduler 请求体带 budgetMs/.test(out), `exit=${child.status}`);
  } finally {
    restoreSched();
    process.removeListener('exit', restoreSched);
  }
  say('scheduler.ts 已逐字节还原', schedRestored);
}

// ════════════════════════════════════════════════════════════════════════════

async function main(): Promise<void> {
  console.log('=== 引擎骨架闸门（假时钟 + :memory:）===');
  // [11] 会经 ports/acp.ts → permission-grants.ts 打开数据库。先指到临时目录，
  // 否则闸门会读写用户真实的 data/chat.db（这是不该发生的事）。
  // 无条件覆盖：闸门绝不读写用户真实的 data/chat.db，哪怕外部环境设了它。
  process.env.OPC_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'opc-engine-'));
  if (want('switch')) await sectionSwitch();
  if (want('static')) sectionStatic();
  if (want('long')) await sectionLongRun();
  if (want('approval')) await sectionApproval();
  if (want('idle')) await sectionIdle();
  if (want('budget')) await sectionBudgetCancel();
  if (want('retry')) await sectionRetry();
  if (want('subscribe')) await sectionSubscribe();
  if (want('mutex')) await sectionMutex();
  if (want('routes')) await sectionRoutes();
  if (want('acp')) await sectionAcpPort();
  if (want('codex')) await sectionCodexPort();
  if (want('sdk')) await sectionSdkPorts();
  if (want('clihttp')) await sectionCliHttpPorts();
  if (want('ledger')) await sectionLedgerUnify();
  if (want('groupruns')) sectionGroupRuns();
  if (want('ports')) await sectionPortCoverage();
  if (want('ordinal')) await sectionOrdinalDedup();
  if (want('probe')) sectionReverseProbe();

  console.log('');
  if (failures.length) {
    console.log(`✗ ${failures.length} 项失败：`);
    for (const f of failures) console.log(`   · ${f}`);
    console.log(`ENGINE-SKELETON EXIT=1（通过 ${pass}，失败 ${failures.length}）`);
    process.exitCode = 1;
    return;
  }
  console.log(`✓ 全部通过（${pass} 项）`);
  console.log('ENGINE-SKELETON EXIT=0');
}

void main();
