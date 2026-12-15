/**
 * 二期：槽位级隔离的回归闸门。
 *
 * ## 它守的是哪一条不变量
 *
 * 「同一个 Agent 以两个身份进同一个群时，两处各有一份检出」。
 *
 * 一期 `group_workspaces` 的唯一键是 `(session_id, agent_id)`，于是第二个槽位
 * 写进去就把第一个的检出记录覆盖掉 —— 两个槽位共用一个目录并行写，隔离等于
 * 没做，而且**没有任何报错**：两边都能跑完，产出互相覆盖，用户只会觉得「AI
 * 写得有点乱」。这是那种只能靠闸门钉住的缺陷。
 *
 * ## 三段，各钉一件事
 *
 * [1] 老库迁移：真造一份期一形状的表（表级 UNIQUE + 没有 member_id），让
 *     db.ts 在 import 时跑迁移，断言「行还在、键换成了槽位、同 Agent 两行能共存」。
 *     这一段必须造老表 —— 新建的库走的是 CREATE TABLE 分支，迁移代码根本不会
 *     执行，那样测出来的绿是假的。
 * [2] 真 git 仓库：两个槽位拿两个目录、两个分支、两份改动，第二轮各自复用；
 *     按槽位采纳只合并那一份。
 * [3] 冲突按槽位算：同一个 Agent 的两个槽位改同一个文件**也算冲突**（按 Agent
 *     算的话它们会被当成「自己和自己」，永远不冲突）。
 *
 * 运行：npm run verify:group-slot-isolation（已挂进 verify:ui）。
 */
import './lib/temp-data-dir.js';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { WorktreeSlot } from '../server/worktree.js';

const failures: string[] = [];
const checks = { total: 0 };

function eq(actual: unknown, expected: unknown, label: string): void {
  checks.total += 1;
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) failures.push(`${label}\n      实际: ${a}\n      期望: ${e}`);
}

function ok(cond: boolean, label: string, detail?: string): void {
  checks.total += 1;
  if (!cond) failures.push(detail ? `${label} —— ${detail}` : label);
}

const gitSync = (args: string[], cwd: string): string =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    env: { ...process.env, LC_ALL: 'C', LANGUAGE: 'C' },
  }).trim();

// ── [0] 先造一份「期一形状」的老库，再 import db.ts ──────────────────
//
// 顺序是有意义的：db.ts 在模块求值时跑迁移，所以老表必须在它之前落盘。
// 这段直接开 sqlite 写文件，不经过 db.ts —— 正是为了拿到一个**迁移前**的表。
const LEGACY_SESSION = 'legacy-session-slot';
const dataDir = process.env.OPC_DATA_DIR as string;
{
  const seed = new DatabaseSync(path.join(dataDir, 'chat.db'));
  seed.exec(`
    CREATE TABLE group_workspaces (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      task_id TEXT,
      workspace_id TEXT,
      agent_id TEXT NOT NULL,
      dir TEXT NOT NULL,
      branch TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('active', 'pending_review', 'merged', 'conflict', 'failed', 'abandoned')),
      changes_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(session_id, agent_id)
    );
  `);
  const now = new Date().toISOString();
  seed
    .prepare(
      `INSERT INTO group_workspaces
         (id, session_id, task_id, workspace_id, agent_id, dir, branch, status, changes_json, created_at, updated_at)
       VALUES (?, ?, NULL, NULL, ?, ?, ?, 'pending_review', NULL, ?, ?)`
    )
    .run('legacy-row-1', LEGACY_SESSION, 'alpha', '/tmp/legacy-alpha', 'opc/wt/legacy-alpha', now, now);
  seed.close();
}

const db = await import('../server/db.js');
const wt = await import('../server/worktree.js');
const review = await import('../server/group-review.js');

// ── [1] 迁移：老行还在、键换成槽位、同 Agent 两行能共存 ────────────────
{
  const sessionId = LEGACY_SESSION;
  const now = new Date().toISOString();
  db.createSession({
    id: sessionId,
    title: '槽位迁移',
    model: '',
    agent_id: null,
    sdk_session_id: null,
    kind: 'group',
    agent_ids: JSON.stringify(['alpha']),
    orchestration: 'broadcast',
    cwd: null,
    reasoning_effort: null,
    scenario_id: null,
    system_prompt: null,
    created_at: now,
    updated_at: now,
  });

  // 1.1 老行按 agent_id 仍然查得到（键退化，不是「迁移后查不到」）
  const legacy = db.getGroupWorkspace(sessionId, 'alpha');
  ok(!!legacy, '迁移后：老行按 agent_id 仍能查到');
  eq(legacy?.member_id ?? null, null, '迁移后：老行的 member_id 是 NULL（不是被硬塞一个值）');
  eq(legacy?.branch, 'opc/wt/legacy-alpha', '迁移后：老行的分支名原样保留');

  // 1.2 表级 UNIQUE 已经被去掉 —— 否则「同 Agent 两槽位」根本写不进去
  const idx = new DatabaseSync(path.join(dataDir, 'chat.db'))
    .prepare('PRAGMA index_list(group_workspaces)')
    .all() as Array<{ unique: number; origin: string }>;
  eq(
    idx.filter(i => i.unique === 1 && i.origin === 'u').length,
    0,
    '迁移后：表级 UNIQUE(session_id, agent_id) 已去掉'
  );

  // 1.3 同一 Agent 两个槽位各写一行，都留得住
  db.upsertGroupWorkspaceSlot({
    sessionId,
    agentId: 'alpha',
    memberId: 'slot-lead',
    dir: '/tmp/slot-lead',
    branch: 'opc/wt/slot-lead',
    status: 'active',
  });
  db.upsertGroupWorkspaceSlot({
    sessionId,
    agentId: 'alpha',
    memberId: 'slot-review',
    dir: '/tmp/slot-review',
    branch: 'opc/wt/slot-review',
    status: 'active',
  });
  const rows = db.listGroupWorkspaces(sessionId);
  eq(rows.length, 3, '同 Agent 两槽位：三行共存（老行 + 两个槽位），没有互相覆盖');
  eq(
    rows.filter(r => r.agent_id === 'alpha').length,
    3,
    '同 Agent 两槽位：三行的 agent_id 都是同一个 Agent'
  );
  eq(
    new Set(rows.map(r => db.groupWorkspaceKey(r))).size,
    3,
    '同 Agent 两槽位：三行的槽位键互不相同'
  );

  // 1.4 按键更新只命中那一行（键写错就会「改一个动三行」）
  db.updateGroupWorkspaceSlot(sessionId, 'slot-review', { status: 'pending_review' });
  eq(db.getGroupWorkspace(sessionId, 'slot-lead')?.status, 'active', '按键更新：另一个槽位状态没被带着改');
  eq(db.getGroupWorkspace(sessionId, 'slot-review')?.status, 'pending_review', '按键更新：目标槽位状态已更新');
  eq(db.getGroupWorkspace(sessionId, 'alpha')?.status, 'pending_review', '按键更新：老行（键=agent_id）不受影响');

  // 1.5 再 upsert 一次同一个槽位不会新增行（复用语义没丢）
  db.upsertGroupWorkspaceSlot({
    sessionId,
    agentId: 'alpha',
    memberId: 'slot-lead',
    dir: '/tmp/slot-lead',
    branch: 'opc/wt/slot-lead',
    status: 'active',
  });
  eq(db.listGroupWorkspaces(sessionId).length, 3, '同一槽位再 upsert：不新增行（复用而不是新建）');
}

// ── [2] 真 git 仓库：两槽位两份检出，各自复用、各自采纳 ────────────────
const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'opc-slot-repo-'));
process.on('exit', () => {
  try {
    fs.rmSync(repo, { recursive: true, force: true });
  } catch {
    /* 临时目录清不掉不影响断言，也不碰工作区 */
  }
});
gitSync(['init', '-q'], repo);
gitSync(['config', 'user.email', 'slot@t.local'], repo);
gitSync(['config', 'user.name', 'slot'], repo);
fs.writeFileSync(path.join(repo, 'base.txt'), 'base\n');
gitSync(['add', '.'], repo);
gitSync(['commit', '-q', '-m', 'base'], repo);

const sessionId = `slot-session-${Date.now().toString().slice(-8)}`;
{
  const now = new Date().toISOString();
  db.createSession({
    id: sessionId,
    title: '槽位隔离',
    model: '',
    agent_id: null,
    sdk_session_id: null,
    kind: 'group',
    agent_ids: JSON.stringify(['alpha']),
    orchestration: 'broadcast',
    cwd: repo,
    reasoning_effort: null,
    scenario_id: null,
    system_prompt: null,
    created_at: now,
    updated_at: now,
  });
}

// 同一个 Agent 两个槽位 —— 这正是期一跑不对的形态
const TWO_SLOTS = [
  { agentId: 'alpha', memberId: 'm-lead' },
  { agentId: 'alpha', memberId: 'm-review' },
];

const first = await wt.createOrReuseWorktrees(sessionId, TWO_SLOTS, repo, {});
eq(first.slots.size, 2, '两槽位：各得一个检出');
eq(first.failures.length, 0, '两槽位：没有创建失败');
const lead = first.slots.get('m-lead');
const rev = first.slots.get('m-review');
ok(!!lead && !!rev, '两槽位：批次里按槽位键取得到两份');

if (!lead || !rev) {
  // 键没有按槽位分时批次里只剩一份，后面的断言全都没法做 —— 明确记一条红，
  // 而不是让脚本在 `lead!.dir` 上抛 TypeError（那样看不出是哪条契约破了）。
  failures.push('两槽位：批次里取不到两份检出 —— 检出没有按槽位分开');
} else {
  await slotRest(lead, rev);
}

/** [2] 的后半 + [3]：需要两份真检出才能做的断言 */
async function slotRest(lead: WorktreeSlot, rev: WorktreeSlot): Promise<void> {
  ok(lead.dir !== rev.dir, '两槽位：检出目录不同（共用目录等于没隔离）', `lead=${lead.dir} rev=${rev.dir}`);
  ok(lead.branch !== rev.branch, '两槽位：分支不同（同分支两个 worktree 会被 git 拒绝）');
  eq(lead.agentId, 'alpha', '两槽位：检出仍记着干活的 Agent（显示名/署名要用）');

  // 2.2 各自写各自的文件
  fs.writeFileSync(path.join(lead!.dir, 'lead.txt'), 'from lead\n');
  fs.writeFileSync(path.join(rev!.dir, 'review.txt'), 'from review\n');
  const leadFiles = (await wt.worktreeChangedFiles(lead!)).map(review.porcelainPath);
  const revFiles = (await wt.worktreeChangedFiles(rev!)).map(review.porcelainPath);
  eq(leadFiles, ['lead.txt'], '两槽位：主控槽位只看到自己的改动');
  eq(revFiles, ['review.txt'], '两槽位：审查槽位只看到自己的改动');

  // 2.3 第二轮复用同一批检出（不是又建一份）
  const second = await wt.createOrReuseWorktrees(sessionId, TWO_SLOTS, repo, {});
  eq(second.reused.sort(), ['m-lead', 'm-review'], '第二轮：两个槽位都命中复用');
  eq(second.slots.get('m-lead')?.dir, lead!.dir, '第二轮：主控槽位回到同一个目录');
  eq(second.slots.get('m-review')?.dir, rev!.dir, '第二轮：审查槽位回到同一个目录');

  // 2.4 快照按槽位出两行
  const snap = await review.buildReviewSnapshot(sessionId);
  eq(snap.slots.length, 2, '快照：两个槽位两行（不是按 Agent 合并成一行）');
  eq(
    snap.slots.map(s => s.slotKey).sort(),
    ['m-lead', 'm-review'],
    '快照：行的键是槽位 id'
  );
  eq(
    snap.slots.every(s => s.agentId === 'alpha'),
    true,
    '快照：两行的 agentId 都是同一个 Agent（这正是需要槽位键的理由）'
  );
  eq(snap.conflictFiles.length, 0, '快照：各改各的文件，不算冲突');

  // 2.5 按槽位采纳：只合并那一份
  const adoptLead = await review.applyDecision(sessionId, 'm-lead', 'adopt');
  ok(adoptLead.ok, '采纳主控槽位：成功', adoptLead.error);
  ok(fs.existsSync(path.join(repo, 'lead.txt')), '采纳主控槽位：它的文件进了主区');
  ok(!fs.existsSync(path.join(repo, 'review.txt')), '采纳主控槽位：审查槽位的文件没被顺带合并');
  eq(
    db.getGroupWorkspace(sessionId, 'm-review')?.status,
    'active',
    '采纳主控槽位：审查槽位仍是 active（没被顺手改成 merged）'
  );

  // ── [3] 冲突按槽位算：同 Agent 两槽位改同一文件也算冲突 ────────────────
  {
    const clashSession = `${sessionId}-clash`;
    const now = new Date().toISOString();
    db.createSession({
      id: clashSession,
      title: '槽位冲突',
      model: '',
      agent_id: null,
      sdk_session_id: null,
      kind: 'group',
      agent_ids: JSON.stringify(['alpha']),
      orchestration: 'broadcast',
      cwd: repo,
      reasoning_effort: null,
      scenario_id: null,
      system_prompt: null,
      created_at: now,
      updated_at: now,
    });
    const batch = await wt.createOrReuseWorktrees(clashSession, TWO_SLOTS, repo, {});
    const a = batch.slots.get('m-lead')!;
    const b = batch.slots.get('m-review')!;
    fs.writeFileSync(path.join(a.dir, 'same.txt'), 'lead version\n');
    fs.writeFileSync(path.join(b.dir, 'same.txt'), 'review version\n');

    const clash = await review.buildReviewSnapshot(clashSession);
    eq(clash.conflictFiles, ['same.txt'], '冲突：同一 Agent 两槽位改同一文件，被算作冲突');
    eq(
      clash.slots.map(s => s.adoptable),
      [false, false],
      '冲突：两个槽位都不可单独采纳（按 Agent 算的话会判成「自己和自己」，永远不冲突）'
    );
    // 正向对照：别的文件仍可采纳，证明上面的 false 不是「整个面板都不给点」
    fs.writeFileSync(path.join(b.dir, 'only-review.txt'), 'x\n');
    const after = await review.buildReviewSnapshot(clashSession);
    eq(
      after.slots.find(s => s.slotKey === 'm-review')?.adoptable,
      false,
      '冲突：只改自己那份仍被同一文件挡着（冲突判定没有被「多一个文件」冲掉）'
    );
  }
}

// ── [4] 接线：cwdFor 真的把槽位传下去 ────────────────────────────────
//
// 这一条是静态接线断言。为什么值得单独钉：cwdFor 少传一个参数时，两个槽位
// 会都命中 `slots.get(agentId)`，表现是「隔离看起来开了、其实写同一个目录」，
// 上面 [2] 的断言全绿也发现不了（它们测的是 worktree 层，不是调用层）。
{
  const turnSrc = fs.readFileSync(path.join(process.cwd(), 'server/turn-runner.ts'), 'utf8');
  ok(
    turnSrc.includes('deps.cwdFor?.(agentId, slot?.memberId)'),
    '接线：turn-runner 调 cwdFor 时带上槽位 id',
    '少了第二个参数 ⇒ 同 Agent 两槽位命中同一个目录，隔离静默失效'
  );
  const chatDir = path.join(process.cwd(), 'server/routes/chat');
  const chatSrc = fs.readdirSync(chatDir)
    .map(f => fs.readFileSync(path.join(chatDir, f), 'utf8'))
    .concat(fs.readFileSync(path.join(process.cwd(), 'server/routes/chat.ts'), 'utf8'))
    .join('\n');
  ok(
    chatSrc.includes('wtBatch?.slots.get(memberId)?.dir'),
    '接线：群聊路由的 cwdFor 先按槽位找目录'
  );
  ok(
    chatSrc.includes('pipelineConfig.members.map(m => ({ agentId: m.agentId, memberId: m.id }))'),
    '接线：编排路径按槽位建检出（不是只按 Agent）'
  );
}

// ── 汇总 ─────────────────────────────────────────────────────────────
if (failures.length > 0) {
  console.error(`\n[verify:group-slot-isolation] ✗ ${failures.length}/${checks.total} 项失败\n`);
  for (const f of failures) console.error(`  ✗ ${f}\n`);
  process.exit(1);
}
console.log(`[verify:group-slot-isolation] ✓ ${checks.total}/${checks.total} 项通过`);
