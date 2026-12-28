/**
 * 第 4 轮闸门：持久化与崩溃恢复（R-17 / R-18 / R-19）。
 *
 * 全程 `:memory:` 数据库 + 假时钟 + 假目录，不碰真用户数据、不跑真 CLI：
 *   [1] R-17  v2 非终态 Run → interrupted（不自动重跑）；终态与旧 v1 行不动；幂等
 *   [2] R-18  群聊 running 任务 → blocked；active 槽位 → 目录在 = pending_review（回填改动清单）、
 *             目录没了 = abandoned；现场不删；单槽失败保守置 pending_review；幂等
 *   [3] R-19  审批台账 pending → approved / denied / expired / interrupted 四条收口路径；
 *             重启对账把 pending 置 interrupted 且**绝不自动批准**；已处理的不被覆盖；过期清理
 *   [4] 路由   对已中断 run 点停止、对已失效审批答复 → 如实说明 + 409
 *
 * 判据：末行 `RECOVERY EXIT=0`。
 * 用法：`npx tsx scripts/verify-recovery.ts [--only=r17|r18|r19|routes]`
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import express from 'express';
import type { AddressInfo } from 'node:net';
import type { AgentEvent } from '../server/agents/types.js';
import type { Clock, TimerHandle } from '../server/engine/clock.js';
import { RunStore } from '../server/engine/run-store.js';
import { RunService } from '../server/engine/service.js';
import { reconcileStartupState } from '../server/engine/recovery.js';
import { registerEngineRoutes } from '../server/engine/routes.js';
import { MockPort, type MockStep } from '../server/engine/ports/mock.js';
import type { OpenContext, PromptBlock, RunOutcome } from '../server/engine/types.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');

let pass = 0;
const failures: string[] = [];

function say(label: string, ok: boolean, detail?: string): void {
  if (ok) pass += 1;
  else failures.push(label + (detail ? ` — ${detail}` : ''));
  console.log(`  ${ok ? '✓' : '✗'} ${label}${detail ? ' — ' + detail : ''}`);
}

const ONLY = (process.argv.find(a => a.startsWith('--only=')) ?? '').slice('--only='.length);
const want = (section: string): boolean => !ONLY || ONLY === section;

// ── 假时钟（与 verify-engine-skeleton 同款：分片推进，避免事件顺序塌陷）──────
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

function fakeSleep(clock: FakeClock) {
  return (ms: number): Promise<void> =>
    new Promise<void>(resolve => {
      clock.after(ms, resolve);
    });
}

/** 等 done 落定；不能 unref（否则失败时进程提前退出、连失败汇总都不打 = 假绿） */
async function outcomeOf(done: Promise<RunOutcome>, realMs = 5000): Promise<RunOutcome | null> {
  let timer: NodeJS.Timeout | undefined;
  const guard = new Promise<null>(resolve => {
    timer = setTimeout(() => resolve(null), realMs);
  });
  const out = await Promise.race([done, guard]);
  if (timer) clearTimeout(timer);
  return out;
}

const openCtx = (sessionId: string): OpenContext => ({ sessionId, cwd: process.cwd() });
const input: PromptBlock[] = [{ type: 'text', text: 'go' }];

// ── 内存库：群聊表的 DDL 从 server/db.ts 源码里取（不复制一份，防漂移）────────
const DB_SRC = fs.readFileSync(path.join(REPO, 'server/db.ts'), 'utf8');

function ddlOf(table: string): string {
  const re = new RegExp(`CREATE TABLE IF NOT EXISTS ${table} \\([\\s\\S]*?\\n  \\);`);
  const m = DB_SRC.match(re);
  if (!m) throw new Error(`db.ts 里找不到 ${table} 的建表语句（DDL 可能已改格式）`);
  return m[0];
}

function makeDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  // 外键目标表（group_tasks/group_workspaces 的外键指向它们）；只建最小列
  db.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY); CREATE TABLE workspaces (id TEXT PRIMARY KEY);');
  db.exec(ddlOf('group_tasks'));
  db.exec(ddlOf('group_workspaces'));
  return db;
}

// ════════════════════════════════════════════════════════════════════════════
// [1] R-17：v2 非终态 Run → interrupted
// ════════════════════════════════════════════════════════════════════════════
function sectionR17(): void {
  console.log('\n[1] R-17：启动恢复把遗留 v2 Run 标为 interrupted（不自动重跑）');
  const db = makeDb();
  const store = new RunStore(db);
  const now = new Date('2026-12-28T10:00:00.000Z');
  const iso = now.toISOString();

  const nonTerminal = ['queued', 'starting', 'running', 'awaiting_permission'] as const;
  for (const st of nonTerminal) {
    store.create(`r-${st}`, 's1', 'mock', now);
    if (st !== 'queued') store.setState(`r-${st}`, st);
  }
  store.setResumeToken('r-awaiting_permission', 'tok-keep');
  const terminal = ['completed', 'failed', 'cancelled'] as const;
  for (const st of terminal) {
    store.create(`r-${st}`, 's1', 'mock', now);
    store.setState(`r-${st}`, st, { now });
  }
  const doneAtBefore = store.get('r-completed')?.finishedAt;
  // 旧 v1 行（engine 为空）：不归 R-17 管
  db.prepare(
    `INSERT INTO runs (id, session_id, agent_id, status, started_at) VALUES ('v1-old', 's1', 'mock', 'running', ?)`
  ).run(iso);

  const rep = reconcileStartupState({ db, store, now });
  say('R-17 四条非终态 v2 run 全部收口', rep.runs === 4, `runs=${rep.runs}`);
  for (const st of nonTerminal) {
    const row = store.get(`r-${st}`);
    say(
      `R-17 ${st} → interrupted（state/status/error_class 一致）`,
      row?.state === 'interrupted' &&
        row?.legacyStatus === 'interrupted' &&
        row?.errorClass === 'interrupted' &&
        !!row?.finishedAt,
      row ? `${row.state}/${row.legacyStatus}/${row.errorClass}/${row.finishedAt}` : 'null'
    );
  }
  const aw = store.get('r-awaiting_permission');
  say('R-17 文案诚实说明未自动重跑', /未自动重跑/.test(aw?.errorMessage ?? ''), aw?.errorMessage ?? '');
  say('R-17 保留续跑线索（resume_token 不被清）', aw?.resumeToken === 'tok-keep', String(aw?.resumeToken));

  for (const st of terminal) {
    const row = store.get(`r-${st}`);
    say(`R-17 终态 ${st} 不被改写`, row?.state === st && row?.errorClass === null, `${row?.state}/${row?.errorClass}`);
  }
  say('R-17 终态 completed 的 finished_at 不变', store.get('r-completed')?.finishedAt === doneAtBefore);

  const v1 = db.prepare(`SELECT status, engine, state FROM runs WHERE id = 'v1-old'`).get() as {
    status: string;
    engine: string | null;
    state: string | null;
  };
  say(
    'R-17 旧 v1 行不被 R-17 碰（engine 为空、status 仍 running）',
    v1.status === 'running' && v1.engine === null && v1.state === null,
    JSON.stringify(v1)
  );

  const rep2 = reconcileStartupState({ db, store, now });
  say('R-17 幂等：第二次对账 0 条', rep2.runs === 0, `runs=${rep2.runs}`);
  say('R-17 对账无告警', rep.errors.length === 0 && rep2.errors.length === 0, [...rep.errors, ...rep2.errors].join(';'));
}

// ════════════════════════════════════════════════════════════════════════════
// [2] R-18：群聊任务 / 隔离槽位对账
// ════════════════════════════════════════════════════════════════════════════
function sectionR18(): void {
  console.log('\n[2] R-18：群聊 running 任务 → blocked；active 槽位按目录是否存在收口');
  const db = makeDb();
  const store = new RunStore(db);
  const now = new Date('2026-12-28T11:00:00.000Z');
  const iso = now.toISOString();
  db.prepare('INSERT INTO sessions (id) VALUES (?)').run('s1');

  const insertTask = db.prepare(
    `INSERT INTO group_tasks (id, session_id, title, member_ids, status, created_at, updated_at)
     VALUES (?, 's1', ?, '["mock"]', ?, ?, ?)`
  );
  insertTask.run('t-run', '跑着的任务', 'running', iso, iso);
  insertTask.run('t-done', '已完成任务', 'completed', iso, iso);
  insertTask.run('t-review', '待审查任务', 'pending_review', iso, iso);

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'opc-recovery-'));
  const dirOk = path.join(root, 'w1');
  const dirGone = path.join(root, 'w2-gone');
  const dirNull = path.join(root, 'w3');
  const dirThrow = path.join(root, 'w5');
  for (const d of [dirOk, dirNull, dirThrow]) fs.mkdirSync(d, { recursive: true });

  const insertWs = db.prepare(
    `INSERT INTO group_workspaces
       (id, session_id, task_id, agent_id, dir, branch, status, changes_json, created_at, updated_at)
     VALUES (?, 's1', 't-run', 'mock', ?, ?, ?, ?, ?, ?)`
  );
  insertWs.run('w1', dirOk, 'b-w1', 'active', null, iso, iso);
  insertWs.run('w2', dirGone, 'b-w2', 'active', null, iso, iso);
  insertWs.run('w3', dirNull, 'b-w3', 'active', JSON.stringify(['old']), iso, iso);
  insertWs.run('w4', dirOk, 'b-w4', 'merged', null, iso, iso);
  insertWs.run('w5', dirThrow, 'b-w5', 'active', JSON.stringify(['keep']), iso, iso);

  const calls: string[] = [];
  const rep = reconcileStartupState({
    db,
    store,
    now,
    changedFiles: dir => {
      calls.push(dir);
      if (dir === dirNull) return null; // git 读不到
      if (dir === dirThrow) throw new Error('boom'); // 抛错 → 保守置 pending_review
      return [' M src/a.ts', '?? b.txt'];
    },
  });

  say('R-18 一条 running 任务收口', rep.groupTasks === 1, `tasks=${rep.groupTasks}`);
  say('R-18 四个 active 槽位收口（merged 不动）', rep.groupWorkspaces === 4, `workspaces=${rep.groupWorkspaces}`);
  say('R-18 对账无告警', rep.errors.length === 0, rep.errors.join(';'));

  const task = (id: string): string =>
    String((db.prepare('SELECT status FROM group_tasks WHERE id = ?').get(id) as { status: string }).status);
  say('R-18 running 任务 → blocked', task('t-run') === 'blocked', task('t-run'));
  say('R-18 completed 任务不动', task('t-done') === 'completed', task('t-done'));
  say('R-18 pending_review 任务不动', task('t-review') === 'pending_review', task('t-review'));

  type Ws = { status: string; changes_json: string | null };
  const ws = (id: string): Ws =>
    db.prepare('SELECT status, changes_json FROM group_workspaces WHERE id = ?').get(id) as unknown as Ws;

  const w1 = ws('w1');
  say(
    'R-18 目录还在 → pending_review 且回填改动清单',
    w1.status === 'pending_review' && w1.changes_json === JSON.stringify([' M src/a.ts', '?? b.txt']),
    `${w1.status} ${w1.changes_json}`
  );
  const w2 = ws('w2');
  say('R-18 目录没了 → abandoned（不伪造改动清单）', w2.status === 'abandoned' && w2.changes_json === null, JSON.stringify(w2));
  const w3 = ws('w3');
  say(
    'R-18 读不到改动清单 → 仍进 pending_review，保留原 changes_json',
    w3.status === 'pending_review' && w3.changes_json === JSON.stringify(['old']),
    JSON.stringify(w3)
  );
  const w4 = ws('w4');
  say('R-18 终态 merged 槽位不动', w4.status === 'merged', JSON.stringify(w4));
  const w5 = ws('w5');
  say(
    'R-18 读清单抛错 → 保守进 pending_review，保留原 changes_json',
    w5.status === 'pending_review' && w5.changes_json === JSON.stringify(['keep']),
    JSON.stringify(w5)
  );
  say(
    'R-18 现场目录一个不删',
    fs.existsSync(dirOk) && fs.existsSync(dirNull) && fs.existsSync(dirThrow)
  );
  say('R-18 缺失目录不调用改动清单', !calls.includes(dirGone), `calls=${calls.length}`);

  const rep2 = reconcileStartupState({ db, store, now, changedFiles: () => [] });
  say(
    'R-18 幂等：第二次 0 条、状态不变',
    rep2.groupTasks === 0 && rep2.groupWorkspaces === 0 && ws('w1').status === 'pending_review',
    `tasks=${rep2.groupTasks} ws=${rep2.groupWorkspaces}`
  );

  fs.rmSync(root, { recursive: true, force: true });
}

// ════════════════════════════════════════════════════════════════════════════
// [3] R-19：审批请求台账 + 重启失效（绝不自动批准）
// ════════════════════════════════════════════════════════════════════════════
interface CrashInfo {
  runId: string;
  requestId: string;
}

async function sectionR19(): Promise<CrashInfo> {
  console.log('\n[3] R-19：审批台账四条收口路径 + 重启失效（不自动批准）');
  const db = makeDb();
  const store = new RunStore(db);
  const clock = new FakeClock();
  const service = new RunService(store, { clock, idleMs: 15 * 60_000 });

  const permScript = (rid: string): MockStep[] => [
    { wait: 60_000 },
    { permission: rid, toolName: 'Bash' },
    { wait: 60_000 },
    { emit: { type: 'done' } as AgentEvent },
  ];

  // 19-1 用户允许 → approved
  {
    const port = new MockPort({ script: permScript('req-allow'), sleep: fakeSleep(clock) });
    const { runId, done } = service.start({
      sessionId: 's-a',
      agentId: 'mock',
      port,
      open: openCtx('s-a'),
      input,
    });
    await settle();
    await clock.advance(60_000, 1_000);
    const row = store.getPermissionRequest('req-allow');
    say(
      'R-19 审批到达即落台账 pending（带 run/会话/Agent/工具名）',
      row?.status === 'pending' &&
        row?.runId === runId &&
        row?.sessionId === 's-a' &&
        row?.agentId === 'mock' &&
        row?.toolName === 'Bash',
      JSON.stringify(row)
    );
    const hit = service.respondPermissionAnywhere('req-allow', { behavior: 'allow' });
    say('R-19 答复命中活 run', hit === 'mock', String(hit));
    const after = store.getPermissionRequest('req-allow');
    say('R-19 allow → approved 且带 resolved_at', after?.status === 'approved' && !!after?.resolvedAt, JSON.stringify(after));
    await clock.advance(120_000, 60_000);
    const out = await outcomeOf(done);
    say('R-19 allow 后任务照常完成', out?.state === 'completed', String(out?.state));
  }

  // 19-2 用户拒绝 → denied
  {
    const port = new MockPort({
      script: [
        { wait: 60_000 },
        { permission: 'req-deny', toolName: 'Write' },
        { emit: { type: 'done' } as AgentEvent },
      ],
      sleep: fakeSleep(clock),
    });
    const { done } = service.start({ sessionId: 's-d', agentId: 'mock', port, open: openCtx('s-d'), input });
    await settle();
    await clock.advance(60_000, 1_000);
    say('R-19(拒绝) 进入待审批', store.getPermissionRequest('req-deny')?.status === 'pending');
    service.respondPermissionAnywhere('req-deny', { behavior: 'deny', reasonCode: 'user_rejected' });
    const after = store.getPermissionRequest('req-deny');
    say('R-19 deny → denied', after?.status === 'denied' && !!after?.resolvedAt, JSON.stringify(after));
    await clock.advance(120_000, 60_000);
    await outcomeOf(done);
  }

  // 19-3 R-16 审批等待超时 → expired
  {
    const cT = new FakeClock();
    const svcT = new RunService(store, { clock: cT, idleMs: 15 * 60_000, permissionWaitMs: 10 * 60_000 });
    const port = new MockPort({
      script: [
        { wait: 60_000 },
        { permission: 'req-timeout', toolName: 'Bash' },
        { wait: 60_000 },
        { emit: { type: 'done' } as AgentEvent },
      ],
      sleep: fakeSleep(cT),
    });
    const { done } = svcT.start({ sessionId: 's-t', agentId: 'mock', port, open: openCtx('s-t'), input });
    await settle();
    await cT.advance(60_000, 1_000);
    say('R-19(超时) 进入待审批', store.getPermissionRequest('req-timeout')?.status === 'pending');
    await cT.advance(11 * 60_000, 10_000);
    const out = await outcomeOf(done);
    const after = store.getPermissionRequest('req-timeout');
    say('R-19(超时) 任务归类 permission_timeout', out?.errorClass === 'permission_timeout', String(out?.errorClass));
    say('R-19(超时) 台账 → expired', after?.status === 'expired' && !!after?.resolvedAt, JSON.stringify(after));
    const reply = port.replies.find(x => x.requestId === 'req-timeout')?.decision;
    say(
      'R-19(超时) 端口收到 deny(timeout)',
      reply?.behavior === 'deny' && reply?.reasonCode === 'timeout',
      JSON.stringify(reply)
    );
  }

  // 19-4 本轮收尾时仍挂着的审批 → interrupted（finish 收口）
  {
    const port = new MockPort({ script: permScript('req-cancel'), sleep: fakeSleep(clock) });
    const { runId, done } = service.start({ sessionId: 's-c', agentId: 'mock', port, open: openCtx('s-c'), input });
    await settle();
    await clock.advance(60_000, 1_000);
    say('R-19(收尾) 进入待审批', store.getPermissionRequest('req-cancel')?.status === 'pending');
    service.cancel(runId);
    const out = await outcomeOf(done);
    const after = store.getPermissionRequest('req-cancel');
    say('R-19(收尾) run 进入 cancelled', out?.state === 'cancelled', String(out?.state));
    say(
      'R-19(收尾) 挂着的审批 → interrupted（不留在 pending）',
      after?.status === 'interrupted' && !!after?.resolvedAt,
      JSON.stringify(after)
    );
  }

  // 19-5 模拟崩溃重启：pending 审批一律 interrupted，绝不自动批准
  let crash: CrashInfo = { runId: '', requestId: 'req-crash' };
  {
    const port = new MockPort({ script: permScript('req-crash'), sleep: fakeSleep(clock) });
    const { runId } = service.start({ sessionId: 's-x', agentId: 'mock', port, open: openCtx('s-x'), input });
    crash = { runId, requestId: 'req-crash' };
    await settle();
    await clock.advance(60_000, 1_000);
    say('R-19(崩溃) 崩溃前台账为 pending', store.getPermissionRequest('req-crash')?.status === 'pending');

    // 一条 8 天前已收口的旧记录：重启顺手清理
    const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString();
    db.prepare(
      `INSERT INTO permission_requests (request_id, run_id, status, created_at, resolved_at)
       VALUES ('req-old', 'r-old', 'approved', ?, ?)`
    ).run(old, old);

    const approvedBefore = (
      db.prepare(`SELECT request_id FROM permission_requests WHERE status = 'approved'`).all() as unknown as Array<{
        request_id: string;
      }>
    ).map(r => r.request_id);
    const rep = reconcileStartupState({ db, store, now: new Date(), changedFiles: () => [] });

    const after = store.getPermissionRequest('req-crash');
    say('R-19(崩溃) 重启后 pending → interrupted', after?.status === 'interrupted' && !!after?.resolvedAt, JSON.stringify(after));
    say('R-19(崩溃) 重启后 run 一并标 interrupted', store.get(runId)?.state === 'interrupted', String(store.get(runId)?.state));
    const approvedAfter = (
      db.prepare(`SELECT request_id FROM permission_requests WHERE status = 'approved'`).all() as unknown as Array<{
        request_id: string;
      }>
    ).map(r => r.request_id);
    say(
      'R-19(崩溃) 重启绝不自动批准（没有新增 approved）',
      approvedAfter.every(id => approvedBefore.includes(id)),
      `before=[${approvedBefore.join(',')}] after=[${approvedAfter.join(',')}]`
    );
    say('R-19(崩溃) 对账计数：1 条审批失效', rep.pendingPermissions === 1, `pendingPermissions=${rep.pendingPermissions}`);
    say('R-19(崩溃) 已处理的审批不被覆盖', store.getPermissionRequest('req-allow')?.status === 'approved');
    say('R-19(崩溃) 过期记录被清理', store.getPermissionRequest('req-old') === null && rep.prunedPermissions >= 1, `pruned=${rep.prunedPermissions}`);
    say('R-19(崩溃) 对账无告警', rep.errors.length === 0, rep.errors.join(';'));

    const rep2 = reconcileStartupState({ db, store, now: new Date(), changedFiles: () => [] });
    say('R-19(崩溃) 幂等：再对账 0 条失效', rep2.pendingPermissions === 0, `pendingPermissions=${rep2.pendingPermissions}`);
  }

  return crash;
}

// ════════════════════════════════════════════════════════════════════════════
// [4] 路由：已中断 run 的停止与审批答复
// ════════════════════════════════════════════════════════════════════════════
async function sectionRoutes(crash: CrashInfo): Promise<void> {
  console.log('\n[4] 路由：已中断 run 点停止 / 对已失效审批答复 → 如实说明 + 409');
  const db = makeDb();
  const store = new RunStore(db);
  const now = new Date('2026-12-28T12:00:00.000Z');
  // 造一条上一代遗留的等待审批 run + pending 审批
  store.create('r-dead', 's1', 'mock', now);
  store.setState('r-dead', 'awaiting_permission');
  store.recordPermissionRequest({ requestId: 'req-dead', runId: 'r-dead', sessionId: 's1', agentId: 'mock', toolName: 'Bash' });
  const rep = reconcileStartupState({ db, store, now, changedFiles: () => [] });
  say('路由夹具：启动对账已把遗留 run 与审批收口', rep.runs === 1 && rep.pendingPermissions === 1, JSON.stringify(rep));

  // 新进程的 service：没有任何活 run
  const service = new RunService(store, { idleMs: 15 * 60_000 });
  const app = express();
  app.use(express.json());
  registerEngineRoutes(app, { service });
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>(r => server.once('listening', () => r()));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const rc = await fetch(`${base}/api/v2/runs/r-dead/cancel`, { method: 'POST' });
    const jc = (await rc.json()) as { cancelled?: boolean; state?: string; reason?: string };
    say(
      '已中断 run 点停止：如实说明已中断（不假装正在停）',
      rc.status === 200 && jc.cancelled === false && jc.state === 'interrupted' && /中断/.test(jc.reason ?? ''),
      JSON.stringify(jc)
    );

    const rp = await fetch(`${base}/api/v2/runs/r-dead/permission`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ requestId: 'req-dead', decision: { behavior: 'allow' } }),
    });
    const jp = (await rp.json()) as { error?: string };
    say(
      '对已因重启失效的审批答复：409 且说明要重新发起',
      rp.status === 409 && /中断|失效/.test(jp.error ?? '') && /重新发起/.test(jp.error ?? ''),
      `status=${rp.status} ${JSON.stringify(jp)}`
    );

    // 未知 requestId 的文案不变（不误报「已中断」）
    const rp2 = await fetch(`${base}/api/v2/runs/r-dead/permission`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ requestId: 'req-nope', decision: { behavior: 'allow' } }),
    });
    const jp2 = (await rp2.json()) as { error?: string };
    say(
      '未知审批仍按「没有待处理请求」返回 409（不误报失效）',
      rp2.status === 409 && !/中断/.test(jp2.error ?? '') && /没有待处理/.test(jp2.error ?? ''),
      `status=${rp2.status} ${JSON.stringify(jp2)}`
    );

    // 防止未使用参数告警：crash 由调用方传入，这里只做存在性断言
    say('调用方拿到崩溃 run 信息', !!crash.runId && !!crash.requestId);
  } finally {
    await new Promise<void>(r => server.close(() => r()));
  }
}

// ════════════════════════════════════════════════════════════════════════════

async function main(): Promise<void> {
  console.log('verify-recovery：第 4 轮持久化与崩溃恢复（R-17 / R-18 / R-19）');
  if (want('r17')) sectionR17();
  if (want('r18')) sectionR18();
  let crash: CrashInfo = { runId: '', requestId: '' };
  if (want('r19')) crash = await sectionR19();
  if (want('routes')) await sectionRoutes(crash);

  console.log('');
  if (failures.length) {
    console.log(`✗ ${failures.length} 项失败：`);
    for (const f of failures) console.log(`   · ${f}`);
    console.log(`RECOVERY EXIT=1（通过 ${pass}，失败 ${failures.length}）`);
    process.exitCode = 1;
    return;
  }
  console.log(`✓ 全部通过（${pass} 项）`);
  console.log('RECOVERY EXIT=0');
}

void main();
