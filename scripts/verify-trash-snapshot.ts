/**
 * 回收站快照覆盖编排表闸门（V30-DATA-3）。
 *
 * ## 守什么
 *
 * 删会话时外键 ON DELETE CASCADE 会级联删掉群聊任务 / 隔离槽位 / 编排成员·
 * 阶段·设置·台账·检查点 / 验证记录。快照如果只存 session/messages/runs，
 * 「回收站 30 天可恢复」对群聊就不成立（恢复出来是个空壳群）。
 *
 * 覆盖：
 *   [1] 群会话带全量编排图 → 删除 → 恢复：各表行数与关键字段与删除前逐字一致
 *   [2] 旧格式快照（只有 session/messages/runs）恢复不崩，且群会话返回 ok-degraded
 *       （如实降级提示）；直聊旧快照仍返回 ok
 *   [3] 子表主键冲突（快照里的消息 id 已被别的会话占用）→ conflict，不覆盖
 *   [4] 静态覆盖：所有对 sessions 有 ON DELETE CASCADE 外键的表都进了快照
 *
 * 运行：npx tsx scripts/verify-trash-snapshot.ts
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const ROOT = process.cwd();
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'opc-trash-snapshot-'));
process.env.OPC_DATA_DIR = work;
process.env.OPC_TRASH_RETENTION_DAYS = '30';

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

const db = await import('../server/db.js');
const conn = (db as unknown as { default: DatabaseSync }).default;
const now = new Date().toISOString();

const CASCADE_TABLES = [
  'messages',
  'verifications',
  'group_tasks',
  'group_workspaces',
  'group_orchestration_members',
  'group_orchestration_stages',
  'group_orchestration_settings',
  'group_orchestration_ledger',
  'group_orchestration_checkpoints',
];

const rowsFor = (table: string, sid: string): unknown[] =>
  conn.prepare(`SELECT * FROM ${table} WHERE session_id = ? ORDER BY rowid`).all(sid) as unknown[];

try {
  // ── 构造带完整编排图的群会话 G1 ────────────────────────────────────
  conn
    .prepare(
      `INSERT INTO sessions (id, title, model, kind, agent_ids, orchestration, pinned, created_at, updated_at)
       VALUES ('G1', '群聊快照', 'm1', 'group', '["alpha","beta"]', 'broadcast', 0, ?, ?)`
    )
    .run(now, now);
  const insMsg = conn.prepare(
    `INSERT INTO messages (id, session_id, role, content, created_at) VALUES (?, 'G1', 'user', ?, ?)`
  );
  insMsg.run('g-m1', '第一条', now);
  insMsg.run('g-m2', '第二条', now);
  conn
    .prepare(`INSERT INTO runs (id, session_id, agent_id, status, started_at) VALUES ('g-r1', 'G1', 'alpha', 'finished', ?)`)
    .run(now);
  conn
    .prepare(
      `INSERT INTO verifications (id, session_id, message_id, command_id, command, kind, status, created_at)
       VALUES ('g-v1', 'G1', 'g-m2', 'cmd-1', 'npm test', 'test', 'pass', ?)`
    )
    .run(now);
  conn
    .prepare(
      `INSERT INTO group_tasks (id, session_id, title, orchestration, member_ids, status, worktree_enabled, auto_merge, created_at, updated_at)
       VALUES ('g-t1', 'G1', '一轮任务', 'broadcast', '["slot-1"]', 'blocked', 1, 1, ?, ?)`
    )
    .run(now, now);
  conn
    .prepare(
      `INSERT INTO group_workspaces (id, session_id, task_id, workspace_id, agent_id, member_id, dir, branch, status, changes_json, created_at, updated_at)
       VALUES ('g-w1', 'G1', 'g-t1', NULL, 'alpha', 'slot-1', 'C:/wt/x', 'opc/wt/x', 'conflict', '["a.txt"]', ?, ?)`
    )
    .run(now, now);
  conn
    .prepare(
      `INSERT INTO group_orchestration_members (id, session_id, agent_id, role, model, role_prompt, position, created_at, updated_at)
       VALUES ('g-om1', 'G1', 'alpha', 'lead', 'm1', '你是主控', 0, ?, ?)`
    )
    .run(now, now);
  conn
    .prepare(
      `INSERT INTO group_orchestration_stages (id, session_id, name, execution, member_ids, on_fail_target, max_retries, failure_policy, checklist, member_order, position, created_at, updated_at)
       VALUES ('g-os1', 'G1', '阶段一', 'parallel', '["g-om1"]', NULL, 2, 'manual', '验收要点', NULL, 0, ?, ?)`
    )
    .run(now, now);
  conn
    .prepare(
      `INSERT INTO group_orchestration_settings (session_id, budget_tokens, budget_cost_usd, updated_at)
       VALUES ('G1', 12345, 1.5, ?)`
    )
    .run(now);
  conn
    .prepare(
      `INSERT INTO group_orchestration_ledger (id, session_id, run_id, member_id, stage_id, agent_id, phase, status, tokens, cost_usd, duration_ms, created_at)
       VALUES ('g-ol1', 'G1', 'g-r1', 'g-om1', 'g-os1', 'alpha', 'stage', 'ok', 100, 0.01, 50, ?)`
    )
    .run(now);
  conn
    .prepare(
      `INSERT INTO group_orchestration_checkpoints (id, session_id, ledger_id, run_id, member_id, stage_id, agent_id, phase, seq, status, ref, commit_sha, cwd, reason, created_at, updated_at)
       VALUES ('g-oc1', 'G1', 'g-ol1', 'g-r1', 'g-om1', 'g-os1', 'alpha', 'stage', 1, 'ready', 'refs/opc/cp1', 'abc123', 'C:/repo', NULL, ?, ?)`
    )
    .run(now, now);

  const before: Record<string, unknown[]> = {};
  for (const t of CASCADE_TABLES) before[t] = rowsFor(t, 'G1');
  ok(
    CASCADE_TABLES.every(t => before[t].length > 0),
    '夹具：9 张关联表都种了数据',
    CASCADE_TABLES.map(t => `${t}=${before[t].length}`).join(' ')
  );

  // ── [1] 删除 → 恢复，逐表逐字段一致 ────────────────────────────────
  console.log('\n[1] 群会话删除 → 恢复往返');
  const del = db.deleteSessionWithTrashId('G1');
  ok(del.deleted && !!del.trashId, '删除成功且拿到回收站 id', String(del.trashId));
  ok(
    CASCADE_TABLES.every(t => rowsFor(t, 'G1').length === 0),
    '删除后 9 张关联表全部被级联清空'
  );
  const restored = del.trashId ? db.restoreTrashItem(del.trashId) : 'not-found';
  eq(restored, 'ok', '恢复返回 ok');
  eq(db.getSession('G1')?.title, '群聊快照', '会话本体恢复');
  for (const t of CASCADE_TABLES) {
    eq(rowsFor(t, 'G1'), before[t], `恢复后 ${t} 与删除前逐字段一致`);
  }
  eq(db.listTrash().length, 0, '恢复后回收站记录被消费');

  // ── [2] 旧格式快照：兼容降级 + 如实提示 ─────────────────────────────
  console.log('\n[2] 旧格式快照兼容降级');
  {
    // 造一个群会话，手动写一份只有 session/messages/runs 的旧快照
    conn
      .prepare(
        `INSERT INTO sessions (id, title, model, kind, agent_ids, orchestration, pinned, created_at, updated_at)
         VALUES ('G2', '旧群会话', 'm1', 'group', '["alpha","beta"]', 'broadcast', 0, ?, ?)`
      )
      .run(now, now);
    conn
      .prepare(`INSERT INTO messages (id, session_id, role, content, created_at) VALUES ('g2-m1', 'G2', 'user', '旧消息', ?)`)
      .run(now);
    const payload = {
      session: conn.prepare("SELECT * FROM sessions WHERE id = 'G2'").get(),
      messages: conn.prepare("SELECT * FROM messages WHERE session_id = 'G2'").all(),
      runs: [],
    };
    conn.prepare("DELETE FROM sessions WHERE id = 'G2'").run();
    const trashId = `legacy-G2-${Date.now()}`;
    conn
      .prepare(
        `INSERT INTO trash (id, kind, session_id, label, payload, deleted_at, expires_at)
         VALUES (?, 'session', 'G2', '旧群会话', ?, ?, ?)`
      )
      .run(trashId, JSON.stringify(payload), now, new Date(Date.now() + 86400000).toISOString());
    const r = db.restoreTrashItem(trashId);
    eq(r, 'ok-degraded', '旧格式群会话快照 → ok-degraded（不静默当完整成功）');
    eq(db.getSession('G2')?.title, '旧群会话', '旧快照仍把会话本体恢复出来');
    eq(db.getMessagesBySession('G2').length, 1, '旧快照的消息一并恢复');

    // 直聊旧快照：没有编排可丢 → 仍是 ok
    conn
      .prepare(
        `INSERT INTO sessions (id, title, model, kind, pinned, created_at, updated_at)
         VALUES ('D1', '旧直聊', 'm1', 'direct', 0, ?, ?)`
      )
      .run(now, now);
    const dPayload = {
      session: conn.prepare("SELECT * FROM sessions WHERE id = 'D1'").get(),
      messages: [],
      runs: [],
    };
    conn.prepare("DELETE FROM sessions WHERE id = 'D1'").run();
    const dTrash = `legacy-D1-${Date.now()}`;
    conn
      .prepare(
        `INSERT INTO trash (id, kind, session_id, label, payload, deleted_at, expires_at)
         VALUES (?, 'session', 'D1', '旧直聊', ?, ?, ?)`
      )
      .run(dTrash, JSON.stringify(dPayload), now, new Date(Date.now() + 86400000).toISOString());
    eq(db.restoreTrashItem(dTrash), 'ok', '旧格式直聊快照 → 仍是 ok');
  }

  // ── [3] 子表主键冲突：拒绝并回滚，不覆盖别的会话 ─────────────────────
  console.log('\n[3] 子表主键冲突拒绝恢复');
  {
    conn
      .prepare(
        `INSERT INTO sessions (id, title, model, kind, pinned, created_at, updated_at)
         VALUES ('G3', '待删群', 'm1', 'group', 0, ?, ?)`
      )
      .run(now, now);
    conn
      .prepare(`INSERT INTO messages (id, session_id, role, content, created_at) VALUES ('dup-msg', 'G3', 'user', '快照里的消息', ?)`)
      .run(now);
    const del3 = db.deleteSessionWithTrashId('G3');
    ok(del3.deleted && !!del3.trashId, 'G3 删除并生成快照');
    // 别的会话占用了同一个消息 id
    conn
      .prepare(
        `INSERT INTO sessions (id, title, model, kind, pinned, created_at, updated_at)
         VALUES ('X1', '占位会话', 'm1', 'direct', 0, ?, ?)`
      )
      .run(now, now);
    conn
      .prepare(`INSERT INTO messages (id, session_id, role, content, created_at) VALUES ('dup-msg', 'X1', 'user', '新数据', ?)`)
      .run(now);
    const conflict = del3.trashId ? db.restoreTrashItem(del3.trashId) : 'not-found';
    eq(conflict, 'conflict', '子表主键冲突 → conflict');
    ok(!db.getSession('G3'), '冲突时整体回滚：G3 会话没有被半恢复');
    eq(
      (conn.prepare("SELECT content FROM messages WHERE id = 'dup-msg'").get() as { content?: string })?.content,
      '新数据',
      '冲突时不覆盖已有消息'
    );
    ok(db.listTrash().some(t => t.id === del3.trashId), '冲突时回收站记录保留（还能再处理）');
  }

  // ── [4] 静态覆盖：所有 sessions CASCADE 表都进快照 ───────────────────
  console.log('\n[4] 静态覆盖');
  {
    const tables = conn
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
      .all() as Array<{ name: string }>;
    const cascade: string[] = [];
    for (const { name } of tables) {
      const fks = conn.prepare(`PRAGMA foreign_key_list(${name})`).all() as Array<{
        table: string;
        on_delete: string;
      }>;
      if (fks.some(f => f.table === 'sessions' && String(f.on_delete).toUpperCase() === 'CASCADE')) {
        cascade.push(name);
      }
    }
    const src = fs.readFileSync(path.join(ROOT, 'server/db.ts'), 'utf8');
    const missing = cascade.filter(t => !src.includes(`rowsOf('${t}')`));
    eq(missing, [], '所有对 sessions 级联删除的表都进了快照（漏一张就会少恢复一类数据）');
    const fnStart = src.indexOf('export function deleteSessionWithTrashId');
    const fnBody = src
      .slice(fnStart, src.indexOf('export function deleteSession(', fnStart))
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');
    const iBegin = fnBody.indexOf('db.exec(\'BEGIN\')');
    const iPut = fnBody.indexOf('trashStore.put');
    const iDel = fnBody.indexOf("'DELETE FROM sessions WHERE id = ?'");
    const iCommit = fnBody.indexOf("db.exec('COMMIT')");
    ok(
      iBegin >= 0 && iPut > iBegin && iDel > iPut && iCommit > iDel,
      '快照写入与删除在同一事务里（BEGIN → put → DELETE → COMMIT）',
      `begin=${iBegin} put=${iPut} delete=${iDel} commit=${iCommit}`
    );
  }
} finally {
  try {
    fs.rmSync(work, { recursive: true, force: true });
  } catch {
    /* Windows 上可能被句柄占用，忽略 */
  }
}

console.log(`\n回收站快照断言：${total - failures.length}/${total} 通过`);
if (failures.length) {
  console.log('\n✗ 失败项：');
  for (const f of failures) console.log(`  · ${f}`);
  process.exit(1);
}
console.log('✓ 群聊编排图完整往返、旧快照降级提示、冲突拒绝、级联表全覆盖');
