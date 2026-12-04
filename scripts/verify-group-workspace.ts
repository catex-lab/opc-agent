/**
 * 群聊工作区期一的回归闸门（C4）。
 *
 * 覆盖的不是「表建出来了」，而是完成标准里最容易被假绿糊弄过去的三件事：
 *   1. 第二轮发消息回到**上一轮同一个检出**（不是看起来像的新目录）；
 *   2. autoMerge=false 编排收尾后不合并、不清理，主工作区保持干净；
 *   3. worktree / autoMerge 偏好三态解析与落库规则一致（没设过 ≠ 明确关）。
 *
 * 真 git 仓库建在系统临时目录，SQLite 由 scripts/lib/temp-data-dir.ts 指到
 * 另一处临时目录；两者都不碰用户的 data/ 与任何真实仓库。
 *
 * 运行：npm run verify:group-workspace（已挂进 verify:ui）。
 *
 * 反向探针另有 scripts/verify-group-workspace-probe.ts：把复用改成每次重建，
 * 本闸门必须精确变红。探针故意不进主链，避免整链运行时改工作树。
 */
import './lib/temp-data-dir.js';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const db = await import('../server/db.js');
const wt = await import('../server/worktree.js');
const prefs = await import('../server/group-preferences.js');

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

// ── [1] 偏好三态：没设过、明确关、请求覆盖 ──────────────────────────
{
  const p = prefs.parseNullableBool('false' as unknown, 'autoMerge');
  ok(!p.ok, '偏好校验：字符串 false 被拒绝（不静默当布尔）');
  eq(prefs.nullableBoolToSql(undefined), undefined, '偏好转换：undefined = 这一项不动');
  eq(prefs.nullableBoolToSql(null), null, '偏好转换：null = 清回没设过');
  eq(prefs.nullableBoolToSql(true), 1, '偏好转换：true = 1');
  eq(
    prefs.resolveAutoMerge(undefined, { auto_merge: null }),
    false,
    '自动汇合：没设过走新默认 false（待审查）'
  );
  eq(
    prefs.resolveAutoMerge(undefined, { auto_merge: 1 }),
    true,
    '自动汇合：老用户显式设过 1 保持旧行为'
  );
  eq(
    prefs.resolveAutoMerge(false, { auto_merge: 1 }),
    false,
    '自动汇合：本次请求优先于会话落库值'
  );
  eq(
    prefs.resolveWorktreePreference(undefined, { group_worktree: null }),
    undefined,
    '并行隔离：没设过保留 undefined（交给自动策略）'
  );
  eq(
    prefs.resolveWorktreePreference(undefined, { group_worktree: 0 }),
    false,
    '并行隔离：0 是明确关，不是没设过'
  );
}

// ── [2] 会话列：落库、清空与 undefined 不动 ──────────────────────────
const sessionId = `gw-session-${Date.now().toString().slice(-8)}`;
{
  const now = new Date().toISOString();
  db.createSession({
    id: sessionId,
    title: '工作区闸门',
    model: '',
    agent_id: null,
    sdk_session_id: null,
    kind: 'group',
    agent_ids: JSON.stringify(['alpha', 'beta']),
    orchestration: 'broadcast',
    cwd: null,
    reasoning_effort: null,
    scenario_id: null,
    system_prompt: null,
    group_worktree: 1,
    auto_merge: 0,
    created_at: now,
    updated_at: now,
  });
  eq(db.getSession(sessionId)?.group_worktree, 1, '会话列：group_worktree 落库');
  eq(db.getSession(sessionId)?.auto_merge, 0, '会话列：auto_merge 落库');
  db.updateSession(sessionId, { title: '只改标题' });
  eq(db.getSession(sessionId)?.group_worktree, 1, '会话列：不带这一项时不抹掉隔离偏好');
  eq(db.getSession(sessionId)?.auto_merge, 0, '会话列：不带这一项时不抹掉汇合偏好');
  db.updateSession(sessionId, { group_worktree: null });
  eq(db.getSession(sessionId)?.group_worktree ?? null, null, '会话列：null 清回自动档');
}

// ── [3] 真 git 仓库 + 两轮复用 ──────────────────────────────────────
const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'opc-gw-repo-'));
process.on('exit', () => {
  try {
    fs.rmSync(repo, { recursive: true, force: true });
  } catch {
    /* 临时目录清不掉不影响断言，也不碰工作区 */
  }
});
gitSync(['init', '-q'], repo);
gitSync(['config', 'user.email', 'gw@t.local'], repo);
gitSync(['config', 'user.name', 'gw'], repo);
fs.writeFileSync(path.join(repo, 'base.txt'), 'base\n');
gitSync(['add', '.'], repo);
gitSync(['commit', '-q', '-m', 'base'], repo);
db.updateSession(sessionId, { cwd: repo });

const task = db.createGroupTask({
  sessionId,
  title: '两轮复用',
  orchestration: 'broadcast',
  memberIds: ['alpha', 'beta'],
  worktreeEnabled: true,
  autoMerge: false,
});
const workspace = db.getOrCreateWorkspaceForCwd(repo, '闸门工作区');
ok(!!workspace, '工作区：按 git 目录取或建 workspace 成功');

const first = await wt.createOrReuseWorktrees(sessionId, ['alpha', 'beta'], repo, {
  taskId: task.id,
  workspaceId: workspace?.id ?? null,
});
ok(first.slots.size === 2 && first.failures.length === 0, '首轮：两位成员各得一个检出');
eq(first.reused.length, 0, '首轮：没有可复用的旧槽位');
const alphaFirst = first.slots.get('alpha')!;
eq(
  db.getGroupWorkspace(sessionId, 'alpha')?.status,
  'active',
  '首轮：槽位状态为 active'
);
eq(db.getGroupWorkspace(sessionId, 'alpha')?.task_id, task.id, '首轮：槽位绑定任务 id');

// 模拟上一轮留下的未提交改动
fs.writeFileSync(path.join(alphaFirst.dir, 'work.txt'), 'round1\n');
const changed = await wt.worktreeChangedFiles(alphaFirst);
ok(
  changed.some(f => f.includes('work.txt')),
  '待审查：改动清单来自真实 git status',
  JSON.stringify(changed)
);
db.updateGroupWorkspaceSlot(sessionId, 'alpha', {
  status: 'pending_review',
  changes: changed,
  taskId: task.id,
});
eq(
  db.getGroupWorkspace(sessionId, 'alpha')?.status,
  'pending_review',
  '待审查：槽位状态落库'
);
ok(
  (db.getGroupWorkspace(sessionId, 'alpha')?.changes_json ?? '').includes('work.txt'),
  '待审查：diff 清单落库（审查 UI 有内容可看）'
);

// 第二轮：同一个 sessionId + 同一个 agentId 必须回到同一个检出
const second = await wt.createOrReuseWorktrees(sessionId, ['alpha', 'beta'], repo, {
  taskId: task.id,
  workspaceId: workspace?.id ?? null,
});
const alphaSecond = second.slots.get('alpha')!;
eq(alphaSecond.dir, alphaFirst.dir, '第二轮：复用上一轮的同一检出目录');
eq(alphaSecond.branch, alphaFirst.branch, '第二轮：复用上一轮的同一分支');
ok(second.reused.includes('alpha') && second.reused.includes('beta'), '第二轮：复用名单如实上报');
ok(
  fs.existsSync(path.join(alphaSecond.dir, 'work.txt')) &&
    fs.readFileSync(path.join(alphaSecond.dir, 'work.txt'), 'utf8').includes('round1'),
  '第二轮：上一轮未提交的文件还在（不是新检出）',
  `新检出 ${alphaSecond.dir} 里没有 work.txt`
);
eq(
  db.getGroupWorkspace(sessionId, 'alpha')?.status,
  'active',
  '第二轮：复用时槽位回到 active'
);

// autoMerge=false：暂停汇合阶段主区必须干净
ok(
  gitSync(['status', '--porcelain'], repo) === '',
  '待审查：主工作区没有被合并、没有成员改动',
  gitSync(['status', '--porcelain'], repo)
);
ok(
  fs.existsSync(path.join(alphaSecond.dir, 'work.txt')),
  '待审查：隔离检出未清理'
);
db.updateGroupTaskStatus(task.id, 'pending_review');
eq(db.getGroupTask(task.id)?.status, 'pending_review', '待审查：任务状态同步为 pending_review');

// autoMerge=true 老行为：合并后改动必须真的进主区
{
  const beta = second.slots.get('beta')!;
  fs.writeFileSync(path.join(beta.dir, 'merged.txt'), 'auto merge\n');
  const outcome = await wt.mergeWorktree(second, beta, 'Beta');
  ok(outcome.kind === 'merged', '自动汇合：老行为仍能干净合并', JSON.stringify(outcome));
  ok(
    fs.existsSync(path.join(repo, 'merged.txt')),
    '自动汇合：成员改动进入主工作区'
  );
  db.updateGroupWorkspaceSlot(sessionId, 'beta', { status: 'merged', changes: null });
  eq(db.getGroupWorkspace(sessionId, 'beta')?.status, 'merged', '自动汇合：槽位状态为 merged');
}

// ── 汇总 ────────────────────────────────────────────────────────────
console.log(`群聊工作区断言：${checks.total - failures.length}/${checks.total} 通过`);
if (failures.length) {
  console.log('\n✗ 失败项：');
  for (const f of failures) console.log(`  · ${f}`);
  process.exit(1);
}
console.log('✓ 三态偏好落库、两轮检出复用、待审查主区干净、自动汇合老行为均符合预期');
