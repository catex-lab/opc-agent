/**
 * 自动备份 + 隔离坏库可见闸门（P0-07 / P0-10 / V25-P1-1）。
 *
 * ## 覆盖
 *   [1] 备份模块：VACUUM INTO 快照可被 SQLite 打开、含 WAL 已提交数据、轮转到 ≤5 份
 *   [2] 全新数据目录启动真服务端：data/backups/ 有备份且可打开、表齐全；
 *       /api/health 带隔离计数/最近备份时间；/api/db-safety 可读
 *   [3] 人为损坏 chat.db 启动：隔离发生、新库可用；/api/db-safety 能看到隔离记录
 *       与启动隔离标记；备份失败不阻断启动且状态可见（lastError）
 *   [4] PORT 校验：非法 PORT 明确报错退出（不是晦涩系统错误）
 *   [5] 监听冲突：端口被占用时给出可读原因并非零退出
 *   [6] 静态接线：busy_timeout、退出 wal_checkpoint+close、更新替换前备份
 *
 * 运行：npx tsx scripts/verify-db-backup.ts
 */
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';

const ROOT = process.cwd();
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'opc-db-backup-'));
const TSX_CLI = path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');

const failures: string[] = [];
let total = 0;
function ok(cond: boolean, label: string, detail?: string) {
  total++;
  if (cond) console.log(`  ✓ ${label}${detail ? ` — ${detail}` : ''}`);
  else {
    console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`);
    failures.push(label);
  }
}
function eq(actual: unknown, expected: unknown, label: string) {
  total++;
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a === e) console.log(`  ✓ ${label}`);
  else {
    console.log(`  ✗ ${label}\n      实际: ${a}\n      期望: ${e}`);
    failures.push(label);
  }
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

async function waitReady(base: string, child: ChildProcess, timeoutMs = 60_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode != null) return false;
    try {
      const res = await fetch(`${base}/api/health`);
      if (res.ok) return true;
    } catch {
      /* 还没起来 */
    }
    await new Promise(r => setTimeout(r, 400));
  }
  return false;
}

function killTree(child: ChildProcess) {
  if (child.exitCode != null) return;
  const pid = child.pid;
  if (!pid) return;
  if (process.platform === 'win32') {
    spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  } else {
    child.kill('SIGTERM');
  }
}

interface ServerHandle {
  child: ChildProcess;
  log: () => string;
  base: string;
  stop: () => void;
}

async function startServer(dataDir: string, port: number): Promise<ServerHandle> {
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [TSX_CLI, 'server/index.ts'], {
    cwd: ROOT,
    windowsHide: true,
    env: { ...process.env, PORT: String(port), OPC_DATA_DIR: dataDir, NODE_OPTIONS: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout?.on('data', d => {
    log += String(d);
  });
  child.stderr?.on('data', d => {
    log += String(d);
  });
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    killTree(child);
  };
  return { child, log: () => log, base, stop };
}

const live: ServerHandle[] = [];
try {
  // ── [1] 备份模块 ──────────────────────────────────────────────────
  console.log('\n[1] 备份模块（VACUUM INTO + 轮转）');
  const { backupDatabase, listBackups, readBackupStatus, BACKUP_RETENTION } = await import('../server/db-backup.js');
  {
    const dir = path.join(TMP, 'unit');
    fs.mkdirSync(dir, { recursive: true });
    const dbFile = path.join(dir, 'chat.db');
    const conn = new DatabaseSync(dbFile);
    conn.exec('PRAGMA journal_mode = WAL');
    conn.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT)');
    conn.exec('CREATE TABLE messages (id TEXT PRIMARY KEY, content TEXT)');
    conn.prepare('INSERT INTO sessions VALUES (?, ?)').run('s1', '标题');
    conn.prepare('INSERT INTO messages VALUES (?, ?)').run('m1', '内容');
    // 备份时连接仍开着、WAL 里有已提交数据 —— 必须能备出完整副本
    const t0 = new Date(2026, 0, 1, 0, 0, 0, 0).getTime();
    const r = backupDatabase(dbFile, dir, 'startup', { now: new Date(t0) });
    ok(r.ok, '备份成功', r.ok ? r.backup.name : r.error);
    if (r.ok) {
      const check = new DatabaseSync(r.backup.file, { readOnly: true });
      eq((check.prepare('SELECT COUNT(*) AS n FROM sessions').get() as { n: number }).n, 1, '备份可被 SQLite 打开且含会话行');
      eq((check.prepare('SELECT content FROM messages').get() as { content: string }).content, '内容', '备份含 WAL 里已提交的数据');
      const tables = (check.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>).map(
        t => t.name
      );
      ok(tables.includes('sessions') && tables.includes('messages'), '备份表齐全');
      check.close();
    }
    conn.close();

    // 轮转：连续备 8 次，只留最近 BACKUP_RETENTION 份
    for (let i = 1; i <= 8; i++) {
      backupDatabase(dbFile, dir, 'startup', { now: new Date(t0 + i * 1000) });
    }
    const after = listBackups(dir);
    eq(after.length, BACKUP_RETENTION, `轮转：只保留最近 ${BACKUP_RETENTION} 份`);
    ok(
      /-000008-\d{3}-startup\.db$/.test(after[0].name) &&
        !after.some(b => /-000001-\d{3}-startup\.db$/.test(b.name)),
      '轮转：留下的是最新那批（最旧已被清掉）',
      after.map(b => b.name).join(', ')
    );
    const st = readBackupStatus(dir);
    eq(st.retention, BACKUP_RETENTION, '状态里的保留份数写死为常量');
    ok(!!st.lastBackupAt && st.lastError === null, '状态：最近备份时间有值、无错误');

    // 备份不存在的文件：失败但不抛
    const miss = backupDatabase(path.join(dir, 'nope.db'), dir, 'startup');
    ok(!miss.ok, '源文件不存在 → 返回失败而不抛错');
  }

  // ── [2] 全新数据目录启动 ──────────────────────────────────────────
  console.log('\n[2] 全新数据目录启动：有基线备份且可打开');
  {
    const dataDir = path.join(TMP, 'fresh');
    fs.mkdirSync(dataDir, { recursive: true });
    const port = await freePort();
    const srv = await startServer(dataDir, port);
    live.push(srv);
    const ready = await waitReady(srv.base, srv.child);
    ok(ready, '服务端启动并就绪', ready ? '' : srv.log().slice(-400));
    if (ready) {
      const backupDir = path.join(dataDir, 'backups');
      const files = fs.existsSync(backupDir)
        ? fs.readdirSync(backupDir).filter(n => /^chat-.*\.db$/.test(n))
        : [];
      ok(files.length >= 1, '全新数据目录启动后有备份文件', files.join(', '));
      if (files.length) {
        const check = new DatabaseSync(path.join(backupDir, files[0]), { readOnly: true });
        const tables = (check.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>).map(
          t => t.name
        );
        check.close();
        ok(
          ['sessions', 'messages', 'group_tasks', 'group_orchestration_ledger', 'trash'].every(t => tables.includes(t)),
          '备份可被 sqlite 打开且表齐全',
          `${tables.length} 张表`
        );
      }
      const health = (await (await fetch(`${srv.base}/api/health`)).json()) as Record<string, unknown>;
      ok(typeof health.lastBackupAt === 'string' && health.lastBackupAt !== '', '/api/health 带最近备份时间', String(health.lastBackupAt));
      eq(health.corruptArchives, 0, '/api/health 带隔离计数（0）');
      eq(health.backupRetention, BACKUP_RETENTION, '/api/health 带保留份数');
      const safety = (await (await fetch(`${srv.base}/api/db-safety`)).json()) as {
        corruptArchives: unknown[];
        bootQuarantine: unknown;
        backup: { backups: unknown[]; retention: number };
      };
      eq(safety.corruptArchives, [], '/api/db-safety 隔离列表为空');
      eq(safety.bootQuarantine, null, '/api/db-safety 无启动隔离');
      ok(safety.backup.backups.length >= 1 && safety.backup.retention === BACKUP_RETENTION, '/api/db-safety 带备份列表与保留份数');
    }
    srv.stop();
  }

  // ── [3] 损坏库启动：隔离可见 + 备份失败不阻断启动 ──────────────────
  console.log('\n[3] 损坏 chat.db 启动：隔离可见、新库可用');
  {
    const dataDir = path.join(TMP, 'corrupt');
    fs.mkdirSync(dataDir, { recursive: true });
    // 16KB 垃圾字节（非 SQLite 文件）
    const junk = Buffer.alloc(4096);
    for (let i = 0; i < junk.length; i++) junk[i] = (i * 37) % 251;
    fs.writeFileSync(path.join(dataDir, 'chat.db'), junk);

    const port = await freePort();
    const srv = await startServer(dataDir, port);
    live.push(srv);
    const ready = await waitReady(srv.base, srv.child);
    ok(ready, '损坏库启动后服务端仍可用（用新库）', ready ? '' : srv.log().slice(-400));
    if (ready) {
      const entries = fs.readdirSync(dataDir);
      const quarantine = entries.find(n => n.startsWith('corrupt-'));
      ok(!!quarantine, '隔离目录已生成', quarantine ?? '');
      const safety = (await (await fetch(`${srv.base}/api/db-safety`)).json()) as {
        corruptArchives: Array<{ dir: string; files: string[] }>;
        bootQuarantine: { dir: string; moved: string[] } | null;
        backup: { lastError: string | null; backups: unknown[] };
      };
      eq(safety.corruptArchives.length, 1, '界面接口能列出隔离记录');
      ok(
        !!safety.bootQuarantine && safety.bootQuarantine.dir === safety.corruptArchives[0]?.dir,
        '启动隔离标记带隔离目录（横幅据此显示）'
      );
      ok(
        safety.corruptArchives[0]?.files.includes('chat.db'),
        '隔离记录列出被移走的文件',
        safety.corruptArchives[0]?.files.join(', ')
      );
      const health = (await (await fetch(`${srv.base}/api/health`)).json()) as Record<string, unknown>;
      eq(health.corruptArchives, 1, '/api/health 隔离计数为 1');
      eq(health.quarantinedThisBoot, true, '/api/health 标记本次启动发生过隔离');
      ok(
        typeof health.lastBackupError === 'string' && health.lastBackupError.length > 0,
        '损坏库备份失败不阻断启动，且失败原因可见',
        String(health.lastBackupError).slice(0, 80)
      );
      // 新库能正常写入
      const created = await (
        await fetch(`${srv.base}/api/sessions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ title: '新库可用', agentId: 'workbuddy' }),
        })
      ).json();
      ok(!!created.session?.id, '隔离后新库可正常创建会话', String(created.session?.id));
    }
    srv.stop();
  }

  // ── [4] PORT 校验 ─────────────────────────────────────────────────
  console.log('\n[4] PORT 校验');
  {
    const bad = spawnSync(process.execPath, [TSX_CLI, 'server/index.ts'], {
      cwd: ROOT,
      env: { ...process.env, PORT: 'abc', OPC_DATA_DIR: path.join(TMP, 'badport'), NODE_OPTIONS: '' },
      encoding: 'utf8',
      timeout: 45_000,
      windowsHide: true,
    });
    ok(bad.status !== 0, '非法 PORT=abc → 非零退出', `status=${bad.status}`);
    ok(
      `${bad.stderr}\n${bad.stdout}`.includes('无效的 PORT'),
      '错误信息明确指出 PORT 非法',
      String(bad.stderr).slice(0, 160)
    );
    const tooBig = spawnSync(process.execPath, [TSX_CLI, 'server/index.ts'], {
      cwd: ROOT,
      env: { ...process.env, PORT: '70000', OPC_DATA_DIR: path.join(TMP, 'badport2'), NODE_OPTIONS: '' },
      encoding: 'utf8',
      timeout: 45_000,
      windowsHide: true,
    });
    ok(tooBig.status !== 0 && `${tooBig.stderr}\n${tooBig.stdout}`.includes('无效的 PORT'), '越界 PORT=70000 → 明确报错退出');
  }

  // ── [5] 端口被占用：可读原因 + 非零退出 ───────────────────────────
  console.log('\n[5] 监听冲突处理');
  {
    const port = await freePort();
    const blocker = net.createServer();
    await new Promise<void>(resolve => blocker.listen(port, '127.0.0.1', () => resolve()));
    const occupied = spawnSync(process.execPath, [TSX_CLI, 'server/index.ts'], {
      cwd: ROOT,
      env: { ...process.env, PORT: String(port), OPC_DATA_DIR: path.join(TMP, 'inuse'), NODE_OPTIONS: '' },
      encoding: 'utf8',
      timeout: 60_000,
      windowsHide: true,
    });
    await new Promise<void>(resolve => blocker.close(() => resolve()));
    const out = `${occupied.stderr}\n${occupied.stdout}`;
    ok(occupied.status !== 0, '端口被占用 → 非零退出', `status=${occupied.status}`);
    ok(
      out.includes('EADDRINUSE') && out.includes('监听失败'),
      '输出可读原因（EADDRINUSE / 监听失败）',
      out.slice(-200)
    );
  }

  // ── [6] 静态接线 ──────────────────────────────────────────────────
  console.log('\n[6] 静态接线');
  {
    const dbSrc = fs.readFileSync(path.join(ROOT, 'server/db.ts'), 'utf8');
    const idxSrc = fs.readFileSync(path.join(ROOT, 'server/index.ts'), 'utf8');
    const updSrc = fs.readFileSync(path.join(ROOT, 'electron/updater/index.ts'), 'utf8');
    ok(dbSrc.includes('PRAGMA busy_timeout = 5000'), 'db.ts 设置了 busy_timeout');
    const shutdownStart = idxSrc.indexOf('export function shutdown(');
    const shutdownBody = idxSrc.slice(shutdownStart, shutdownStart + 1400);
    ok(
      shutdownBody.includes('wal_checkpoint(TRUNCATE)') && shutdownBody.includes('conn.close()'),
      'shutdown 做 wal_checkpoint(TRUNCATE) + close'
    );
    ok(
      updSrc.includes("backupDatabase(dbFile, dataDir, 'update')"),
      '更新替换前备份 chat.db（electron/updater）'
    );
  }
} finally {
  for (const s of live) s.stop();
  try {
    fs.rmSync(TMP, { recursive: true, force: true });
  } catch {
    /* Windows 上可能被句柄占用，忽略 */
  }
}

console.log(`\n备份与隔离断言：${total - failures.length}/${total} 通过`);
if (failures.length) {
  console.log('\n✗ 失败项：');
  for (const f of failures) console.log(`  · ${f}`);
  process.exit(1);
}
console.log('✓ 自动备份/轮转、隔离可见、PORT/监听错误、退出 checkpoint 全部符合预期');
