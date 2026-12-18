/**
 * 自动备份（P0-07）：把 chat.db 定期/关键节点备一份到 `data/backups/`。
 *
 * ## 为什么用 VACUUM INTO 而不是直接复制文件
 *
 * chat.db 跑在 WAL 模式下，未 checkpoint 的事务只在 `-wal` 里。直接
 * copyFile 主文件会备出「少了最近一批提交」的不一致副本（甚至少表）。
 * `VACUUM INTO` 由 SQLite 自己读一致性快照写出独立文件：包含 WAL 里已提交
 * 的内容、不带 -wal/-shm 附属文件、目标是一个可直接打开的标准库。
 *
 * ## 备份点与轮转
 *
 *   · `startup`：每次启动、迁移/建表**之前**（此时结构还是上一版，出问题可回退）；
 *   · `init`：全新数据目录首次建表后（保证新装用户也有一份可用的基线备份）；
 *   · `update`：桌面版替换 app.asar 之前（由 electron/updater 调用）。
 *
 * 保留最近 `BACKUP_RETENTION` 份（写死，设置页显示这个数字），超出按新旧轮转。
 * 失败**不阻断启动**：错误写进 `backups/status.json` 并打到 stderr，
 * 设置页与 `/api/health` 能看到最近一次失败原因。
 *
 * 本模块刻意不 import db.ts（db.ts 在模块求值时会打开真实数据库）：
 * 只依赖 fs / path / node:sqlite，electron 主进程与闸门都能直接复用。
 */
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const BACKUP_DIR_NAME = 'backups';
/** 保留最近多少份备份（写死；设置页展示这个数字，不另设可配项） */
export const BACKUP_RETENTION = 5;
export type BackupReason = 'startup' | 'init' | 'update';

export interface BackupRecord {
  /** 文件名（chat-<stamp>-<reason>.db） */
  name: string;
  /** 绝对路径 */
  file: string;
  /** 大小（字节） */
  size: number;
  /** 文件时间（ISO） */
  at: string;
  /** 备份点：startup / init / update / 其它（从文件名解析） */
  reason: string;
}

export interface BackupStatus {
  /** 保留份数（写死） */
  retention: number;
  /** 备份目录绝对路径 */
  dir: string;
  /** 现有备份（新 → 旧） */
  backups: BackupRecord[];
  /** 最近一次成功备份时间；没有备份为 null */
  lastBackupAt: string | null;
  /** 最近一次失败原因；最近一次备份成功后清空 */
  lastError: string | null;
  lastErrorAt: string | null;
}

const BACKUP_FILE_RE = /^chat-\d{8}-\d{6}-\d{3}-[a-z]+(-\d+)?\.db$/;

function pad(n: number, len = 2): string {
  return String(n).padStart(len, '0');
}

function stampOf(d: Date): string {
  return (
    `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}` +
    `-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}` +
    `-${pad(d.getMilliseconds(), 3)}`
  );
}

export function backupDirOf(dataDir: string): string {
  return path.join(dataDir, BACKUP_DIR_NAME);
}

function statusFileOf(dataDir: string): string {
  return path.join(backupDirOf(dataDir), 'status.json');
}

function writeStatus(dataDir: string, patch: { lastError: string | null; lastErrorAt: string | null }): void {
  try {
    fs.mkdirSync(backupDirOf(dataDir), { recursive: true });
    fs.writeFileSync(statusFileOf(dataDir), JSON.stringify(patch, null, 2), 'utf8');
  } catch {
    /* 状态文件写不了不该影响备份/启动本身 */
  }
}

function readStatusFile(dataDir: string): { lastError: string | null; lastErrorAt: string | null } {
  try {
    const raw = JSON.parse(fs.readFileSync(statusFileOf(dataDir), 'utf8')) as Record<string, unknown>;
    return {
      lastError: typeof raw.lastError === 'string' ? raw.lastError : null,
      lastErrorAt: typeof raw.lastErrorAt === 'string' ? raw.lastErrorAt : null,
    };
  } catch {
    return { lastError: null, lastErrorAt: null };
  }
}

/** 列出现有备份（新 → 旧）。目录不存在/读不了返回空数组，不抛。 */
export function listBackups(dataDir: string): BackupRecord[] {
  const dir = backupDirOf(dataDir);
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir).filter(n => BACKUP_FILE_RE.test(n));
  } catch {
    return [];
  }
  const records: BackupRecord[] = [];
  for (const name of names) {
    const file = path.join(dir, name);
    try {
      const st = fs.statSync(file);
      const m = /^chat-\d{8}-\d{6}-\d{3}-([a-z]+)/.exec(name);
      records.push({
        name,
        file,
        size: st.size,
        at: st.mtime.toISOString(),
        reason: m?.[1] ?? 'unknown',
      });
    } catch {
      /* 文件刚被轮转掉：忽略 */
    }
  }
  // 文件名里的时间戳可字典序排序（定长零填充）
  records.sort((a, b) => b.name.localeCompare(a.name));
  return records;
}

/** 读取备份状态（给设置页 / health 用）。 */
export function readBackupStatus(dataDir: string): BackupStatus {
  const backups = listBackups(dataDir);
  const { lastError, lastErrorAt } = readStatusFile(dataDir);
  return {
    retention: BACKUP_RETENTION,
    dir: backupDirOf(dataDir),
    backups,
    lastBackupAt: backups[0]?.at ?? null,
    lastError,
    lastErrorAt,
  };
}

function rotateBackups(dataDir: string, retention: number): void {
  const backups = listBackups(dataDir);
  for (const old of backups.slice(Math.max(0, retention))) {
    try {
      fs.rmSync(old.file, { force: true });
    } catch {
      /* 删不掉就留到下次轮转 */
    }
  }
}

export type BackupResult =
  | { ok: true; backup: BackupRecord; rotated: number }
  | { ok: false; error: string };

/**
 * 备一份 chat.db 到 `data/backups/`。
 *
 * 不抛错（调用点都在启动/更新关键路径上，备份失败不能把主流程带崩）：
 * 失败返回 `{ ok: false, error }` 并记进 status.json。调用方负责打日志。
 *
 * `conn` 可传已打开的 DatabaseSync（如 db.ts 初始化后自带的句柄）；不传则
 * 临时开一个连接（设 busy_timeout，避免与运行中的服务连接相撞）。
 */
export function backupDatabase(
  dbFile: string,
  dataDir: string,
  reason: BackupReason,
  opts: { now?: Date; retention?: number; conn?: DatabaseSync } = {}
): BackupResult {
  const now = opts.now ?? new Date();
  const retention = opts.retention ?? BACKUP_RETENTION;
  const dir = backupDirOf(dataDir);
  try {
    if (!fs.existsSync(dbFile)) {
      return { ok: false, error: `数据库文件不存在：${dbFile}` };
    }
    fs.mkdirSync(dir, { recursive: true });
    const base = `chat-${stampOf(now)}-${reason}`;
    let name = `${base}.db`;
    let n = 1;
    while (fs.existsSync(path.join(dir, name))) {
      name = `${base}-${n}.db`;
      n += 1;
    }
    const target = path.join(dir, name);
    const escaped = target.replace(/'/g, "''");
    const ownConn = !opts.conn;
    const conn = opts.conn ?? new DatabaseSync(dbFile);
    try {
      if (ownConn) conn.exec('PRAGMA busy_timeout = 5000');
      conn.exec(`VACUUM INTO '${escaped}'`);
    } finally {
      if (ownConn) {
        try {
          conn.close();
        } catch {
          /* 关闭失败不影响已写出的备份 */
        }
      }
    }
    // 自证：备份必须能被 SQLite 打开且不是空库（否则不如没有，免得用户以为有救）
    const check = new DatabaseSync(target, { readOnly: true });
    let tableCount = 0;
    try {
      const row = check.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table'").get() as
        | { n: number | bigint }
        | undefined;
      tableCount = Number(row?.n ?? 0);
    } finally {
      try {
        check.close();
      } catch {
        /* ignore */
      }
    }
    if (tableCount === 0) {
      try {
        fs.rmSync(target, { force: true });
      } catch {
        /* ignore */
      }
      throw new Error('备份校验失败：备份文件里没有任何表');
    }
    const before = listBackups(dataDir).length;
    rotateBackups(dataDir, retention);
    const after = listBackups(dataDir).length;
    writeStatus(dataDir, { lastError: null, lastErrorAt: null });
    const st = fs.statSync(target);
    const backup: BackupRecord = {
      name,
      file: target,
      size: st.size,
      at: st.mtime.toISOString(),
      reason,
    };
    return { ok: true, backup, rotated: Math.max(0, before + 1 - after) };
  } catch (e) {
    const error = (e as Error).message || String(e);
    writeStatus(dataDir, { lastError: error, lastErrorAt: now.toISOString() });
    return { ok: false, error };
  }
}
