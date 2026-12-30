/**
 * 群聊并行任务的 git worktree 隔离（A225，A244 修复汇合与清理的丢数据路径）。
 *
 * ## 它解决什么问题
 *
 * 群聊的 broadcast / mention / leader 模式是**并行**的（orchestrator.ts 的 Promise.all）：
 * 几个成员同时改同一个仓库的同一批文件，后写的覆盖先写的——这不是体验问题，
 * 是群聊形态的硬伤。业界对这个问题的通用答案是 git worktree：每个并行执行体
 * 一个独立检出（共享同一份仓库对象库，不像 clone 那样整份拷贝），跑完把产出
 * **汇合**回主工作区。
 *
 * ## 生命周期
 *
 *   创建（每成员一个）          汇合（串行，按成员顺序）            清理
 *   worktree add -b <分支>  →  worktree 内 add+commit      →  merged/clean 的
 *   基于主区当前提交，检出在    主区 merge --no-ff <分支>           槽位删 worktree+分支
 *   data/worktrees/<群>                                         其余一律保留
 *
 * 汇合策略（写死，防走偏）：
 *   - 无改动 → 什么也不做，note 说「没有文件改动」；
 *   - 干净合并 → --no-ff 留汇合节点，note 报改动文件数；
 *   - **冲突 → 立即停**：主区 `merge --abort` 保持原状，分支与 worktree
 *     **保留**（用户可以自己去 worktree 里解），note 列冲突文件。
 *     绝不自动 rebase / 绝不挑一边——那是在替用户做不可逆的决定。
 *   - **绝不 push**。汇合只发生在本地。
 *
 * ## A244 修了哪些丢数据的路径
 *
 *   1. **failed 槽位不再被删**：提交身份缺失 / pre-commit 拒绝 / 主区脏导致
 *      merge 被拒，以前都会被 `cleanupWorktrees` 连目录带分支清掉——Agent 的
 *      改动就没了。现在清理规则反转：**只有 merged / clean 的槽位清**，
 *      failed / conflict / 中止 / 异常一律保留分支和检出，note 告诉用户在哪。
 *   2. **保留的检出不再被误删**：以前 cleanupWorktrees 最后无条件 rm -rf 整个
 *      根目录，把「保留」的冲突检出也埋了。现在只在没有保留槽位时才删根目录。
 *   3. **检出根目录从 os.tmpdir() 挪到 data/worktrees/<群>**：tmp 的「用完即清」
 *      和「保留现场」天然矛盾（OS 会清 tmp，用户却找不到 tmp 里的东西）。
 *      挪到数据目录后，残留是可发现、可管理的（与 images/、avatars/ 同级）。
 *   4. **提交不再依赖本机 git 配置、不被钩子拦**：身份缺失时注入兜底身份
 *      （探一次，commit 与 merge 两处共用——`merge --no-ff` 自己也要创建
 *      汇合提交），`--no-verify` + `commit.gpgsign=false`——这是机器替用户
 *      做的一次汇合提交，不是用户本人的工作提交，不该被 lint-staged / gpg 卡住。
 *   5. **主区脏不再让 merge 被拒**：`merge --autostash` 先把主区未提交改动
 *      收起、合并完再放回去（中止时也会自动恢复）。
 *   6. **冲突判定不再解析 git 文案**：以前正则匹配 `CONFLICT|Both modified`，
 *      中文 locale 且装了翻译的 Linux 上会失配 → 判成 failed 且不 abort，
 *      主区停在合并一半的状态。现在看 `MERGE_HEAD` 是否存在（locale 无关），
 *      冲突文件清单用 `diff --name-only --diff-filter=U`（输出是路径，不走 i18n）。
 *      所有 git 调用统一带 `LC_ALL=C`，把「输出被翻译」这个变量整个钉死。
 *   7. **检出不再缺 node_modules**：创建后把主区的 node_modules 链接
 *      （Windows 用 junction，免管理员）进来——否则 Agent 在检出里跑测试/构建
 *      第一步就失败。水合产物同时写进**检出私有**的 info/exclude：不让它们进
 *      status、不进 add -A，否则汇合必撞车。
 *      **`.env*` 默认不复制（R-13）**：主区 `.env` 往往含数据库密码/云凭据，
 *      复制进检出等于把秘密交给并行 Agent；只有用户显式开启 copyEnv（群聊设置
 *      「向隔离检出注入 .env 配置」，默认关）才注入。HYDRATE_EXCLUDES 始终排除
 *      `.env*` 的汇合提交，与是否注入无关。
 *
 * ## 为什么基线仍是主区「当前提交」（HEAD）
 *
 * worktree add 必须基于一个提交；主区未提交的改动进不了检出。这个缺口用
 * `--autostash` 从汇合侧补（合并时自动收放），而不是在检出侧复制脏改动——
 * 把用户的半成品改动复制进 Agent 的工作区，等于让 Agent 在用户没保存的
 * 状态上继续写，撤回起来说不清。
 */

import { execFile, execFileSync } from 'node:child_process';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { promises as fsPromises } from 'node:fs';
import { dataDirPath } from './paths.js';
import { agentChildEnv } from './child-env.js';
import * as db from './db.js';

/** 单条 git 命令的预算。正常毫秒级；网络完全不参与（绝不 push/pull） */
const GIT_TIMEOUT_MS = 30_000;

/**
 * git 子进程的环境。LC_ALL/LANGUAGE 钉成 C：让输出**确定是英文**。
 * 不钉的话，Linux 部署 + 中文 locale + 带翻译的 git（apt/dnf 版自带 l10n）
 * 会把部分消息翻成中文——虽然 A244 之后判定不再依赖文案，但日志一致性
 * 仍值得钉死，成本为零。Git for Windows 不带 .mo，此项对它无感。
 */
// 统一走 agentChildEnv 出口：git 子进程不需要也不该拿到本机 token / 厂商 Key
const gitEnv = (extra?: Record<string, string>) => ({
  ...agentChildEnv({ LC_ALL: 'C', LANGUAGE: 'C' }),
  ...(extra ?? {}),
});

export function git(
  args: string[],
  cwd: string,
  /** C4：额外环境变量（如 GIT_INDEX_FILE 指临时 index）。不覆盖 GIT_ENV 的钉死项 */
  extraEnv?: Record<string, string>
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise(resolve => {
    execFile(
      'git',
      args,
      { cwd, timeout: GIT_TIMEOUT_MS, windowsHide: true, maxBuffer: 8 * 1024 * 1024, env: gitEnv(extraEnv) },
      (err, stdout, stderr) => {
        resolve({ ok: !err, stdout: stdout?.toString() ?? '', stderr: stderr?.toString() ?? '' });
      }
    );
  });
}

/** 目录是不是 git 工作树（不是「属于某个仓库」——必须是可直接检出的工作树） */
export async function isGitWorkTree(dir: string): Promise<boolean> {
  const r = await git(['rev-parse', '--is-inside-work-tree'], dir);
  return r.ok && r.stdout.trim() === 'true';
}

/** 检出根目录：数据目录下的 worktrees/<群短 id>。残留可发现、可手动管理 */
function worktreeRootOf(sessionId: string): string {
  const shortId = sessionId.replace(/[^a-zA-Z0-9]/g, '').slice(-8) || randomUUID().slice(0, 8);
  return path.join(dataDirPath, 'worktrees', shortId);
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await fsPromises.stat(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * 水合产物（hydrateWorktree 放进检出里的东西）在 git 层面的 pathspec 排除。
 *
 * 为什么不能写 info/exclude：实测（git 2.54）`git rev-parse --git-path
 * info/exclude` 在链接检出里返回的是**主仓库共享**的那份——写它等于改
 * 用户仓库的忽略表，不能碰；检出私有目录下的 info/exclude 则根本不生效。
 * 所以改在 status / add 两处显式排除，与水合白名单一一对应。
 *
 * 附带一个安全属性：Agent 即便故意写 .env，也不会被汇合提交进主仓库
 * （秘密不该走群聊汇合这条机器通道）。
 */
const HYDRATE_EXCLUDES = [
  ':(exclude,top)node_modules',
  ':(exclude,top).env',
  ':(exclude,top).env.*',
];

/**
 * 把主区里「不进 git 的运行材料」带进检出：node_modules（链接），以及
 * 仅在显式授权（copyEnv === true）时才复制的 `.env*`。
 * 失败一律静默——缺了它们 Agent 顶多重装依赖，不该让它阻断隔离创建。
 * 对 git 不可见靠 mergeWorktree 里的 HYDRATE_EXCLUDES（见其注释）。
 */
async function hydrateWorktree(
  baseDir: string,
  dir: string,
  opts: { copyEnv?: boolean } = {}
): Promise<void> {
  // node_modules：构建/测试的依赖。链接而不是复制——几万个小文件复制既慢又占盘。
  // Windows 用 junction（不需要管理员权限）；POSIX 用目录符号链接。
  try {
    const nm = path.join(baseDir, 'node_modules');
    if ((await fsPromises.stat(nm)).isDirectory() && !(await pathExists(path.join(dir, 'node_modules')))) {
      await fsPromises.symlink(nm, path.join(dir, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
    }
  } catch {
    /* 链接失败不致命 */
  }
  // .env*：未跟踪的本地配置，可能含数据库密码 / 云凭据 / 支付密钥。
  // **默认不复制**（R-13）：检出隔离只管源码冲突，不是秘密隔离；只有用户
  // 显式开启授权（copyEnv === true）才复制，并在群聊 note 里如实告知。
  if (opts.copyEnv !== true) return;
  try {
    const entries = await fsPromises.readdir(baseDir, { withFileTypes: true });
    for (const e of entries) {
      if (!e.isFile() || !/^\.env(\..+)?$/.test(e.name)) continue;
      const dst = path.join(dir, e.name);
      if (!(await pathExists(dst))) await fsPromises.copyFile(path.join(baseDir, e.name), dst);
    }
  } catch {
    /* 复制失败不致命 */
  }
}

export interface WorktreeSlot {
  agentId: string;
  /**
   * 槽位键（与 `batch.slots` 的键、`db.groupWorkspaceKey` 同口径）：
   * 编排路径 = `memberId`（uuid），非编排路径退化为 `agentId`。
   *
   * 清理保留（`cleanupWorktrees` 的 keep）必须按这个键查，不能按 `agentId`：
   * 编排路径下两者不同 ⇒ keep 永远查不中 ⇒ conflict / failed 的现场被当
   * 「已合并」删掉；同一 Agent 占两个槽位时按 agentId 查还会误保留/误删。
   */
  slotKey: string;
  /**
   * 二期：槽位 id（`group_orchestration_members.id`）。
   *
   * 同一个 Agent 可以以「主控 / 审查」两个身份进同一个群，两个身份必须各有
   * 一份检出——否则它们在同一个目录里并行写，隔离等于没做。为空 = 非编排
   * 路径，一个 Agent 一份检出，与一期一致。
   */
  memberId?: string;
  /** 检出目录（data/worktrees/<群> 下） */
  dir: string;
  /** 专用分支名，汇合后删除；冲突/失败/中止时保留 */
  branch: string;
}

/**
 * 建检出的输入：Agent id，或（编排路径）带槽位身份的成员。
 *
 * 收 `string` 是为了不让一期所有调用点都被迫改写成对象——那条路径上
 * 「槽位」这个概念根本不存在。
 */
export type WorktreeMember = string | { agentId: string; memberId?: string };

/** 槽位键：有槽位就是槽位，没有退化成 Agent。与 db.groupWorkspaceKey 同口径 */
export function worktreeSlotKey(m: WorktreeMember): string {
  return typeof m === 'string' ? m : m.memberId || m.agentId;
}

function normalizeMember(m: WorktreeMember): { agentId: string; memberId?: string } {
  return typeof m === 'string' ? { agentId: m } : m;
}

export interface WorktreeBatch {
  sessionId: string;
  /** 主工作区（仓库）目录 */
  baseDir: string;
  /** 本批检出的根目录（note 要把保留现场的位置告诉用户） */
  root: string;
  /** 键 = 槽位键（memberId，退化到 agentId）；turn-runner 的 cwdFor 按它取目录 */
  slots: Map<string, WorktreeSlot>;
  /** 创建失败的成员（含原因）——它们退回共享目录跑，note 要如实说明 */
  failures: Array<{ agentId: string; memberId?: string; reason: string }>;
  /** 本次创建前根目录已存在（上次运行保留了现场）——note 提醒用户别忘清理 */
  hadLeftovers: boolean;
  /** C4 期一：命中持久槽位、直接复用的成员（note 要说清「不是新检出」）；存槽位键 */
  reused: string[];
}

/** 建一个成员的检出。createWorktrees 与 createOrReuseWorktrees 共用这段原语 */
async function createOneWorktree(
  baseDir: string,
  root: string,
  agentId: string,
  memberId?: string,
  opts: { copyEnv?: boolean } = {}
): Promise<{ slot?: WorktreeSlot; failure?: { agentId: string; memberId?: string; reason: string } }> {
  // 冲突的分支名是「成员名 + 随机」：同群同名成员重跑也不撞旧分支
  const key = `${agentId}-${randomUUID().slice(0, 6)}`.replace(/[^a-zA-Z0-9-]/g, '');
  const dir = path.join(root, key);
  const branch = `opc/wt/${key}`;
  const r = await git(['worktree', 'add', '-b', branch, dir, 'HEAD'], baseDir);
  if (!r.ok) {
    return {
      failure: {
        agentId,
        ...(memberId ? { memberId } : {}),
        reason: (r.stderr || r.stdout || 'worktree add 失败').trim().split('\n').pop() || '未知原因',
      },
    };
  }
  await hydrateWorktree(baseDir, dir, { copyEnv: opts.copyEnv === true });
  return {
    slot: { slotKey: memberId || agentId, agentId, ...(memberId ? { memberId } : {}), dir, branch },
  };
}

/** DB 里的槽位是否仍然真能用：目录在、分支在、检出的 HEAD 仍指向它 */
async function reusableSlotExists(
  saved: db.DbGroupWorkspace,
  baseDir: string,
  root: string
): Promise<boolean> {
  if (saved.status !== 'active' && saved.status !== 'pending_review') return false;
  const resolved = path.resolve(saved.dir);
  if (!resolved.startsWith(path.resolve(root) + path.sep)) return false;
  if (!(await pathExists(resolved))) return false;
  const branch = await git(['rev-parse', '-q', '--verify', `refs/heads/${saved.branch}`], baseDir);
  if (!branch.ok) return false;
  const head = await git(['rev-parse', '--abbrev-ref', 'HEAD'], resolved);
  return head.ok && head.stdout.trim() === saved.branch;
}

/**
 * 为一批成员各建一个 worktree。部分失败不整体失败：
 * 建不出来的成员退回共享目录（note 说明），别人照常隔离。
 */
export async function createWorktrees(
  baseDir: string,
  agentIds: string[],
  sessionId: string,
  opts: { copyEnv?: boolean } = {}
): Promise<WorktreeBatch> {
  const root = worktreeRootOf(sessionId);
  const hadLeftovers = await pathExists(root);
  await fsPromises.mkdir(root, { recursive: true });

  const batch: WorktreeBatch = {
    sessionId,
    baseDir,
    root,
    slots: new Map(),
    failures: [],
    hadLeftovers,
    reused: [],
  };

  for (const agentId of agentIds) {
    const r = await createOneWorktree(baseDir, root, agentId, undefined, opts);
    if (r.slot) batch.slots.set(agentId, r.slot);
    if (r.failure) batch.failures.push(r.failure);
  }
  return batch;
}

/**
 * C4 期一：按会话持久槽位创建或复用 worktree。
 *
 * 与 createWorktrees 的区别不是「多查一次库」，而是生命周期变了：上一轮的
 * 检出和未提交改动是用户的工作现场，不能因为又发了一条消息就消失。命中
 * active / pending_review 且目录与分支都还在时直接复用；槽位失效（目录被删、
 * 分支被清、HEAD 漂移）则先把旧状态标成 abandoned，再由新槽位覆盖同一行，
 * 避免把 Agent 派进不存在的路径。磁盘上的失效现场一律不删。
 *
 * 二期：键从 Agent 换成**槽位**。同一 Agent 占两个槽位时各拿一份检出，
 * 两行 DB 记录、两个分支；`cwdFor` 也按槽位取目录，不会互相串。
 */
export async function createOrReuseWorktrees(
  sessionId: string,
  members: WorktreeMember[],
  repoDir: string,
  context: { taskId?: string; workspaceId?: string | null; copyEnv?: boolean } = {}
): Promise<WorktreeBatch> {
  const root = worktreeRootOf(sessionId);
  const hadLeftovers = await pathExists(root);
  await fsPromises.mkdir(root, { recursive: true });

  const batch: WorktreeBatch = {
    sessionId,
    baseDir: repoDir,
    root,
    slots: new Map(),
    failures: [],
    hadLeftovers,
    reused: [],
  };

  for (const member of members) {
    const { agentId, memberId } = normalizeMember(member);
    const slotKey = worktreeSlotKey(member);
    const saved = db.getGroupWorkspace(sessionId, slotKey);
    if (saved && (await reusableSlotExists(saved, repoDir, root))) {
      const slot: WorktreeSlot = {
        slotKey,
        agentId,
        ...(memberId ? { memberId } : {}),
        dir: saved.dir,
        branch: saved.branch,
      };
      batch.slots.set(slotKey, slot);
      batch.reused.push(slotKey);
      // 复用的检出不重建：若用户刚把「注入 .env 配置」打开，这里补一次水合
      // （只复制缺失的 .env*；关闭时什么都不做，不会删掉上一轮已注入的文件）。
      if (context.copyEnv === true) await hydrateWorktree(repoDir, slot.dir, { copyEnv: true });
      db.upsertGroupWorkspaceSlot({
        sessionId,
        agentId,
        memberId: memberId ?? null,
        dir: slot.dir,
        branch: slot.branch,
        taskId: context.taskId ?? null,
        workspaceId: context.workspaceId ?? null,
        status: 'active',
      });
      continue;
    }
    if (saved) {
      // 失效现场不删（不碰用户文件），只把 DB 状态标成废弃，等新槽位接管。
      db.updateGroupWorkspaceSlot(sessionId, slotKey, { status: 'abandoned' });
    }
    const r = await createOneWorktree(repoDir, root, agentId, memberId, {
      copyEnv: context.copyEnv === true,
    });
    if (r.slot) {
      batch.slots.set(slotKey, r.slot);
      db.upsertGroupWorkspaceSlot({
        sessionId,
        agentId,
        memberId: memberId ?? null,
        dir: r.slot.dir,
        branch: r.slot.branch,
        taskId: context.taskId ?? null,
        workspaceId: context.workspaceId ?? null,
        status: 'active',
      });
    }
    if (r.failure) batch.failures.push(r.failure);
  }
  return batch;
}

/**
 * 成员的待审查改动清单。只看 git status，不解析 Agent 输出——
 * 「有没有改动」是仓库事实，不是模型自述。
 */
export async function worktreeChangedFiles(slot: WorktreeSlot): Promise<string[]> {
  const st = await git(['status', '--porcelain', '--', ...HYDRATE_EXCLUDES], slot.dir);
  if (!st.ok) return [];
  return st.stdout
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean);
}

/**
 * 同步版改动清单（R-18 启动对账用）。
 *
 * 启动对账在 listen 之前同步跑完，且只在「上次崩溃时仍 active」的槽位上调用，
 * 正常启动一次 git 都不会起。与异步版共用同一份 HYDRATE_EXCLUDES 口径。
 * 读不到（git 失败）返回 null，由调用方决定是否回填——不把「读不到」伪装成「没改动」。
 */
export function worktreeChangedFilesSync(dir: string): string[] | null {
  try {
    const out = execFileSync('git', ['status', '--porcelain', '--', ...HYDRATE_EXCLUDES], {
      cwd: dir,
      timeout: GIT_TIMEOUT_MS,
      windowsHide: true,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      env: gitEnv(),
    });
    return String(out ?? '')
      .split('\n')
      .map(line => line.trim())
      .filter(Boolean);
  } catch {
    return null;
  }
}

export type MergeOutcome =
  | { kind: 'merged'; files: number }
  | { kind: 'clean'; files: 0 }
  | { kind: 'conflict'; files: string[]; branch: string; dir: string }
  | { kind: 'failed'; reason: string };

/**
 * 汇合一个成员的产出。必须**串行**调用（同一主区并发 merge 会互相踩 index）。
 *
 * 步骤：
 *  1. worktree 内 `status --porcelain` 判有无改动；无改动 → clean；
 *  2. 有改动 → add -A + commit（身份缺失注入兜底；--no-verify / 不 gpg 签）；
 *  3. 主区 merge --no-ff --autostash；失败时按 MERGE_HEAD 分流：
 *     存在 = 冲突状态 → 列 unmerged 文件 + merge --abort + 保留现场；
 *     不存在 = 没资格合并（其余 git 报错）→ failed，现场同样保留；
 *  4. 成功 → remove worktree + 删分支。
 */
export async function mergeWorktree(batch: WorktreeBatch, slot: WorktreeSlot, memberName: string): Promise<MergeOutcome> {
  // 1. 有没有改动（水合产物不算——它们是本产品的搬运，不是 Agent 的产出）
  const st = await git(['status', '--porcelain', '--', ...HYDRATE_EXCLUDES], slot.dir);
  if (!st.ok) {
    return { kind: 'failed', reason: (st.stderr || '读取 worktree 状态失败').trim() };
  }
  if (!st.stdout.trim()) {
    await cleanupSlot(batch.baseDir, slot);
    return { kind: 'clean', files: 0 };
  }

  // 2. 提交（改动属于 Agent 的执行过程，不评判内容）。
  //    这是机器代做的汇合提交：身份缺了就注入兜底（不覆盖用户配好的身份），
  //    钩子与 gpg 一律跳过——它们拦的是「人要提交的工作」，不该拦汇合。
  //    身份探一次、commit 与 merge 共用：merge --no-ff 自己也要创建汇合提交，
  //    只给 commit 注入的话，merge 阶段照样会死在「Committer identity unknown」。
  //    暂存失败必须中止：忽略 `git add` 的返回值时，若暂存部分失败（权限/锁/
  //    路径错误）而检出里已有预暂存内容，commit 仍可能成功、merge 成功、随后
  //    cleanupSlot 删掉检出 —— 未暂存的改动就随现场一起丢了。
  //    原则：**merge 成功 ≠ Agent 的全部工作已汇合**。
  const add = await git(['add', '-A', '--', ...HYDRATE_EXCLUDES], slot.dir);
  if (!add.ok) {
    return { kind: 'failed', reason: `暂存改动失败：${(add.stderr || add.stdout || '未知原因').trim()}` };
  }
  const identityArgs: string[] = [];
  const who = await git(['config', 'user.name'], batch.baseDir);
  if (!who.ok || !who.stdout.trim()) identityArgs.push('-c', 'user.name=OPC Agent');
  const mail = await git(['config', 'user.email'], batch.baseDir);
  if (!mail.ok || !mail.stdout.trim()) identityArgs.push('-c', 'user.email=opc@localhost');
  const commit = await git(
    [...identityArgs, '-c', 'commit.gpgsign=false', 'commit', '--no-verify', '-m', `群聊汇合：${memberName}（${slot.branch}）`],
    slot.dir
  );
  if (!commit.ok) {
    return { kind: 'failed', reason: (commit.stderr || '提交改动失败').trim() };
  }
  // 提交后复核：检出里不许再残留未提交改动（含暂存但未提交）。有残留说明
  // 暂存/提交没有完整覆盖 Agent 的改动，继续 merge + 清理就会丢东西。
  const left = await git(['status', '--porcelain', '--', ...HYDRATE_EXCLUDES], slot.dir);
  if (!left.ok) {
    return { kind: 'failed', reason: (left.stderr || '复核检出状态失败').trim() };
  }
  if (left.stdout.trim()) {
    return { kind: 'failed', reason: '提交后检出仍有未提交改动，已中止汇合' };
  }

  // 3. 主区合并。--no-ff：汇合是「一次群聊的产出」这个事实，值得留一个节点。
  //    --autostash：主区有未提交改动时先收起、合并完放回——以前这里直接被
  //    git 拒绝（"local changes would be overwritten"），Agent 的成果被当成失败。
  const merge = await git(
    [...identityArgs, '-c', 'commit.gpgsign=false', 'merge', '--no-ff', '--autostash', slot.branch, '-m', `群聊汇合：${memberName}`],
    batch.baseDir
  );
  if (!merge.ok) {
    // 冲突与否不再解析文案（i18n 会把 "CONFLICT" 翻走）：MERGE_HEAD 存在
    // = 这次 merge 真的落在了冲突状态，这在任何 locale、任何 git 版本下成立。
    const mergeHead = await git(['rev-parse', '-q', '--verify', 'MERGE_HEAD'], batch.baseDir);
    if (mergeHead.ok) {
      const unmerged = await git(['diff', '--name-only', '--diff-filter=U'], batch.baseDir);
      const files = unmerged.ok
        ? unmerged.stdout.split('\n').map(l => l.trim()).filter(Boolean)
        : [];
      // 先让主区恢复原状（MERGE_AUTOSTASH 由 --abort 一并恢复），再保留现场
      await git(['merge', '--abort'], batch.baseDir);
      return { kind: 'conflict', files, branch: slot.branch, dir: slot.dir };
    }
    return { kind: 'failed', reason: (merge.stderr || merge.stdout || '合并失败').trim() };
  }

  const files = await git(['diff', '--name-only', `${slot.branch}^1`, slot.branch], batch.baseDir);
  const count = files.ok ? files.stdout.split('\n').filter(Boolean).length : 0;

  // 4. 成功即清（这一条槽位的分支与检出都不留残骸；failed/conflict 由调用方保留）
  await cleanupSlot(batch.baseDir, slot);
  return { kind: 'merged', files: count };
}

/** 删 worktree（目录一并删除）与分支。幂等：失败静默，检出在数据目录里 */
async function cleanupSlot(baseDir: string, slot: WorktreeSlot): Promise<void> {
  await git(['worktree', 'remove', '--force', slot.dir], baseDir);
  await git(['branch', '-D', slot.branch], baseDir);
}

/**
 * 清理一批里**没被保留**的槽位。
 *
 * A244 语义反转：这个函数现在只应该收到「merged / clean 之外的槽位也要保留」
 * 的 keep 集合（failed / conflict / 中止 / 异常一律保留现场）。它绝不删除
 * keep 里的东西；也只在没有任何保留时才删根目录——否则保留的检出会跟着
 * 根目录一起被埋（A225 的真 bug）。
 *
 * 中止 / 异常路径**不应调用本函数**：一个槽位都别删，让路由层 note 告诉
 * 用户现场在哪。
 */
export async function cleanupWorktrees(batch: WorktreeBatch, keep: Set<string> = new Set()): Promise<void> {
  let retained = 0;
  for (const slot of batch.slots.values()) {
    // keep 与 batch.slots 的键同为「槽位键」：编排路径下是 memberId（uuid），
    // 非编排路径退化为 agentId。按 agentId 查会漏掉编排槽位（现场被误删），
    // 也会在同 Agent 两槽位时把没保留的那个一起留住。
    if (keep.has(slot.slotKey)) {
      retained += 1;
      continue;
    }
    await cleanupSlot(batch.baseDir, slot);
  }
  if (retained === 0) {
    try {
      await fsPromises.rm(batch.root, { recursive: true, force: true });
    } catch {
      /* 非关键路径：留着也只是个空目录 */
    }
  }
}

/* ── 单聊 Worktree 隔离原语（2026-12-30）────────────────────────────────── */

const SESSION_WORKTREE_BRANCH_PREFIX = 'opc/session-';

export interface SessionWorktreeInfo {
  sessionId: string;
  /** git rev-parse --show-toplevel 解析出的主仓根 */
  repoRoot: string;
  /** data/worktrees/sessions/<sessionId> */
  dir: string;
  /** opc/session-<shortId> */
  branch: string;
  /** 创建时的主仓 HEAD commit SHA（用于 diff 基准） */
  baseSha: string;
  status: 'active' | 'merged' | 'conflict' | 'detached';
  changedFiles?: number;
}

export class WorktreeError extends Error {
  constructor(
    public readonly code: 'NOT_GIT_REPO' | 'NO_HEAD' | 'ADD_FAILED' | 'INVALID_BRANCH',
    message: string
  ) {
    super(message);
    this.name = 'WorktreeError';
  }
}

function sessionWorktreeRootOf(sessionId: string): string {
  const safeId = sessionId.replace(/[^a-zA-Z0-9_-]/g, '_');
  return path.join(dataDirPath, 'worktrees', 'sessions', safeId);
}

function sessionBranchOf(sessionId: string): string {
  const short = sessionId.replace(/[^a-zA-Z0-9]/g, '').slice(0, 12) || randomUUID().slice(0, 8);
  return `${SESSION_WORKTREE_BRANCH_PREFIX}${short}`;
}

/**
 * 1. 确保单聊会话拥有独立 worktree（幂等）。
 *    - 若目录已存在且 isGitWorkTree(dir) 为真，直接复用；
 *    - 非 git 仓库直接抛出 WorktreeError('NOT_GIT_REPO')，绝不静默退回主仓；
 *    - 复用 hydrateWorktree（链接 node_modules、写 info/exclude、默认不复制 .env*）。
 */
export async function ensureSessionWorktree(
  sessionId: string,
  repoCwd: string,
  opts: { copyEnv?: boolean } = {}
): Promise<SessionWorktreeInfo> {
  if (!(await isGitWorkTree(repoCwd))) {
    throw new WorktreeError('NOT_GIT_REPO', `当前目录不是 Git 仓库，无法开启隔离工作树：${repoCwd}`);
  }
  const top = await git(['rev-parse', '--show-toplevel'], repoCwd);
  if (!top.ok || !top.stdout.trim()) {
    throw new WorktreeError('NOT_GIT_REPO', `无法解析 Git 仓库根目录：${repoCwd}`);
  }
  const repoRoot = path.resolve(top.stdout.trim());

  const head = await git(['rev-parse', 'HEAD'], repoRoot);
  if (!head.ok || !head.stdout.trim()) {
    throw new WorktreeError('NO_HEAD', 'Git 仓库尚无任何提交，请先执行一次 git commit 后再开启隔离工作树');
  }
  const baseSha = head.stdout.trim();
  const dir = sessionWorktreeRootOf(sessionId);
  const branch = sessionBranchOf(sessionId);

  // 幂等复用：目录已存在且是合法 worktree
  if ((await pathExists(dir)) && (await isGitWorkTree(dir))) {
    const curBranch = await git(['rev-parse', '--abbrev-ref', 'HEAD'], dir);
    const activeBranch = curBranch.ok && curBranch.stdout.trim() && curBranch.stdout.trim() !== 'HEAD'
      ? curBranch.stdout.trim()
      : branch;
    return { sessionId, repoRoot, dir, branch: activeBranch, baseSha, status: 'active' };
  }

  await fsPromises.mkdir(path.dirname(dir), { recursive: true });
  const branchExists = await git(['rev-parse', '-q', '--verify', `refs/heads/${branch}`], repoRoot);
  const addArgs = branchExists.ok
    ? ['worktree', 'add', dir, branch]
    : ['worktree', 'add', '-b', branch, dir, 'HEAD'];
  const r = await git(addArgs, repoRoot);
  if (!r.ok) {
    throw new WorktreeError('ADD_FAILED', (r.stderr || r.stdout || 'worktree add 失败').trim());
  }
  await hydrateWorktree(repoRoot, dir, { copyEnv: opts.copyEnv === true });
  return { sessionId, repoRoot, dir, branch, baseSha, status: 'active' };
}

/**
 * 2. 查询单聊 worktree 实时状态（含未提交与相对 baseSha 的改动文件列表）。
 */
export async function getSessionWorktreeStatus(
  info: Pick<SessionWorktreeInfo, 'repoRoot' | 'dir' | 'branch' | 'baseSha'>
): Promise<{
  exists: boolean;
  changedFiles: string[];
  aheadCommits: number;
  status: 'active' | 'conflict' | 'detached';
}> {
  if (!(await pathExists(info.dir)) || !(await isGitWorkTree(info.dir))) {
    return { exists: false, changedFiles: [], aheadCommits: 0, status: 'detached' };
  }
  const filesSet = new Set<string>();
  const st = await git(['status', '--porcelain', '--', ...HYDRATE_EXCLUDES], info.dir);
  if (st.ok && st.stdout.trim()) {
    for (const line of st.stdout.split('\n')) {
      const trimmed = line.slice(3).trim();
      if (trimmed) filesSet.add(trimmed);
    }
  }
  let aheadCommits = 0;
  if (info.baseSha) {
    const rev = await git(['rev-list', '--count', `${info.baseSha}..HEAD`], info.dir);
    if (rev.ok) aheadCommits = Number(rev.stdout.trim()) || 0;
    if (aheadCommits > 0) {
      const diff = await git(['diff', '--name-only', `${info.baseSha}..HEAD`], info.dir);
      if (diff.ok && diff.stdout.trim()) {
        for (const f of diff.stdout.split('\n')) {
          const trimmed = f.trim();
          if (trimmed) filesSet.add(trimmed);
        }
      }
    }
  }
  const mergeHead = await git(['rev-parse', '-q', '--verify', 'MERGE_HEAD'], info.repoRoot);
  const status: 'active' | 'conflict' | 'detached' = mergeHead.ok ? 'conflict' : 'active';
  return { exists: true, changedFiles: Array.from(filesSet), aheadCommits, status };
}

/**
 * 3. 将单聊 worktree 汇合回主仓。
 *    - 若有未提交改动：先 add -A + commit（兜底身份 + --no-verify + commit.gpgsign=false）；
 *    - 若既无未提交改动也无 ahead 提交：直接清理 worktree + `git branch -d` 删除临时分支，返回 clean；
 *    - 主仓执行 `git merge --no-ff --autostash <branch>`；
 *    - 干净合并成功：自动 `git worktree remove` 并 **`git branch -d`**（小写 -d 二次保证已合并）
 *      删除临时分支 `opc/session-*`；
 *    - 冲突时检查 MERGE_HEAD → `git merge --abort`，**保留** worktree 与分支现场，绝不丢数据；
 *    - 绝不 push，绝不自动 rebase，绝不强删未合并分支。
 */
export async function mergeSessionWorktree(
  info: SessionWorktreeInfo,
  commitMessage?: string
): Promise<MergeOutcome & { cleanedUp?: boolean }> {
  if (!info.branch.startsWith(SESSION_WORKTREE_BRANCH_PREFIX)) {
    return { kind: 'failed', reason: `拒绝操作非会话隔离分支：${info.branch}` };
  }
  const exists = await pathExists(info.dir);
  if (!exists || !(await isGitWorkTree(info.dir))) {
    return { kind: 'failed', reason: `隔离工作树目录不存在或已损坏：${info.dir}` };
  }

  const st = await git(['status', '--porcelain', '--', ...HYDRATE_EXCLUDES], info.dir);
  if (!st.ok) {
    return { kind: 'failed', reason: (st.stderr || '读取 worktree 状态失败').trim() };
  }
  const hasDirty = Boolean(st.stdout.trim());

  const identityArgs: string[] = [];
  const who = await git(['config', 'user.name'], info.repoRoot);
  if (!who.ok || !who.stdout.trim()) identityArgs.push('-c', 'user.name=OPC Agent');
  const mail = await git(['config', 'user.email'], info.repoRoot);
  if (!mail.ok || !mail.stdout.trim()) identityArgs.push('-c', 'user.email=opc@localhost');

  if (hasDirty) {
    const add = await git(['add', '-A', '--', ...HYDRATE_EXCLUDES], info.dir);
    if (!add.ok) {
      return { kind: 'failed', reason: `暂存改动失败：${(add.stderr || add.stdout || '未知原因').trim()}` };
    }
    const msg = commitMessage?.trim() || `会话汇合：${info.branch}`;
    const commit = await git(
      [...identityArgs, '-c', 'commit.gpgsign=false', 'commit', '--no-verify', '-m', msg],
      info.dir
    );
    if (!commit.ok) {
      return { kind: 'failed', reason: (commit.stderr || '提交改动失败').trim() };
    }
    const left = await git(['status', '--porcelain', '--', ...HYDRATE_EXCLUDES], info.dir);
    if (!left.ok || left.stdout.trim()) {
      return { kind: 'failed', reason: '提交后检出仍有未提交改动，已中止汇合' };
    }
  }

  // 检查分支相对于当前主仓 HEAD 是否有新提交
  const ahead = await git(['rev-list', '--count', `HEAD..${info.branch}`], info.repoRoot);
  const aheadCount = ahead.ok ? Number(ahead.stdout.trim()) || 0 : 0;
  if (aheadCount === 0) {
    const rmWt = await git(['worktree', 'remove', '--force', info.dir], info.repoRoot);
    const rmBr = await git(['branch', '-d', info.branch], info.repoRoot);
    return { kind: 'clean', files: 0, cleanedUp: rmWt.ok && rmBr.ok };
  }

  const mergeMsg = commitMessage?.trim() || `会话汇合：${info.branch}`;
  const merge = await git(
    [...identityArgs, '-c', 'commit.gpgsign=false', 'merge', '--no-ff', '--autostash', info.branch, '-m', mergeMsg],
    info.repoRoot
  );
  if (!merge.ok) {
    const mergeHead = await git(['rev-parse', '-q', '--verify', 'MERGE_HEAD'], info.repoRoot);
    if (mergeHead.ok) {
      const unmerged = await git(['diff', '--name-only', '--diff-filter=U'], info.repoRoot);
      const files = unmerged.ok
        ? unmerged.stdout.split('\n').map(l => l.trim()).filter(Boolean)
        : [];
      await git(['merge', '--abort'], info.repoRoot);
      return { kind: 'conflict', files, branch: info.branch, dir: info.dir };
    }
    return { kind: 'failed', reason: (merge.stderr || merge.stdout || '合并失败').trim() };
  }

  const diffFiles = await git(['diff', '--name-only', 'HEAD^1', 'HEAD'], info.repoRoot);
  const count = diffFiles.ok ? diffFiles.stdout.split('\n').filter(Boolean).length : 0;

  // 主流做法：干净合并后自动移除 worktree 并用小写 -d 删除已合并的临时分支
  const rmWt = await git(['worktree', 'remove', '--force', info.dir], info.repoRoot);
  const rmBr = await git(['branch', '-d', info.branch], info.repoRoot);
  return { kind: 'merged', files: count, cleanedUp: rmWt.ok && rmBr.ok };
}

/**
 * 4. 丢弃/移除单聊 worktree。
 *    - force=false 时若存在未提交或相对 baseSha 的未汇合改动则拒绝；
 *    - force=true 时移除目录并执行 git branch -D（仅限 opc/session-* 前缀分支）。
 */
export async function discardSessionWorktree(
  info: Pick<SessionWorktreeInfo, 'repoRoot' | 'dir' | 'branch' | 'baseSha'>,
  opts: { force?: boolean } = {}
): Promise<
  | { ok: true }
  | { ok: false; reason: 'DIRTY' | 'NOT_FOUND' | 'INVALID_BRANCH'; changedFiles?: string[] }
> {
  if (!info.branch.startsWith(SESSION_WORKTREE_BRANCH_PREFIX)) {
    return { ok: false, reason: 'INVALID_BRANCH' };
  }
  const st = await getSessionWorktreeStatus(info);
  if (!st.exists && !(await git(['rev-parse', '-q', '--verify', `refs/heads/${info.branch}`], info.repoRoot)).ok) {
    return { ok: false, reason: 'NOT_FOUND' };
  }
  if (!opts.force && (st.changedFiles.length > 0 || st.aheadCommits > 0)) {
    return { ok: false, reason: 'DIRTY', changedFiles: st.changedFiles };
  }
  if (await pathExists(info.dir)) {
    await git(['worktree', 'remove', '--force', info.dir], info.repoRoot);
  }
  await git(['branch', '-D', info.branch], info.repoRoot);
  return { ok: true };
}

/**
 * 5. 解析会话的有效工作目录（给 direct.ts / git-diff.ts / terminal-launch.ts 共用）。
 */
export function resolveSessionEffectiveCwd(session: {
  cwd: string | null;
  worktree_enabled?: number | boolean | null;
  worktree_dir?: string | null;
}): { cwd: string | null; isWorktree: boolean } {
  const enabled = Boolean(session.worktree_enabled);
  if (enabled && session.worktree_dir) {
    return { cwd: session.worktree_dir, isWorktree: true };
  }
  return { cwd: session.cwd || null, isWorktree: false };
}
