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
  startedAt: string;
  finishedAt: string | null;
}

export interface StoredEvent {
  seq: number;
  at: string;
  event: AgentEvent;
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

  create(id: string, sessionId: string, agentId: string, now: Date = new Date()): void {
    const iso = now.toISOString();
    this.db
      .prepare(
        `INSERT INTO runs (id, session_id, agent_id, status, started_at, engine, state, attempts, last_event_seq, last_activity_at)
         VALUES (?, ?, ?, 'running', ?, 'v2', 'queued', 0, 0, ?)
         ON CONFLICT(id) DO UPDATE SET
           engine = 'v2',
           status = 'running',
           state = 'queued',
           attempts = 0,
           last_event_seq = 0,
           last_activity_at = excluded.last_activity_at,
           started_at = excluded.started_at`
      )
      .run(id, sessionId, agentId, iso, iso);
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
}
