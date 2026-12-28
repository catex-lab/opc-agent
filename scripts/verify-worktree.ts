/**
 * worktree 隔离汇合的真实验证（A244）：起**临时 git 仓库**，把创建、水合、
 * 干净合并、冲突、失败、清理反转全链路真跑一遍。
 *
 * 为什么不用 mock：A225 的丢数据路径全是「git 在真实行为下的分支」——
 * 冲突文件清单、MERGE_HEAD、autostash、分支删除的连带效应，mock 一概
 * 证不了。这里的仓库全部建在 os.tmpdir()，跑完即删，不碰任何真实仓库。
 *
 * 覆盖面：
 *   [1] createWorktrees：检出建在数据目录、node_modules 链接水合；R-13：.env* 默认不复制、仅 copyEnv 显式授权才注入；
 *   [2] clean 槽位：无改动 → 分支即删；
 *   [3] merged：主区脏（autostash）也能合并，Agent 文件进主区、脏改动复原；
 *   [4] conflict：MERGE_HEAD 判定、merge --abort、分支与检出保留、
 *       cleanupWorktrees 带 keep 不删现场、主区内容不被污染；
 *   [5] failed（提交失败）：检出与改动原样保留（A244 反转的核心断言）；
 *   [6] 身份兜底：仓库无 user.name/email 也能提交（注入 OPC Agent）；
 *   [7] 清理反转：全部清完时根目录才删；
 *   [9] R-15：add 失败即 failed 保留现场、commit 后复核残留；
 *   [10] R-13：会话列 group_env_hydrate 读写；
 *   [11] R-14：隔离边界口径（zh/en tooltip 与群聊 note 都说明只隔离源代码）。
 *
 * 运行：npx tsx scripts/verify-worktree.ts（本机需有 git，秒级）
 */

// 必须先于所有 server/** import：worktree.ts 在模块加载时读 OPC_DATA_DIR
import './lib/temp-data-dir.js';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 身份兜底测试要求「全局 git 配置缺席」。把 GIT_CONFIG_GLOBAL 指到空文件
 * （git ≥ 2.32），必须在**动态 import** worktree.ts 之前设置——GIT_ENV 在
 * 模块加载时固化快照，之后改 process.env 不会生效。
 */
const emptyGlobal = path.join(os.tmpdir(), `opc-wt-verify-global-${Date.now()}.cfg`);
fs.writeFileSync(emptyGlobal, '');
process.env.GIT_CONFIG_GLOBAL = emptyGlobal;

// 动态 import：让 GIT_ENV 抓到上面的 GIT_CONFIG_GLOBAL
const { createWorktrees, createOrReuseWorktrees, mergeWorktree, cleanupWorktrees, isGitWorkTree } = await import(
  '../server/worktree.js'
);
const db = await import('../server/db.js');

const failures: string[] = [];
const checks = { total: 0 };

function ok(cond: boolean, label: string, detail?: string) {
  checks.total += 1;
  if (!cond) failures.push(detail ? `${label} —— ${detail}` : label);
}

/** 同步跑一条 git 命令；非零退出会抛错（测试里当作断言失败处理） */
function gitSync(args: string[], cwd: string): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
}

/** 在 merge 状态判定这类「git 拒绝即期望」的场景里吞掉非零退出 */
function gitSyncSoft(args: string[], cwd: string): { ok: boolean; out: string } {
  try {
    return { ok: true, out: gitSync(args, cwd) };
  } catch (e: any) {
    return { ok: false, out: String(e?.stdout ?? e?.message ?? '') };
  }
}

/** 本脚本建过的临时仓库（收尾统一删除） */
const tempRepos: string[] = [];

/** 建一个带基线提交的临时仓库（本地配置了身份，供初始化提交用） */
function makeRepo(name: string): string {
  const dir = path.join(os.tmpdir(), `opc-wt-verify-${name}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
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

// ── [1] 创建与水合 ───────────────────────────────────────────────
const repo = makeRepo('main');
ok(await isGitWorkTree(repo), '创建：临时仓库是 git 工作树');
fs.mkdirSync(path.join(repo, 'node_modules'));
fs.writeFileSync(path.join(repo, 'node_modules', 'lib.js'), 'dep\n');
fs.writeFileSync(path.join(repo, '.env'), 'SECRET=1\n');
const batch = await createWorktrees(repo, ['alpha', 'beta'], 'session-12345678');
ok(batch.slots.size === 2 && batch.failures.length === 0, '创建：两位成员各得一个检出');
ok(batch.root.includes('worktrees'), '创建：根目录在数据目录的 worktrees/ 下', batch.root);
const alpha = batch.slots.get('alpha')!;
const beta = batch.slots.get('beta')!;
ok(fs.existsSync(path.join(alpha.dir, 'base.txt')), '检出：基线文件已检出');
// R-13：默认不注入 .env*（否定式）+ node_modules 链接仍在（肯定式对照）
ok(!fs.existsSync(path.join(alpha.dir, '.env')), 'R-13：默认不把主区 .env 复制进检出');
ok(fs.existsSync(path.join(alpha.dir, 'node_modules')), '水合：node_modules 进检出（链接）');
// R-13：只有显式授权（copyEnv: true）才复制
const batchEnv = await createWorktrees(repo, ['gamma'], 'envhydrate-22223333', { copyEnv: true });
const gamma = batchEnv.slots.get('gamma')!;
ok(fs.existsSync(path.join(gamma.dir, '.env')), 'R-13：显式开启 copyEnv 才复制 .env 进检出');
ok(
  fs.readFileSync(path.join(gamma.dir, '.env'), 'utf8').includes('SECRET=1'),
  'R-13：注入的 .env 内容与主区一致'
);
await cleanupWorktrees(batchEnv, new Set());

// ── [2] clean 槽位：无改动即清 ───────────────────────────────────
{
  const out = await mergeWorktree(batch, alpha, 'Alpha');
  ok(out.kind === 'clean', 'clean：没有文件改动 → clean', JSON.stringify(out));
  ok(
    gitSync(['branch', '--list', alpha.branch], repo).trim() === '',
    'clean：分支随即删除，不留残骸'
  );
}

// ── [3] merged：主区脏也能合并（autostash），Agent 文件进主区 ─────
{
  fs.writeFileSync(path.join(beta.dir, 'feature.txt'), 'feature work\n');
  // 主区先弄脏：以前 merge 会被拒绝（"local changes would be overwritten"），
  // 现在走 --autostash 先收后放
  fs.appendFileSync(path.join(repo, 'base.txt'), 'uncommitted local edit\n');
  const out = await mergeWorktree(batch, beta, 'Beta');
  ok(out.kind === 'merged', 'merged：主区脏不再阻断汇合', JSON.stringify(out));
  if (out.kind === 'merged') {
    ok(out.files === 1, 'merged：改动文件数如实上报', String(out.files));
    ok(
      fs.existsSync(path.join(repo, 'feature.txt')) &&
        // 行尾随 autocrlf 归一（Windows checkout 会放回 CRLF）
        fs.readFileSync(path.join(repo, 'feature.txt'), 'utf8').replace(/\r\n/g, '\n') === 'feature work\n',
      'merged：Agent 的文件已进主工作区'
    );
  }
  ok(
    fs.readFileSync(path.join(repo, 'base.txt'), 'utf8').includes('uncommitted local edit'),
    'autostash：主区未提交改动原样放回'
  );
  ok(
    gitSync(['branch', '--list', beta.branch], repo).trim() === '',
    'merged：分支随即删除'
  );
}

// ── [4] conflict：MERGE_HEAD 判定 + abort + 现场保留 ──────────────
const repo2 = makeRepo('conflict');
{
  const batch2 = await createWorktrees(repo2, ['agent'], 'conflict-87654321');
  const slot = batch2.slots.get('agent')!;
  // 双方改同一文件：检出改完不提交（mergeWorktree 内部会提交），主区提交
  fs.writeFileSync(path.join(slot.dir, 'base.txt'), 'agent version\n');
  fs.writeFileSync(path.join(repo2, 'base.txt'), 'main version\n');
  gitSync(['commit', '-a', '-q', '-m', 'main change'], repo2);

  const out = await mergeWorktree(batch2, slot, 'Agent');
  ok(out.kind === 'conflict', 'conflict：同文件双方改动判为冲突', JSON.stringify(out));
  if (out.kind === 'conflict') {
    ok(out.files.includes('base.txt'), 'conflict：冲突文件清单来自 diff-filter=U');
  }
  const mh = gitSyncSoft(['rev-parse', '-q', '--verify', 'MERGE_HEAD'], repo2);
  ok(!mh.ok, 'conflict：主区已 merge --abort，不再处于合并状态');
  ok(
    // 行尾随 autocrlf 归一：Windows 上 merge --abort 后的 checkout 会把 LF 放回成 CRLF
    fs.readFileSync(path.join(repo2, 'base.txt'), 'utf8').replace(/\r\n/g, '\n') === 'main version\n',
    'conflict：主区内容不被污染（停在提交过的版本）'
  );
  ok(fs.existsSync(slot.dir), 'conflict：检出保留（用户自己去解）');
  ok(gitSync(['branch', '--list', slot.branch], repo2).trim() !== '', 'conflict：分支保留');

  // 清理反转：keep 集合里的槽位与根目录都不删
  await cleanupWorktrees(batch2, new Set(['agent']));
  ok(fs.existsSync(slot.dir), '清理反转：keep 的检出不被删（A225 会把保留现场整个 rm -rf）');
  ok(fs.existsSync(batch2.root), '清理反转：有保留槽位时根目录不删');
}

// ── [5] failed：提交失败 → 检出与改动原样保留（A244 核心） ────────
{
  const batch3 = await createWorktrees(repo2, 'ghost'.split(' '), 'conflict-87654321');
  const slot3 = batch3.slots.get('ghost')!;
  fs.writeFileSync(path.join(slot3.dir, 'w.txt'), 'precious work\n');
  // 删掉分支引用让 commit 失败（worktree 的 HEAD 指向已不存在的分支）——
  // 模拟「提交因环境问题失败」这一类 failed 槽位。以前这类槽位会被
  // cleanupWorktrees 连成果一起清掉。
  gitSync(['update-ref', '-d', `refs/heads/${slot3.branch}`], repo2);
  const out = await mergeWorktree(batch3, slot3, 'Ghost');
  ok(out.kind === 'failed', 'failed：提交失败如实报 failed', JSON.stringify(out));
  ok(fs.existsSync(slot3.dir), 'failed：检出不删（A244：成果不许丢）');
  ok(
    fs.readFileSync(path.join(slot3.dir, 'w.txt'), 'utf8') === 'precious work\n',
    'failed：Agent 的改动还在检出里，可取回'
  );
  await cleanupWorktrees(batch3, new Set(['ghost']));
  ok(fs.existsSync(slot3.dir), 'failed：cleanup 带 keep 同样保留');
}

// ── [6] 身份兜底：仓库完全没配身份也能提交 ────────────────────────
{
  const repo3 = makeRepo('noident');
  gitSync(['config', '--unset', 'user.name'], repo3);
  gitSync(['config', '--unset', 'user.email'], repo3);
  const batch4 = await createWorktrees(repo3, ['writer'], 'noident-11111111');
  const slot4 = batch4.slots.get('writer')!;
  fs.writeFileSync(path.join(slot4.dir, 'code.txt'), 'code\n');
  const out = await mergeWorktree(batch4, slot4, 'Writer');
  ok(out.kind === 'merged', '身份兜底：无 user.name/email 不再让提交失败', JSON.stringify(out));
  ok(
    gitSync(['log', '-1', '--format=%an'], repo3).trim() === 'OPC Agent',
    '身份兜底：汇合提交署名是注入的兜底身份（不覆盖用户配好的身份）'
  );
}

// ── [7] 清理反转：全部槽位清完时根目录才删 ────────────────────────
{
  await cleanupWorktrees(batch, new Set());
  ok(!fs.existsSync(batch.root), '清理：无保留时根目录一并清掉');
}

// ── [8] 编排槽位（uuid 键）：conflict/failed 现场保留，按槽位键查 keep ──
//
// 缺陷（V30-DATA-1 / GRP-1）：路由层 `keep.add(slotKey)` 加的是槽位键
// （编排路径下是 memberId uuid），清理层却按 `slot.agentId` 查 keep ——
// 永远查不中 ⇒ 冲突/失败的检出与分支被当「已合并」删掉。双槽位同 Agent
// 时按 agentId 查还会把没保留的那个也一起留住。这一段全部走真实 git。
{
  const repo4 = makeRepo('orch');
  const mkSession = (id: string) => {
    const now = new Date().toISOString();
    db.createSession({
      id,
      title: '编排槽位保留',
      model: '',
      agent_id: null,
      sdk_session_id: null,
      kind: 'group',
      agent_ids: JSON.stringify(['alpha']),
      orchestration: 'broadcast',
      cwd: repo4,
      reasoning_effort: null,
      scenario_id: null,
      system_prompt: null,
      created_at: now,
      updated_at: now,
    });
  };

  // 8.1 槽位对象自身带 slotKey，且与 batch.slots 的键逐字一致
  const sessionA = `orch-wt-${Date.now()}-a`;
  mkSession(sessionA);
  const uuidLead = '6f1c2a9e-1111-4b2c-9d3e-aaaaaaaaaaaa';
  const uuidRev = '6f1c2a9e-2222-4b2c-9d3e-bbbbbbbbbbbb';
  const batchA = await createOrReuseWorktrees(
    sessionA,
    [
      { agentId: 'alpha', memberId: uuidLead },
      { agentId: 'alpha', memberId: uuidRev },
    ],
    repo4,
    {}
  );
  ok(batchA.slots.size === 2, '编排槽位：两个 uuid 槽位各得一个检出');
  ok(
    [...batchA.slots].every(([k, s]) => s.slotKey === k),
    '编排槽位：槽位对象携带的 slotKey 与 slots 的键一致'
  );
  const leadSlot = batchA.slots.get(uuidLead)!;
  const revSlot = batchA.slots.get(uuidRev)!;
  ok(leadSlot.agentId === 'alpha' && revSlot.agentId === 'alpha', '编排槽位：两份槽位的 agentId 是同一个 Agent');
  ok(leadSlot.slotKey === uuidLead && revSlot.slotKey === uuidRev, '编排槽位：slotKey 是 uuid 而不是 agentId');

  // 8.2 conflict 槽位：路由层 keep.add(uuid)，cleanup 必须保留检出/分支/根目录
  fs.writeFileSync(path.join(leadSlot.dir, 'base.txt'), 'lead version\n');
  fs.writeFileSync(path.join(repo4, 'base.txt'), 'main version\n');
  gitSync(['commit', '-a', '-q', '-m', 'main change'], repo4);
  const conflictOut = await mergeWorktree(batchA, leadSlot, 'Lead');
  ok(conflictOut.kind === 'conflict', '编排冲突：同文件双方改动判为冲突', JSON.stringify(conflictOut));

  // 8.3 双槽位同 Agent：另一个槽位（rev）未保留 → cleanup 只删它，保留 lead
  const keep = new Set<string>();
  if (conflictOut.kind === 'conflict') keep.add(uuidLead);
  await cleanupWorktrees(batchA, keep);
  ok(fs.existsSync(leadSlot.dir), '编排冲突：keep 的 uuid 槽位检出保留（按 agentId 查会误删）');
  ok(
    gitSync(['branch', '--list', leadSlot.branch], repo4).trim() !== '',
    '编排冲突：keep 的 uuid 槽位分支保留'
  );
  ok(fs.existsSync(batchA.root), '编排冲突：有保留槽位时根目录不删');
  ok(!fs.existsSync(revSlot.dir), '双槽位同 Agent：未保留的另一个槽位检出被清掉（不连带保留）');
  ok(
    gitSync(['branch', '--list', revSlot.branch], repo4).trim() === '',
    '双槽位同 Agent：未保留的另一个槽位分支被清掉'
  );

  // 8.4 failed 槽位（uuid 键）：路由层 keep.add(uuid) 同样保留现场
  const sessionB = `orch-wt-${Date.now()}-b`;
  mkSession(sessionB);
  const uuidFail = '6f1c2a9e-3333-4b2c-9d3e-cccccccccccc';
  const batchB = await createOrReuseWorktrees(sessionB, [{ agentId: 'alpha', memberId: uuidFail }], repo4, {});
  const failSlot = batchB.slots.get(uuidFail)!;
  fs.writeFileSync(path.join(failSlot.dir, 'precious.txt'), 'keep me\n');
  // 删分支引用让 commit 失败（与 [5] 同款模拟 failed 槽位）
  gitSync(['update-ref', '-d', `refs/heads/${failSlot.branch}`], repo4);
  const failOut = await mergeWorktree(batchB, failSlot, 'Alpha');
  ok(failOut.kind === 'failed', '编排失败：提交失败如实报 failed', JSON.stringify(failOut));
  const keepFail = new Set<string>();
  if (failOut.kind === 'failed') keepFail.add(uuidFail);
  await cleanupWorktrees(batchB, keepFail);
  ok(fs.existsSync(failSlot.dir), '编排失败：keep 的 uuid 槽位检出不删（A244：成果不许丢）');
  ok(
    fs.existsSync(path.join(failSlot.dir, 'precious.txt')),
    '编排失败：Agent 的改动仍在检出里'
  );
  ok(fs.existsSync(batchB.root), '编排失败：有保留槽位时根目录不删');
}

// ── [9] 暂存失败（R-15）：add 失败即 failed，绝不继续 commit/merge/清理 ──
{
  const repo5 = makeRepo('addfail');
  const batch5 = await createWorktrees(repo5, ['addfail'], 'addfail-22222222');
  const slot5 = batch5.slots.get('addfail')!;
  fs.writeFileSync(path.join(slot5.dir, 'work.txt'), 'agent work\n');
  // 在检出自己的 index 旁放 index.lock：git add 必然失败（"Unable to create index.lock"）
  const idxPath = gitSync(['rev-parse', '--git-path', 'index'], slot5.dir).trim();
  const idxAbs = path.isAbsolute(idxPath) ? idxPath : path.resolve(slot5.dir, idxPath);
  fs.mkdirSync(path.dirname(idxAbs), { recursive: true });
  fs.writeFileSync(`${idxAbs}.lock`, '');
  const headBefore = gitSync(['rev-parse', 'HEAD'], repo5).trim();
  const out = await mergeWorktree(batch5, slot5, 'AddFail');
  ok(out.kind === 'failed', 'R-15：git add 失败如实报 failed（不再继续 commit/merge）', JSON.stringify(out));
  ok(out.kind === 'failed' && /^暂存改动失败/.test(out.reason), 'R-15：失败原因指向暂存阶段（不是 commit 阶段的报错）', out.kind === 'failed' ? out.reason : '');
  ok(gitSync(['rev-parse', 'HEAD'], repo5).trim() === headBefore, 'R-15：主区 HEAD 未动（没有把半截改动合进来）');
  ok(fs.existsSync(slot5.dir) && fs.existsSync(path.join(slot5.dir, 'work.txt')), 'R-15：检出与改动原样保留');
  ok(gitSync(['branch', '--list', slot5.branch], repo5).trim() !== '', 'R-15：分支保留');
  ok(!fs.existsSync(path.join(repo5, 'work.txt')), 'R-15：Agent 改动未被合并进主区');
  // 清掉锁后重试：同一槽位可正常汇合（证明失败只因锁，不是夹具坏了）
  fs.rmSync(`${idxAbs}.lock`, { force: true });
  const retry = await mergeWorktree(batch5, slot5, 'AddFail');
  ok(retry.kind === 'merged', 'R-15：解除失败条件后同一槽位可正常汇合', JSON.stringify(retry));
  ok(fs.readFileSync(path.join(repo5, 'work.txt'), 'utf8').replace(/\r\n/g, '\n') === 'agent work\n', 'R-15：解除后改动完整进入主区');
}

// ── [10] R-13：会话列 group_env_hydrate 读写（缺省 NULL / 0 = 不注入）──
{
  const id = `env-hydrate-${Date.now()}`;
  const now = new Date().toISOString();
  db.createSession({
    id,
    title: 'env hydrate',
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
  ok(db.getSession(id)?.group_env_hydrate == null, 'R-13：新建会话 group_env_hydrate 缺省为空（不注入）');
  db.updateSession(id, { group_env_hydrate: 1 });
  ok(db.getSession(id)?.group_env_hydrate === 1, 'R-13：updateSession 可落库 group_env_hydrate=1');
  db.updateSession(id, { group_env_hydrate: 0 });
  ok(db.getSession(id)?.group_env_hydrate === 0, 'R-13：updateSession 可关闭 group_env_hydrate=0');
}

// ── [11] R-14：隔离边界口径（只隔离源代码，node_modules 与主区共享）──
{
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const zh = fs.readFileSync(path.join(root, 'src/i18n/zh.ts'), 'utf8');
  const en = fs.readFileSync(path.join(root, 'src/i18n/en.ts'), 'utf8');
  const groupTs = fs.readFileSync(path.join(root, 'server/routes/chat/group.ts'), 'utf8');
  const lineOf = (src: string, key: string): string => {
    const m = src.match(new RegExp(`'${key}':\\s*'([^']*)'`));
    return m?.[1] ?? '';
  };
  const zhOn = lineOf(zh, 'header.worktreeOnTip');
  const zhAuto = lineOf(zh, 'header.worktreeAutoTip');
  const enOn = lineOf(en, 'header.worktreeOnTip');
  const enAuto = lineOf(en, 'header.worktreeAutoTip');
  ok(
    /只隔离源代码/.test(zhOn) && /node_modules/.test(zhOn),
    'R-14：zh 开启态 tooltip 说明只隔离源代码、node_modules 共享',
    zhOn
  );
  ok(
    /只隔离源代码/.test(zhAuto) && /node_modules/.test(zhAuto),
    'R-14：zh 自动态 tooltip 说明只隔离源代码、node_modules 共享',
    zhAuto
  );
  ok(
    /source only/i.test(enOn) && /node_modules/.test(enOn),
    'R-14：en 开启态 tooltip 说明 source only、node_modules shared',
    enOn
  );
  ok(
    /source only/i.test(enAuto) && /node_modules/.test(enAuto),
    'R-14：en 自动态 tooltip 说明 source only、node_modules shared',
    enAuto
  );
  ok(
    /只隔离源代码/.test(groupTs) && /node_modules 与主区共享/.test(groupTs),
    'R-14：群聊 note 含隔离边界口径',
    groupTs.match(/并行隔离只隔离源代码[^'"]*/)?.[0] ?? ''
  );
}

// ── 收尾：删临时仓库与残留数据 ───────────────────────────────────
for (const dir of tempRepos) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* Windows 上 git 可能还没放干净句柄，留给系统清理 */
  }
}
try {
  fs.rmSync(emptyGlobal, { force: true });
} catch {
  /* 非关键 */
}

// ── 汇总 ─────────────────────────────────────────────────────────
console.log(`worktree 汇合断言：${checks.total - failures.length}/${checks.total} 通过`);
if (failures.length) {
  console.log('\n✗ 失败项：');
  for (const f of failures) console.log(`  · ${f}`);
  process.exit(1);
}
console.log('✓ 创建/水合、clean/merged/conflict/failed、身份兜底、清理反转全部符合预期');
