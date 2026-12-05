/**
 * 群聊待审查变更（C4 期四）的回归闸门。
 *
 * ## 为什么分两层
 *
 * 「采纳」的真实语义全在 git 里：merge --no-ff、冲突判定、abort 后主区回到
 * 干净状态。夹具层（假 git / 假目录）证不了这些 —— 它只会证明「函数被调用了」。
 * 所以这一层用**真临时仓库 + 真 SQLite**跑 `buildReviewSnapshot` / `applyDecision`。
 *
 * 第二层才起真服务端，验路由层独有的契约：非法 action 是 400 而不是静默纠正、
 * discard 缺 confirm 是 400 + needConfirm、未知会话 404。这些判定只存在于
 * 路由里，模块层看不见（同一份判定写在两处就会漂移，所以只测一处）。
 *
 * ## 反向探针
 *
 * `scripts/verify-group-review-probe.ts` 把 adopt 的「先校验可采纳」删掉，
 * 本闸门的冲突断言必须精确变红。探针不进主链（它会临时改工作树）。
 *
 * 运行：npm run verify:group-review（已挂进 verify:ui）
 */

// 必须先于所有 server/** import：db.ts / paths.ts 在模块加载时读 OPC_DATA_DIR
import './lib/temp-data-dir.js';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';

const db = await import('../server/db.js');
const wt = await import('../server/worktree.js');
const review = await import('../server/group-review.js');

const ROOT = process.cwd();
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'opc-review-'));
const E2E_DATA = path.join(TMP, 'e2e-data');
fs.mkdirSync(E2E_DATA, { recursive: true });

const failures: string[] = [];
const checks = { total: 0 };

function ok(cond: unknown, label: string, detail?: string): void {
  checks.total += 1;
  if (!cond) failures.push(detail ? `${label} —— ${detail}` : label);
}

function eq(actual: unknown, expected: unknown, label: string): void {
  checks.total += 1;
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) failures.push(`${label}\n      实际: ${a}\n      期望: ${e}`);
}

function group(title: string): void {
  console.log(`\n── ${title} ──`);
}

const gitSync = (args: string[], cwd: string): string =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    env: { ...process.env, LC_ALL: 'C', LANGUAGE: 'C' },
  }).trim();

/** Windows 上 checkout 会把 LF 放回 CRLF，比较前统一 */
const readNorm = (file: string): string => fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');

const tempRepos: string[] = [];

function makeRepo(name: string): string {
  const dir = path.join(TMP, `repo-${name}`);
  fs.mkdirSync(dir, { recursive: true });
  tempRepos.push(dir);
  gitSync(['init', '-q'], dir);
  gitSync(['config', 'user.email', 'tester@t.local'], dir);
  gitSync(['config', 'user.name', 'tester'], dir);
  fs.writeFileSync(path.join(dir, 'base.txt'), 'base\n');
  gitSync(['add', '.'], dir);
  gitSync(['commit', '-q', '-m', 'base'], dir);
  return dir;
}

/** 建一个群会话（cwd 绑到临时仓库），返回 sessionId */
function makeSession(repo: string, id: string): string {
  const now = new Date().toISOString();
  db.createSession({
    id,
    title: '审查闸门',
    model: '',
    agent_id: null,
    sdk_session_id: null,
    kind: 'group',
    agent_ids: JSON.stringify(['alpha', 'beta']),
    orchestration: 'broadcast',
    cwd: repo,
    reasoning_effort: null,
    scenario_id: null,
    system_prompt: null,
    group_worktree: 1,
    auto_merge: 0,
    created_at: now,
    updated_at: now,
  } as never);
  return id;
}

// ═══════════════════════ [1] 纯函数 ═══════════════════════
group('1. porcelainPath：从 git 输出取路径');
{
  eq(review.porcelainPath(' M src/a.ts'), 'src/a.ts', 'porcelain：修改行取路径');
  eq(review.porcelainPath('?? new.txt'), 'new.txt', 'porcelain：未跟踪行取路径');
  eq(review.porcelainPath('A  staged.ts'), 'staged.ts', 'porcelain：新增暂存行取路径');
  eq(review.porcelainPath('R  old.ts -> new.ts'), 'new.ts', 'porcelain：重命名取后半段');
  eq(review.porcelainPath(' M 目录/带 空格.ts'), '目录/带 空格.ts', 'porcelain：路径里带空格不被截断');
  eq(review.porcelainPath(' M 路径 -> 带箭头的名字.ts'), '带箭头的名字.ts', 'porcelain：只在第一个箭头处切');
}

group('2. findConflictFiles：多成员同文件才算冲突');
{
  eq(review.findConflictFiles([]), [], '冲突：空输入返回空');
  eq(
    review.findConflictFiles([
      { slotKey: 'alpha', files: ['a.ts', 'b.ts'] },
      { slotKey: 'beta', files: ['c.ts'] },
    ]),
    [],
    '冲突：各改各的文件不算冲突'
  );
  eq(
    review.findConflictFiles([
      { slotKey: 'alpha', files: ['a.ts', 'shared.ts'] },
      { slotKey: 'beta', files: ['shared.ts', 'z.ts'] },
    ]),
    ['shared.ts'],
    '冲突：两人都改的文件被点名（且只点名这一个）'
  );
  eq(
    review.findConflictFiles([
      { slotKey: 'alpha', files: ['x.ts'] },
      { slotKey: 'beta', files: ['x.ts'] },
      { slotKey: 'gamma', files: ['x.ts'] },
    ]),
    ['x.ts'],
    '冲突：三人同改也只是一条（不重复计数）'
  );
  // 同一个人重复列出同一文件（porcelain 里重命名会出两行）不该自冲突
  eq(
    review.findConflictFiles([{ slotKey: 'alpha', files: ['a.ts', 'a.ts'] }]),
    [],
    '冲突：同一成员重复列同一文件不算冲突'
  );
  /**
   * 二期：归属按**槽位**算。
   *
   * 同一个 Agent 的主控槽位与审查槽位改了同一文件，是两处独立改动 —— 采纳
   * 一边就覆盖另一边。若按 agentId 归属，这两行会被当成「自己和自己」，
   * 永远不冲突，而 UI 会给两边都亮出「采纳」按钮。
   */
  eq(
    review.findConflictFiles([
      { slotKey: 'm-lead', files: ['x.ts'] },
      { slotKey: 'm-review', files: ['x.ts'] },
    ]),
    ['x.ts'],
    '冲突：同一 Agent 的两个槽位改同一文件也算冲突'
  );
}

group('3. adoptBlockReason：五种不可采纳状态');
{
  eq(review.adoptBlockReason('merged', [], ['a.ts']), '已合并', '受阻：已合并');
  ok(
    !!review.adoptBlockReason('conflict', [], ['a.ts'])?.includes('冲突'),
    '受阻：冲突状态给出冲突原因'
  );
  ok(
    !!review.adoptBlockReason('failed', [], ['a.ts'])?.includes('失败'),
    '受阻：失败状态给出失败原因'
  );
  eq(review.adoptBlockReason('abandoned', [], ['a.ts']), '槽位已废弃', '受阻：已废弃');
  eq(
    review.adoptBlockReason('pending_review', [], ['a.ts']),
    undefined,
    '可采纳：待审查且无冲突 → 不阻断'
  );
  eq(
    review.adoptBlockReason('active', [], ['a.ts']),
    undefined,
    '可采纳：执行中但已有产出 → 不阻断'
  );
  ok(
    !!review.adoptBlockReason('pending_review', ['shared.ts'], ['a.ts', 'shared.ts'])?.includes('同一文件'),
    '受阻：碰到共享文件时拒绝单独采纳'
  );
  eq(
    review.adoptBlockReason('pending_review', ['other.ts'], ['a.ts']),
    undefined,
    '可采纳：共享文件与自己无关时照常可采纳'
  );
}

group('4. isReviewAction：非法值不静默纠正');
{
  eq(review.isReviewAction('adopt'), true, '动作校验：adopt');
  eq(review.isReviewAction('keep'), true, '动作校验：keep');
  eq(review.isReviewAction('discard'), true, '动作校验：discard');
  eq(review.isReviewAction('merge'), false, '动作校验：merge 不是合法动作');
  eq(review.isReviewAction('ADOPT'), false, '动作校验：大小写不宽容');
  eq(review.isReviewAction(''), false, '动作校验：空串拒绝');
  eq(review.isReviewAction(null), false, '动作校验：null 拒绝');
  eq(review.isReviewAction(1), false, '动作校验：数字拒绝');
}

// ═══════════════════════ [5] 真仓库 + 真 SQLite ═══════════════════════
group('5. 真仓库：快照 / 采纳 / 保留 / 丢弃');

const repoA = makeRepo('a');
const sessionA = makeSession(repoA, 'review-session-a-11111111');
const batchA = await wt.createWorktrees(repoA, ['alpha', 'beta'], sessionA);
ok(batchA.slots.size === 2, '夹具：两位成员各得一个检出');

const alphaDir = batchA.slots.get('alpha')!.dir;
const betaDir = batchA.slots.get('beta')!.dir;
const alphaBranch = batchA.slots.get('alpha')!.branch;
const betaBranch = batchA.slots.get('beta')!.branch;

db.upsertGroupWorkspaceSlot({
  sessionId: sessionA,
  agentId: 'alpha',
  dir: alphaDir,
  branch: alphaBranch,
  status: 'pending_review',
});
db.upsertGroupWorkspaceSlot({
  sessionId: sessionA,
  agentId: 'beta',
  dir: betaDir,
  branch: betaBranch,
  status: 'pending_review',
});

fs.writeFileSync(path.join(alphaDir, 'alpha.txt'), 'alpha work\n');
fs.writeFileSync(path.join(betaDir, 'beta.txt'), 'beta work\n');

{
  const snap = await review.buildReviewSnapshot(sessionA);
  eq(snap.sessionId, sessionA, '快照：sessionId 原样返回');
  eq(snap.baseDir, repoA, '快照：baseDir 取自会话 cwd（不是进程 cwd）');
  eq(snap.slots.length, 2, '快照：两个槽位都在');
  eq(snap.conflictFiles, [], '快照：各改各的文件 → 无冲突');
  eq(snap.hasAdoptable, true, '快照：至少一个可采纳');
  const alphaSlot = snap.slots.find(s => s.agentId === 'alpha')!;
  eq(alphaSlot.changeCount, 1, '快照：改动文件数如实统计');
  eq(alphaSlot.files, ['alpha.txt'], '快照：改动文件来自真实 git status');
  eq(alphaSlot.adoptable, true, '快照：无冲突槽位可采纳');
}

{
  // 采纳 alpha：真的合并进主区
  const r = await review.applyDecision(sessionA, 'alpha', 'adopt');
  ok(r.ok, '采纳：返回成功', r.error);
  eq(r.merged?.files, 1, '采纳：上报合并文件数');
  ok(
    fs.existsSync(path.join(repoA, 'alpha.txt')) &&
      readNorm(path.join(repoA, 'alpha.txt')) === 'alpha work\n',
    '采纳：文件真的进了主工作区（不是只改状态）'
  );
  eq(
    db.getGroupWorkspace(sessionA, 'alpha')?.status,
    'merged',
    '采纳：槽位状态落库为 merged'
  );
  ok(
    gitSync(['branch', '--list', alphaBranch], repoA) === '',
    '采纳：分支随即删除，不留残骸'
  );
  ok(!!r.note && r.note.includes('alpha'), '采纳：note 可追溯（含成员名）', r.note);
}

{
  // 采纳过的槽位不能再采纳
  const again = await review.applyDecision(sessionA, 'alpha', 'adopt');
  eq(again.ok, false, '采纳：已合并的槽位拒绝二次采纳');
  ok(
    !!again.error && again.error.includes('已合并'),
    '采纳：拒绝原因写明「已合并」',
    again.error
  );
  const snap = await review.buildReviewSnapshot(sessionA);
  eq(
    snap.slots.find(s => s.agentId === 'alpha')?.adoptable,
    false,
    '快照：已合并槽位不再可采纳'
  );
}

{
  // 保留 beta：不动主区，现场保留，note 给出分支与路径
  const before = fs.existsSync(path.join(repoA, 'beta.txt'));
  const r = await review.applyDecision(sessionA, 'beta', 'keep');
  ok(r.ok, '保留：返回成功', r.error);
  eq(before, false, '保留：主区本来就没有 beta 的文件');
  eq(
    fs.existsSync(path.join(repoA, 'beta.txt')),
    false,
    '保留：主区仍然干净（保留不是合并）'
  );
  eq(
    db.getGroupWorkspace(sessionA, 'beta')?.status,
    'pending_review',
    '保留：状态停在 pending_review（还等着人决定）'
  );
  ok(!!r.kept && r.kept.branch === betaBranch, '保留：note 带分支名', JSON.stringify(r.kept));
  ok(
    !!r.kept && fs.existsSync(r.kept.dir) && fs.existsSync(path.join(r.kept.dir, 'beta.txt')),
    '保留：检出与改动都还在磁盘上'
  );
}

{
  // 丢弃 beta：槽位标 abandoned，磁盘不删（E: 盘删除进回收站不释放空间）
  const dirBefore = db.getGroupWorkspace(sessionA, 'beta')!.dir;
  const r = await review.applyDecision(sessionA, 'beta', 'discard');
  ok(r.ok, '丢弃：返回成功', r.error);
  eq(
    db.getGroupWorkspace(sessionA, 'beta')?.status,
    'abandoned',
    '丢弃：状态落库为 abandoned'
  );
  eq(
    fs.existsSync(dirBefore),
    true,
    '丢弃：磁盘检出保留（不在服务端偷偷 rm -rf）'
  );
  const snap = await review.buildReviewSnapshot(sessionA);
  eq(
    snap.slots.find(s => s.agentId === 'beta')?.changeCount,
    0,
    '丢弃：快照里不再读它的改动文件'
  );
  eq(snap.hasAdoptable, false, '丢弃：没有可采纳槽位了');
}

{
  const r = await review.applyDecision(sessionA, 'ghost', 'keep');
  eq(r.ok, false, '未知成员：拒绝而不是静默成功');
  ok(!!r.error && r.error.includes('槽位'), '未知成员：原因说明没有槽位', r.error);
}

// ═══════════════════════ [6] 冲突：不许假装安全 ═══════════════════════
group('6. 真仓库：两人改同一文件');
{
  const repoB = makeRepo('b');
  const sessionB = makeSession(repoB, 'review-session-b-22222222');
  const batchB = await wt.createWorktrees(repoB, ['alpha', 'beta'], sessionB);
  const aDir = batchB.slots.get('alpha')!.dir;
  const bDir = batchB.slots.get('beta')!.dir;
  for (const [id, dir] of [['alpha', aDir], ['beta', bDir]] as const) {
    db.upsertGroupWorkspaceSlot({
      sessionId: sessionB,
      agentId: id,
      dir,
      branch: batchB.slots.get(id)!.branch,
      status: 'pending_review',
    });
    fs.writeFileSync(path.join(dir, 'shared.txt'), `${id} version\n`);
  }

  const snap = await review.buildReviewSnapshot(sessionB);
  eq(snap.conflictFiles, ['shared.txt'], '冲突：共享文件被点名');
  eq(snap.hasAdoptable, false, '冲突：没有任何槽位可采纳');
  for (const slot of snap.slots) {
    eq(slot.adoptable, false, `冲突：${slot.agentId} 不可单独采纳`);
    ok(
      !!slot.blockedReason && slot.blockedReason.includes('同一文件'),
      `冲突：${slot.agentId} 的受阻原因写明是共享文件`,
      slot.blockedReason
    );
  }

  const r = await review.applyDecision(sessionB, 'alpha', 'adopt');
  eq(r.ok, false, '冲突：采纳被服务端拒绝（不靠 UI 藏按钮）');
  ok(
    !!r.error && r.error.includes('同一文件'),
    '冲突：拒绝原因与快照同源',
    r.error
  );
  eq(
    fs.existsSync(path.join(repoB, 'shared.txt')),
    false,
    '冲突：主区没有被污染'
  );
  eq(
    db.getGroupWorkspace(sessionB, 'alpha')?.status,
    'pending_review',
    '冲突：状态不变（拒绝不留副作用）'
  );
}

// ═══════════════════════ [7] 源码契约 ═══════════════════════
group('7. 源码契约：采纳只能走 mergeWorktree');
{
  const src = fs.readFileSync(path.join(ROOT, 'server/group-review.ts'), 'utf8');
  // 剥注释再锚行首：注释里写着「绝不 rebase / 绝不 push」，按整块文本搜会假绿
  const code = src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1');
  ok(
    /mergeWorktree\(/.test(code),
    '契约：adopt 调用 mergeWorktree（不自己拼 git merge）'
  );
  ok(
    !/['"`]rebase['"`]/.test(code),
    '契约：没有任何 rebase 调用'
  );
  ok(
    !/['"`]push['"`]/.test(code),
    '契约：没有任何 push 调用'
  );
  ok(
    /status:\s*'merged'/.test(code),
    '契约：合并成功才把状态写成 merged'
  );
  // 拒绝「先改状态再合并」的顺序错误：adoptable 校验必须出现在 mergeWorktree 之前
  const idxGuard = code.indexOf('target.adoptable');
  const idxMerge = code.indexOf('mergeWorktree(');
  ok(
    idxGuard >= 0 && idxMerge > idxGuard,
    '契约：可采纳校验在合并之前（否则冲突槽位会先被标成 merged）'
  );
}

// ═══════════════════════ [8] 真服务端：路由层契约 ═══════════════════════
group('8. 真服务端：路由层契约');

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const addr = s.address();
      const p = typeof addr === 'object' && addr ? addr.port : 0;
      s.close(() => resolve(p));
    });
  });
}

let child: ChildProcess | null = null;

function killTree(c: ChildProcess | null): void {
  if (!c || c.exitCode != null || !c.pid) return;
  if (process.platform === 'win32') {
    spawn('taskkill', ['/pid', String(c.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  } else c.kill('SIGTERM');
}

const e2eRepo = makeRepo('e2e');

try {
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  child = spawn(
    process.execPath,
    [
      '--require', path.join(ROOT, 'node_modules/tsx/dist/preflight.cjs'),
      '--import', 'file:///' + path.join(ROOT, 'node_modules/tsx/dist/loader.mjs').replace(/\\/g, '/'),
      path.join(ROOT, 'server/index.ts'),
    ],
    {
      cwd: ROOT,
      windowsHide: true,
      env: {
        ...process.env,
        PORT: String(port),
        OPC_DATA_DIR: E2E_DATA,
        NODE_ENV: 'test',
        NODE_OPTIONS: '',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );
  let errLog = '';
  child.stderr?.on('data', d => { errLog += String(d); });
  child.stdout?.on('data', () => { /* 只留 stderr 诊断 */ });

  const deadline = Date.now() + 45_000;
  let ready = false;
  while (Date.now() < deadline) {
    if (child.exitCode != null) break;
    try {
      if ((await fetch(`${base}/api/sessions`)).ok) { ready = true; break; }
    } catch { /* 还没起来 */ }
    await new Promise(r => setTimeout(r, 400));
  }
  ok(ready, '服务端真的起来了（HTTP 探活，不认日志文案）', ready ? `:${port}` : errLog.slice(-220));

  if (ready) {
    const created = await fetch(`${base}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'group', agentIds: ['alpha', 'beta'], cwd: e2eRepo, orchestration: 'broadcast' }),
    });
    const createdBody = (await created.json()) as any;
    const sid = createdBody?.session?.id;
    ok(!!sid, '夹具：经 POST /api/sessions 建出群会话', JSON.stringify(createdBody).slice(0, 160));

    const snapRes = await fetch(`${base}/api/group-workspaces/${sid}/review`);
    eq(snapRes.status, 200, '快照：GET review 返回 200');
    const snapBody = (await snapRes.json()) as any;
    eq(snapBody.slots, [], '快照：没有槽位时是空数组（不是 404）');
    eq(snapBody.hasAdoptable, false, '快照：空槽位时 hasAdoptable=false');

    const badAction = await fetch(`${base}/api/group-workspaces/${sid}/decide`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: 'alpha', action: 'merge' }),
    });
    eq(badAction.status, 400, '路由：非法 action 是 400（不静默纠正成 adopt）');

    const noConfirm = await fetch(`${base}/api/group-workspaces/${sid}/decide`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: 'alpha', action: 'discard' }),
    });
    eq(noConfirm.status, 400, '路由：discard 缺 confirm 是 400');
    const noConfirmBody = (await noConfirm.json()) as any;
    eq(noConfirmBody.needConfirm, true, '路由：400 响应带 needConfirm 让 UI 弹二次确认');

    const noAgent = await fetch(`${base}/api/group-workspaces/${sid}/decide`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'keep' }),
    });
    eq(noAgent.status, 400, '路由：缺 agentId 是 400');

    const unknownSession = await fetch(`${base}/api/group-workspaces/nope-${Date.now()}/review`);
    eq(unknownSession.status, 404, '路由：未知会话的 review 是 404');

    const unknownDecide = await fetch(`${base}/api/group-workspaces/nope-${Date.now()}/decide`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: 'alpha', action: 'keep' }),
    });
    eq(unknownDecide.status, 404, '路由：未知会话的 decide 是 404');

    // 有槽位但没有该成员 → 409（决策失败不是客户端参数错）
    const missingSlot = await fetch(`${base}/api/group-workspaces/${sid}/decide`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: 'ghost', action: 'keep' }),
    });
    eq(missingSlot.status, 409, '路由：成员没有槽位时是 409（业务失败，不是 400）');
  }
} finally {
  killTree(child);
}

// ═══════════════════════ 收尾 ═══════════════════════
for (const dir of tempRepos) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 收尾尽力而为 */ }
}
try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* 同上 */ }

console.log(`\n═══ 结果：${checks.total - failures.length} 通过 / ${failures.length} 失败 ═══`);
if (failures.length) {
  for (const f of failures) console.log(`  ✗ ${f}`);
  process.exit(1);
}
