/**
 * 会话持久化验证（P4-1）。
 *
 * 为什么用独立临时库：`server/db.ts` 在 **import 时**就会打开数据库并跑迁移。
 * 直接 import 会动到 `data/chat.db`（真实用户数据）。这里先把 `OPC_DATA_DIR`
 * 指到一个临时目录，再动态 import —— 迁移、写入、查询全部发生在临时库上，
 * 真实数据零接触。
 *
 * 覆盖：
 *   1. 迁移：老结构（sessions 表没有 cwd/scenario_id/system_prompt）的库能
 *      自动补列，且老行读出为 NULL（语义 = 未指定），不报错。
 *   2. createSession 写入 cwd / scenario_id / system_prompt 并原样读回。
 *   3. 不传这三列时落 NULL。
 *   4. updateSession 能改这三列，且改其中一列不影响其它列。
 *   5. getAllSessions 带出这三列。
 *   6b. A123：会话级权限模式 permission_mode —— 建会话落库、改、清空、
 *       「不传这一项」不许抹掉已存值、列表查询带出。
 *
 * 运行：npx tsx scripts/verify-session-persist.ts
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const failures: string[] = [];
const checks = { total: 0 };

function eq(actual: unknown, expected: unknown, label: string) {
  checks.total++;
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) failures.push(`${label}\n      实际: ${a}\n      期望: ${e}`);
}

function ok(cond: boolean, label: string, detail?: string) {
  checks.total++;
  if (!cond) failures.push(detail ? `${label} —— ${detail}` : label);
}

async function main() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opc-verify-session-'));
  process.env.OPC_DATA_DIR = tmpDir;

  // —— 1. 先造一个「老结构」的库：sessions 表没有 P4 的三列 ——
  {
    const seed = new DatabaseSync(path.join(tmpDir, 'chat.db'));
    seed.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        model TEXT NOT NULL,
        agent_id TEXT,
        sdk_session_id TEXT,
        kind TEXT NOT NULL DEFAULT 'direct',
        agent_ids TEXT,
        orchestration TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE messages (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        model TEXT,
        author_agent_id TEXT,
        created_at TEXT NOT NULL,
        tool_calls TEXT
      );
    `);
    const t = new Date().toISOString();
    seed
      .prepare(
        `INSERT INTO sessions (id, title, model, agent_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run('legacy-1', '老会话', 'm', 'hermes', t, t);
    seed.close();
  }

  // —— 2. 动态 import db：此时会跑迁移（ensureColumn 补三列）——
  const db = await import('../server/db.js');

  // 2a. 老行读出：三列为 null（不炸、语义正确）
  const legacy = db.getSession('legacy-1');
  ok(!!legacy, '迁移后老会话仍可读出');
  eq(legacy?.cwd ?? null, null, '老会话 cwd 迁移后为 NULL');
  eq(legacy?.scenario_id ?? null, null, '老会话 scenario_id 迁移后为 NULL');
  eq(legacy?.system_prompt ?? null, null, '老会话 system_prompt 迁移后为 NULL');
  // A123：权限档位列同样由迁移补上，老行为 NULL（= 没选过 → 按 default 跑）
  eq(legacy?.permission_mode ?? null, null, '老会话 permission_mode 迁移后为 NULL');

  const t = new Date().toISOString();

  // —— 3. createSession 写入三列并读回 ——
  db.createSession({
    id: 'new-1',
    title: '场景会话',
    model: 'zai/glm-4.7',
    agent_id: 'opencode',
    sdk_session_id: null,
    kind: 'direct',
    agent_ids: null,
    orchestration: null,
    cwd: 'E:/proj/demo',
    scenario_id: 'dev',
    system_prompt: '你是资深工程师',
    created_at: t,
    updated_at: t,
  });
  const got = db.getSession('new-1');
  eq(got?.cwd, 'E:/proj/demo', 'createSession 落库 cwd');
  eq(got?.scenario_id, 'dev', 'createSession 落库 scenario_id');
  eq(got?.system_prompt, '你是资深工程师', 'createSession 落库 system_prompt');

  // —— 4. 不传三列 → NULL ——
  db.createSession({
    id: 'new-2',
    title: '无场景',
    model: '',
    agent_id: 'hermes',
    sdk_session_id: null,
    kind: 'direct',
    agent_ids: null,
    orchestration: null,
    cwd: null,
    scenario_id: null,
    system_prompt: null,
    created_at: t,
    updated_at: t,
  });
  const got2 = db.getSession('new-2');
  eq(
    [got2?.cwd ?? null, got2?.scenario_id ?? null, got2?.system_prompt ?? null],
    [null, null, null],
    '未指定三列 → NULL'
  );

  // —— 5. updateSession 改三列，且互不影响 ——
  db.updateSession('new-1', { cwd: 'E:/proj/other' });
  eq(db.getSession('new-1')?.cwd, 'E:/proj/other', 'updateSession 改 cwd');
  eq(db.getSession('new-1')?.scenario_id, 'dev', '改 cwd 不影响 scenario_id');
  eq(db.getSession('new-1')?.system_prompt, '你是资深工程师', '改 cwd 不影响 system_prompt');

  db.updateSession('new-1', { scenario_id: null });
  eq(db.getSession('new-1')?.scenario_id ?? null, null, 'updateSession 可清空 scenario_id');

  db.updateSession('new-1', { system_prompt: '改写' });
  eq(db.getSession('new-1')?.system_prompt, '改写', 'updateSession 改 system_prompt');

  // —— 6. getAllSessions 带出三列 ——
  const row = db.getAllSessions().find(s => s.id === 'new-1');
  ok(
    !!row && 'cwd' in row && 'scenario_id' in row && 'system_prompt' in row,
    'getAllSessions 返回三列'
  );

  // —— 6b. A123：会话级权限模式 ——
  {
    // 上面两个 createSession 都没带这一列 → 必须是 NULL（= 没选过），
    // 不能是空串：空串会走到适配器的 `|| 'default'` 之外，语义就漂了。
    eq(got?.permission_mode ?? null, null, '未指定 permission_mode → NULL（不是空串）');

    db.createSession({
      id: 'new-perm',
      title: '全放行会话',
      model: '',
      agent_id: 'workbuddy',
      sdk_session_id: null,
      kind: 'direct',
      agent_ids: null,
      orchestration: null,
      cwd: null,
      scenario_id: null,
      system_prompt: null,
      permission_mode: 'bypassPermissions',
      created_at: t,
      updated_at: t,
    });
    eq(
      db.getSession('new-perm')?.permission_mode,
      'bypassPermissions',
      'createSession 落库 permission_mode'
    );

    db.updateSession('new-perm', { permission_mode: 'plan' });
    eq(db.getSession('new-perm')?.permission_mode, 'plan', 'updateSession 改 permission_mode');
    eq(
      db.getSession('new-perm')?.agent_id,
      'workbuddy',
      '改 permission_mode 不动其它列（这一档以前没有列，最怕的是顺手覆盖）'
    );

    db.updateSession('new-perm', { permission_mode: null });
    eq(
      db.getSession('new-perm')?.permission_mode ?? null,
      null,
      'updateSession 可清空 permission_mode（null = 回到「没选过」）'
    );

    // undefined 与 null 必须是两种语义：不传这一项时**不许**把已存的值抹掉
    db.updateSession('new-perm', { permission_mode: 'acceptEdits' });
    db.updateSession('new-perm', { title: '改名而已' });
    eq(
      db.getSession('new-perm')?.permission_mode,
      'acceptEdits',
      'updateSession 不含这一项时保持原值（undefined ≠ 清空）'
    );

    ok(
      'permission_mode' in (db.getAllSessions().find(s => s.id === 'new-perm') ?? {}),
      'getAllSessions 带出 permission_mode（漏带=列表页与刷新后回显不到）'
    );
  }

  // —— 7. blocks 列：整条块序列的落库与读回（E2） ——
  {
    const blocks = [
      { id: 'b1', type: 'thinking', text: '想一想', state: 'done', format: 'raw', startedAt: 1, endedAt: 2 },
      { id: 'b2', type: 'text', text: '答案', state: 'done' },
      { id: 'b3', type: 'tool', toolId: 't1', name: 'Bash', input: { command: 'ls' }, output: 'ok', status: 'completed', startedAt: 3, endedAt: 4 },
      { id: 'b4', type: 'text', text: '补充', state: 'done' },
    ];

    db.createMessage({
      id: 'msg-blocks',
      session_id: 'new-1',
      role: 'assistant',
      content: '答案补充',
      model: 'm',
      author_agent_id: 'codex',
      created_at: new Date().toISOString(),
      tool_calls: null,
      blocks: JSON.stringify(blocks),
    });

    const got = db.getMessagesBySession('new-1').find(m => m.id === 'msg-blocks');
    ok(!!got, 'blocks：消息已写入');
    const parsed = got?.blocks ? JSON.parse(got.blocks) : null;
    eq(parsed?.map((b: any) => b.type), ['thinking', 'text', 'tool', 'text'], 'blocks：顺序原样读回');
    eq(parsed?.[2]?.output, 'ok', 'blocks：工具结果保留');

    // 老消息（没写 blocks）读出为 NULL —— 读取侧据此退回旧字段
    db.createMessage({
      id: 'msg-legacy',
      session_id: 'new-1',
      role: 'assistant',
      content: '老消息',
      model: 'm',
      author_agent_id: null,
      created_at: new Date().toISOString(),
      tool_calls: null,
    });
    const legacy = db.getMessagesBySession('new-1').find(m => m.id === 'msg-legacy');
    eq(legacy?.blocks ?? null, null, 'blocks：老消息读出 NULL');
  }

  // —— 8. 群头像两列：重装后仍能从库里还原（2026-12-05） ——
  {
    // 老结构的库没这两列，ensureColumn 迁移后必须是 NULL（= 用成员拼贴）
    eq(db.getSession('new-1')?.group_avatar ?? null, null, '老会话 group_avatar 读出 NULL');
    eq(db.getSession('new-1')?.group_avatar_image ?? null, null, '老会话 group_avatar_image 读出 NULL');

    db.updateSession('new-1', { group_avatar: 'cat', group_avatar_image: '/api/avatars/abc.webp' });
    eq(db.getSession('new-1')?.group_avatar, 'cat', '群头像预设落库');
    eq(db.getSession('new-1')?.group_avatar_image, '/api/avatars/abc.webp', '群头像图片 URL 落库');
    eq(db.getSession('new-1')?.title, '场景会话', '改头像不动会话标题');

    // 清图片不能连带清预设（两个 setter 分开调用，彼此独立）
    db.updateSession('new-1', { group_avatar_image: null });
    eq(db.getSession('new-1')?.group_avatar, 'cat', '清图片不影响预设');
    eq(db.getSession('new-1')?.group_avatar_image ?? null, null, 'group_avatar_image 可清空');

    // undefined = 不动：只改标题时头像仍在
    db.updateSession('new-1', { title: '只改标题' });
    eq(db.getSession('new-1')?.group_avatar, 'cat', '不传头像字段时保持原值（undefined ≠ 清空）');

    const listed = db.getAllSessions().find(s => s.id === 'new-1');
    ok(
      !!listed && 'group_avatar' in listed && 'group_avatar_image' in listed,
      'getAllSessions 带出两列（漏带=刷新后头像又变回默认）'
    );
  }

  // —— 9. 消息分页：最新一页 / before 游标 / 同毫秒 tie-break / 计数（2026-12-15） ——
  {
    db.createSession({
      id: 'page-1',
      title: '分页',
      model: 'm',
      created_at: '2026-12-15T10:00:00.000Z',
      updated_at: '2026-12-15T10:00:00.000Z',
    } as any);
    const base = '2026-12-15T10:00:00.000Z';
    for (let i = 0; i < 120; i++) {
      db.createMessage({
        id: `pg-${String(i).padStart(3, '0')}`,
        session_id: 'page-1',
        role: i % 2 === 0 ? 'user' : 'assistant',
        content: `c${i}`,
        model: null,
        author_agent_id: null,
        // 一半消息同时间戳：靠 rowid 保持稳定全序，翻页不重不漏
        created_at: i % 2 === 0 ? base : new Date(Date.parse(base) + i * 1000).toISOString(),
        tool_calls: null,
        images: null,
      } as any);
    }
    const allIds = db.getMessagesBySession('page-1').map(m => m.id);
    eq(allIds.length, 120, '分页夹具 120 条');

    const p1 = db.getMessagesPage('page-1');
    eq(p1.messages.length, 50, '默认每页 50 条');
    ok(p1.hasMore && !!p1.nextCursor, '第一页 hasMore=true 且有游标');
    eq(p1.messages.map(m => m.id), allIds.slice(-50), '第一页 = 全量顺序最后 50 条（正序）');

    const p2 = db.getMessagesPage('page-1', { before: p1.nextCursor! });
    eq(p2.messages.map(m => m.id), allIds.slice(20, 70), '第二页紧邻第一页，不重不漏');

    const p3 = db.getMessagesPage('page-1', { before: p2.nextCursor! });
    eq(p3.messages.map(m => m.id), allIds.slice(0, 20), '第三页是剩余 20 条');
    ok(!p3.hasMore && p3.nextCursor === null, '最后一页 hasMore=false 且无游标');

    const small = db.getMessagesPage('page-1', { before: allIds[50], limit: 5 });
    eq(small.messages.map(m => m.id), allIds.slice(45, 50), 'before 取严格更早的 limit 条');
    eq(small.nextCursor, allIds[45], '小页游标指向本页最旧一条');

    const bad = db.getMessagesPage('page-1', { before: 'no-such-id' });
    ok(bad.messages.length === 50 && bad.hasMore, '未知游标退化为最新一页（不 500）');

    eq(db.getLatestMessage('page-1')?.id, allIds[allIds.length - 1], 'getLatestMessage 取最新一条');
    eq(db.getMessageCountsBySession().get('page-1'), 120, 'getMessageCountsBySession 计数正确');
  }

  // 收尾：尽力删除临时目录（连接仍打开，Windows 上可能删不掉，忽略即可）
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

main()
  .then(() => {
    if (failures.length > 0) {
      console.error(
        `\n✗ 会话持久化断言：${checks.total - failures.length}/${checks.total} 通过，${failures.length} 条失败`
      );
      for (const f of failures) console.error(`  ✗ ${f}`);
      process.exit(1);
    }
    console.log(`\n会话持久化断言：${checks.total}/${checks.total} 通过`);
    console.log('✓ cwd / scenario_id / system_prompt 的落库、读回、迁移与更新均符合预期');
  })
  .catch(err => {
    console.error('验证脚本异常:', err);
    process.exit(1);
  });
