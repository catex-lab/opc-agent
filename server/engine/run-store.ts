/**
 * 重做 P1：Run 持久化（方案 §4.1）。
 *
 * 复用 M01 的 `runs` 台账表（只**加列**，不改既有列语义），新增 `run_events` 按
 * seq 存每一条 Agent 事件。界面重连一律从库回放 `seq > after`，不再依赖内存缓冲
 * 的保留时长（旧 run-hub 的 30 分钟清扫即「长任务断线接不回」的根源之一）。
 *
 * 数据库句柄由调用方注入：产品用 db.ts 的同一个 DatabaseSync，闸门用 `:memory:`。
 */
import type { DatabaseSync } from 'node:sqlite';
import type { AgentEvent } from '../agents/types.js';
import { isTerminal, legacyStatusOf } from './run-machine.js';
import type { RunErrorClass, RunState } from './types.js';

/** M01 原始 DDL（与 db.ts 逐字一致；IF NOT EXISTS 保证对已有库无副作用） */
const M01_RUNS_DDL = `
  CREATE TABLE IF NOT EXISTS runs (
    id          TEXT PRIMARY KEY,
    session_id  TEXT,
    agent_id    TEXT,
    status      TEXT NOT NULL DEFAULT 'running',
    started_at  TEXT NOT NULL,
    finished_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_runs_status ON runs(status);
`;

/** 引擎新增列：全部可空或带默认值，旧行不受影响 */
const ENGINE_COLUMNS: ReadonlyArray<readonly [string, string]> = [
  ['engine', 'engine TEXT'],
  ['state', 'state TEXT'],
  ['attempts', 'attempts INTEGER NOT NULL DEFAULT 0'],
  ['last_event_seq', 'last_event_seq INTEGER NOT NULL DEFAULT 0'],
  ['last_activity_at', 'last_activity_at TEXT'],
  ['resume_token', 'resume_token TEXT'],
  ['error_class', 'error_class TEXT'],
  ['error_message', 'error_message TEXT'],
  // R-21 批 3：DB 投影回落需要的元信息（老行全为 NULL，回落时安全降级）
  ['message_id', 'message_id TEXT'],
  ['model_effective', 'model_effective TEXT'],
  ['source', 'source TEXT'],
  ['capabilities_json', 'capabilities_json TEXT'],
];

/** 幂等建表 / 加列。可重复调用。 */
export function ensureEngineSchema(db: DatabaseSync): void {
  db.exec(M01_RUNS_DDL);
  const cols = new Set(
    (db.prepare('PRAGMA table_info(runs)').all() as unknown as Array<{ name: string }>).map(c => c.name)
  );
  for (const [name, ddl] of ENGINE_COLUMNS) {
    if (!cols.has(name)) db.exec(`ALTER TABLE runs ADD COLUMN ${ddl}`);
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS run_events (
      run_id TEXT    NOT NULL,
      seq    INTEGER NOT NULL,
      at     TEXT    NOT NULL,
      event  TEXT    NOT NULL,
      PRIMARY KEY (run_id, seq)
    );
    CREATE INDEX IF NOT EXISTS idx_runs_engine_state ON runs(engine, state);

    -- R-19：待审批请求台账（与持久授权 permission_grants 是两回事）。
    -- 只记录「某一次待答复请求」的生命周期：pending → approved / denied / expired / interrupted。
    -- 重启时所有 pending 一律置 interrupted（不自动批准、不静默消失）。
    CREATE TABLE IF NOT EXISTS permission_requests (
      request_id   TEXT PRIMARY KEY,
      run_id       TEXT NOT NULL,
      session_id   TEXT,
      agent_id     TEXT,
      tool_name    TEXT,
      status       TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'denied', 'expired', 'interrupted')),
      created_at   TEXT NOT NULL,
      resolved_at  TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_permission_requests_status ON permission_requests(status);
  `);
}

export interface RunRow {
  id: string;
  sessionId: string | null;
  agentId: string | null;
  state: RunState;
  legacyStatus: string;
  attempts: number;
  lastEventSeq: number;
  lastActivityAt: string | null;
  resumeToken: string | null;
  errorClass: RunErrorClass | null;
  errorMessage: string | null;
  messageId: string | null;
  modelEffective: string | null;
  source: string | null;
  capabilitiesJson: string | null;
  startedAt: string;
  finishedAt: string | null;
}

export interface StoredEvent {
  seq: number;
  at: string;
  event: AgentEvent;
}

export type PermissionRequestStatus = 'pending' | 'approved' | 'denied' | 'expired' | 'interrupted';

export interface PermissionRequestRow {
  requestId: string;
  runId: string;
  sessionId: string | null;
  agentId: string | null;
  toolName: string | null;
  status: PermissionRequestStatus;
  createdAt: string;
  resolvedAt: string | null;
}

type Raw = Record<string, unknown>;

const str = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));

function toRow(r: Raw): RunRow {
  return {
    id: String(r.id),
    sessionId: str(r.session_id),
    agentId: str(r.agent_id),
    state: (str(r.state) ?? 'interrupted') as RunState,
    legacyStatus: String(r.status ?? ''),
    attempts: Number(r.attempts ?? 0),
    lastEventSeq: Number(r.last_event_seq ?? 0),
    lastActivityAt: str(r.last_activity_at),
    resumeToken: str(r.resume_token),
    errorClass: str(r.error_class) as RunErrorClass | null,
    errorMessage: str(r.error_message),
    messageId: str(r.message_id),
    modelEffective: str(r.model_effective),
    source: str(r.source),
    capabilitiesJson: str(r.capabilities_json),
    startedAt: String(r.started_at),
    finishedAt: str(r.finished_at),
  };
}

export class RunStore {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
    ensureEngineSchema(db);
  }

  create(
    id: string,
    sessionId: string,
    agentId: string,
    now: Date = new Date(),
    meta?: {
      messageId?: string;
      modelEffective?: string;
      source?: string;
      capabilitiesJson?: string;
    }
  ): void {
    const iso = now.toISOString();
    this.db
      .prepare(
        `INSERT INTO runs (id, session_id, agent_id, status, started_at, engine, state, attempts, last_event_seq, last_activity_at,
                           message_id, model_effective, source, capabilities_json)
         VALUES (?, ?, ?, 'running', ?, 'v2', 'queued', 0, 0, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           engine = 'v2',
           status = 'running',
           state = 'queued',
           attempts = 0,
           last_event_seq = 0,
           last_activity_at = excluded.last_activity_at,
           started_at = excluded.started_at,
           message_id = COALESCE(excluded.message_id, runs.message_id),
           model_effective = COALESCE(excluded.model_effective, runs.model_effective),
           source = COALESCE(excluded.source, runs.source),
           capabilities_json = COALESCE(excluded.capabilities_json, runs.capabilities_json)`
      )
      .run(
        id, sessionId, agentId, iso, iso,
        meta?.messageId ?? null,
        meta?.modelEffective ?? null,
        meta?.source ?? null,
        meta?.capabilitiesJson ?? null
      );
  }

  setState(
    id: string,
    state: RunState,
    extra: { attempts?: number; errorClass?: RunErrorClass; errorMessage?: string; now?: Date } = {}
  ): void {
    const iso = (extra.now ?? new Date()).toISOString();
    this.db
      .prepare(
        `UPDATE runs SET
           state = ?,
           status = ?,
           attempts = COALESCE(?, attempts),
           error_class = COALESCE(?, error_class),
           error_message = COALESCE(?, error_message),
           finished_at = CASE WHEN ? = 1 THEN ? ELSE finished_at END
         WHERE id = ?`
      )
      .run(
        state,
        legacyStatusOf(state),
        extra.attempts ?? null,
        extra.errorClass ?? null,
        extra.errorMessage ?? null,
        isTerminal(state) ? 1 : 0,
        iso,
        id
      );
  }

  setResumeToken(id: string, token: string | null): void {
    this.db.prepare('UPDATE runs SET resume_token = ? WHERE id = ?').run(token, id);
  }

  /** 追加一条事件，返回它的 seq（从 1 起，严格递增）。 */
  appendEvent(id: string, event: AgentEvent, now: Date = new Date()): number {
    const row = this.db.prepare('SELECT last_event_seq AS seq FROM runs WHERE id = ?').get(id) as
      | Raw
      | undefined;
    if (!row) throw new Error(`run 不存在: ${id}`);
    const seq = Number(row.seq ?? 0) + 1;
    const iso = now.toISOString();
    this.db.exec('BEGIN');
    try {
      this.db
        .prepare('INSERT INTO run_events (run_id, seq, at, event) VALUES (?, ?, ?, ?)')
        .run(id, seq, iso, JSON.stringify(event));
      this.db
        .prepare('UPDATE runs SET last_event_seq = ?, last_activity_at = ? WHERE id = ?')
        .run(seq, iso, id);
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
    return seq;
  }

  eventsAfter(id: string, afterSeq: number): StoredEvent[] {
    const rows = this.db
      .prepare('SELECT seq, at, event FROM run_events WHERE run_id = ? AND seq > ? ORDER BY seq')
      .all(id, Math.max(0, Math.floor(afterSeq))) as unknown as Raw[];
    return rows.map(r => ({
      seq: Number(r.seq),
      at: String(r.at),
      event: JSON.parse(String(r.event)) as AgentEvent,
    }));
  }

  get(id: string): RunRow | null {
    const r = this.db.prepare("SELECT * FROM runs WHERE id = ? AND engine = 'v2'").get(id) as Raw | undefined;
    return r ? toRow(r) : null;
  }

  /**
   * 重启后待接回的 v2 run：state 非终态。注意 M01 的 sweepInterruptedRuns 会先把
   * status 改成 interrupted，但不碰 state——所以这里按 state 判，不按 status。
   */
  listUnfinished(): RunRow[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM runs WHERE engine = 'v2'
           AND state NOT IN ('completed', 'failed', 'cancelled')
         ORDER BY started_at`
      )
      .all() as unknown as Raw[];
    return rows.map(toRow);
  }

  /** 删除某个 run 的事件（会话删除时由调用方同步调用） */
  deleteEvents(id: string): void {
    this.db.prepare('DELETE FROM run_events WHERE run_id = ?').run(id);
  }

  /**
   * R-17：启动恢复 —— 把上一代进程遗留的 v2 非终态 Run 统一迁到 interrupted。
   *
   * 只动 `engine = 'v2'` 的行（旧 v1 行由 M01 的 sweepInterruptedRuns 只改
   * status，不碰 state/engine）；不覆盖 attempts / resume_token（保留将来续跑
   * 的线索），但把错误归类与文案写成诚实的「已中断、未自动重跑」。
   * 返回受影响行数（幂等：第二次调用为 0）。
   */
  reconcileInterruptedOnBoot(now: Date = new Date()): number {
    const iso = now.toISOString();
    const info = this.db
      .prepare(
        `UPDATE runs SET
           state = 'interrupted',
           status = 'interrupted',
           error_class = 'interrupted',
           error_message = ?,
           finished_at = COALESCE(finished_at, ?)
         WHERE engine = 'v2'
           AND state NOT IN ('completed', 'failed', 'cancelled', 'interrupted')`
      )
      .run('应用重启时任务未完成（已标记中断，未自动重跑）', iso);
    return Number(info.changes ?? 0);
  }

  // ── R-19：待审批请求台账 ──────────────────────────────────────────────

  /**
   * 记入一条待审批请求（`permission_request` 事件到达时调用）。
   * `ON CONFLICT DO NOTHING`：同一 requestId 重复到达不覆盖已处理状态。
   */
  recordPermissionRequest(
    input: {
      requestId: string;
      runId: string;
      sessionId?: string | null;
      agentId?: string | null;
      toolName?: string | null;
    },
    now: Date = new Date()
  ): void {
    const requestId = input.requestId?.trim();
    if (!requestId || !input.runId) return;
    this.db
      .prepare(
        `INSERT INTO permission_requests
           (request_id, run_id, session_id, agent_id, tool_name, status, created_at, resolved_at)
         VALUES (?, ?, ?, ?, ?, 'pending', ?, NULL)
         ON CONFLICT(request_id) DO NOTHING`
      )
      .run(
        requestId,
        input.runId,
        input.sessionId ?? null,
        input.agentId ?? null,
        input.toolName ?? null,
        now.toISOString()
      );
  }

  /**
   * 收口一条待审批请求。只允许 `pending → 终态`（已处理的不再被覆盖）。
   * 返回是否真的命中了一条 pending。
   */
  resolvePermissionRequest(
    requestId: string,
    status: Exclude<PermissionRequestStatus, 'pending'>,
    now: Date = new Date()
  ): boolean {
    const id = requestId?.trim();
    if (!id) return false;
    const info = this.db
      .prepare(
        `UPDATE permission_requests
           SET status = ?, resolved_at = ?
         WHERE request_id = ? AND status = 'pending'`
      )
      .run(status, now.toISOString(), id);
    return Number(info.changes ?? 0) > 0;
  }

  /** 启动恢复：所有仍 pending 的审批请求一律置 interrupted（绝不自动批准）。 */
  interruptPendingPermissions(now: Date = new Date()): number {
    const info = this.db
      .prepare(
        `UPDATE permission_requests
           SET status = 'interrupted', resolved_at = ?
         WHERE status = 'pending'`
      )
      .run(now.toISOString());
    return Number(info.changes ?? 0);
  }

  /** 清理已收口的旧审批记录：超过 retentionMs 或超过 maxResolved 条的最旧记录 */
  prunePermissionRequests(
    now: Date = new Date(),
    retentionMs = 7 * 24 * 60 * 60 * 1000,
    maxResolved = 2000
  ): number {
    const cutoff = new Date(now.getTime() - retentionMs).toISOString();
    const a = this.db
      .prepare(
        `DELETE FROM permission_requests
          WHERE status <> 'pending' AND resolved_at IS NOT NULL AND resolved_at < ?`
      )
      .run(cutoff);
    const b = this.db
      .prepare(
        `DELETE FROM permission_requests
          WHERE request_id IN (
            SELECT request_id FROM permission_requests
             WHERE status <> 'pending'
             ORDER BY COALESCE(resolved_at, created_at) DESC
             LIMIT -1 OFFSET ?
          )`
      )
      .run(maxResolved);
    return Number(a.changes ?? 0) + Number(b.changes ?? 0);
  }

  getPermissionRequest(requestId: string): PermissionRequestRow | null {
    const id = requestId?.trim();
    if (!id) return null;
    const r = this.db
      .prepare('SELECT * FROM permission_requests WHERE request_id = ?')
      .get(id) as Raw | undefined;
    if (!r) return null;
    return {
      requestId: String(r.request_id),
      runId: String(r.run_id),
      sessionId: str(r.session_id),
      agentId: str(r.agent_id),
      toolName: str(r.tool_name),
      status: String(r.status) as PermissionRequestStatus,
      createdAt: String(r.created_at),
      resolvedAt: str(r.resolved_at),
    };
  }
}
