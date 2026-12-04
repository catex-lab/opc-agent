/**
 * 群聊待审查变更（C4 期四）——「汇合 UI」的服务端。
 *
 * ## 这一层解决什么
 * 期一让编排收尾停在 pending_review：改动在各自的 worktree 里、主区干净。
 * 但用户没有出口去「采纳 / 保留 / 丢弃」——现场只能靠命令行收拾。这里补上
 * 那条出口，且把三条铁律钉死：
 *
 * 1. **adopt 才动主区**：keep 只保留现场并告诉用户分支/路径；discard 才删槽位，
 *    且必须由调用方二次确认（本模块不替用户做确认）。
 * 2. **冲突不假装安全**：多成员改同一文件时，快照里标 conflictFiles，
 *    UI 不许对冲突成员单独给「采纳」按钮（判定在 buildReviewSnapshot）。
 * 3. **绝不 rebase / 绝不 push**：采纳走 mergeWorktree（内部就是 merge --no-ff）。
 *
 * ## 为什么从 DB 槽位重建 WorktreeBatch
 * mergeWorktree 需要 batch（baseDir + root）。期一的 batch 是内存对象，进程
 * 重启就没了；而待审查可能跨重启。所以这里按 sessionId 重新算 root、从会话
 * 记录取 baseDir，把 DB 里的槽位还原成 batch —— 与期一同一个 root 算法。
 */
import path from 'node:path';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import * as db from './db.js';
import { dataDirPath } from './paths.js';
import { mergeWorktree, worktreeChangedFiles, type WorktreeBatch, type WorktreeSlot } from './worktree.js';

export type ReviewAction = 'adopt' | 'keep' | 'discard';

export interface ReviewSlot {
  agentId: string;
  status: db.GroupWorkspaceStatus;
  branch: string;
  dir: string;
  /** 相对主区的改动文件（git status --porcelain 的路径部分） */
  files: string[];
  /** 改动文件数 */
  changeCount: number;
  /** 该槽位是否可采纳：只有 pending_review / active 且无冲突才允许 */
  adoptable: boolean;
  /** 不能采纳的原因（冲突/已合并/失败），给 UI 直接显示 */
  blockedReason?: string;
}

export interface ReviewSnapshot {
  sessionId: string;
  /** 主区目录（采纳的合并目标） */
  baseDir: string | null;
  slots: ReviewSlot[];
  /** 多成员共同改到的文件（整体审查问题） */
  conflictFiles: string[];
  /** 是否至少有一个可采纳槽位 */
  hasAdoptable: boolean;
}

/** 从 porcelain 行里取路径（` M src/a.ts` → `src/a.ts`；重命名取后半段） */
export function porcelainPath(line: string): string {
  const body = line.slice(3).trim();
  const arrow = body.indexOf(' -> ');
  return arrow >= 0 ? body.slice(arrow + 4).trim() : body;
}

/**
 * 找出被两个以上成员同时改到的文件。
 *
 * 这是「整体审查问题」的判据：这些文件无论采纳谁都会影响别人，
 * UI 必须提示，不能把「采纳某个」渲染成必然安全。
 */
export function findConflictFiles(slots: ReadonlyArray<{ agentId: string; files: string[] }>): string[] {
  const owners = new Map<string, Set<string>>();
  for (const slot of slots) {
    for (const file of slot.files) {
      const set = owners.get(file) ?? new Set<string>();
      set.add(slot.agentId);
      owners.set(file, set);
    }
  }
  return [...owners.entries()]
    .filter(([, agents]) => agents.size > 1)
    .map(([file]) => file)
    .sort();
}

/** 槽位是否可被采纳：已合并/冲突/失败/废弃都不行 */
export function adoptBlockReason(
  status: db.GroupWorkspaceStatus,
  conflictFiles: readonly string[],
  files: readonly string[]
): string | undefined {
  if (status === 'merged') return '已合并';
  if (status === 'conflict') return '与其他成员冲突，需要先解决冲突';
  if (status === 'failed') return '该成员执行失败，没有可采纳的产出';
  if (status === 'abandoned') return '槽位已废弃';
  if (files.some(f => conflictFiles.includes(f))) return '与其他成员改了同一文件，不能单独采纳';
  return undefined;
}

/** 校验决策动作（路由层用，非法值 400 而不是静默纠正） */
export function isReviewAction(value: unknown): value is ReviewAction {
  return value === 'adopt' || value === 'keep' || value === 'discard';
}

/**
 * 重建 batch：期一的 batch 是内存对象，待审查可能跨重启，所以按会话重算。
 * baseDir 取会话的 cwd；拿不到就返回 null（调用方据此拒绝采纳）。
 */
export function rebuildBatch(sessionId: string): WorktreeBatch | null {
  const session = db.getSession(sessionId);
  if (!session?.cwd) return null;
  const root = worktreeRootOf(sessionId);
  const slots = new Map<string, WorktreeSlot>();
  for (const saved of db.listGroupWorkspaces(sessionId)) {
    slots.set(saved.agent_id, { agentId: saved.agent_id, dir: saved.dir, branch: saved.branch });
  }
  return {
    sessionId,
    baseDir: session.cwd,
    root,
    slots,
    failures: [],
    hadLeftovers: fs.existsSync(root),
    reused: [],
  };
}

/**
 * 与期一 worktreeRootOf **逐字符一致**：sessionId 去非字母数字后取**后 8 位**。
 * 这里一旦漂移，重建出的 root 就指向别的目录，mergeWorktree 会找不到检出。
 */
function worktreeRootOf(sessionId: string): string {
  const shortId = sessionId.replace(/[^a-zA-Z0-9]/g, '').slice(-8) || randomUUID().slice(0, 8);
  return path.join(dataDirPath, 'worktrees', shortId);
}

/** 组装待审查快照：读每个槽位的真实改动文件 */
export async function buildReviewSnapshot(sessionId: string): Promise<ReviewSnapshot> {
  const saved = db.listGroupWorkspaces(sessionId);
  const session = db.getSession(sessionId);

  const withFiles = await Promise.all(
    saved.map(async slot => {
      // 只对还能读的槽位跑 git；已合并/废弃的目录多半没了
      //
      // worktreeChangedFiles 返回的是 **porcelain 原始行**（`?? a.txt`），
      // 这里必须过 porcelainPath 剥成路径：审查面板要把它显示给用户，
      // 冲突判定也要按路径比 —— 直接把原始行透出去，界面上就会出现
      // 「?? src/a.ts」，而两个成员一个 ` M` 一个 `??` 改同一文件时
      // 还会因为状态码不同被判成「不冲突」。期一的 changes 列保留原始行
      // （那边只数条数），两处口径不同是有意的。
      const files =
        slot.status === 'merged' || slot.status === 'abandoned'
          ? []
          : (await worktreeChangedFiles({ agentId: slot.agent_id, dir: slot.dir, branch: slot.branch }))
              .map(porcelainPath)
              .filter(Boolean);
      return {
        agentId: slot.agent_id,
        status: slot.status,
        branch: slot.branch,
        dir: slot.dir,
        files,
      };
    })
  );

  const conflictFiles = findConflictFiles(withFiles);
  const slots: ReviewSlot[] = withFiles.map(s => {
    const blockedReason = adoptBlockReason(s.status, conflictFiles, s.files);
    return {
      ...s,
      changeCount: s.files.length,
      adoptable: blockedReason === undefined && s.files.length > 0,
      blockedReason: s.files.length === 0 && blockedReason === undefined ? '没有改动' : blockedReason,
    };
  });

  return {
    sessionId,
    baseDir: session?.cwd ?? null,
    slots,
    conflictFiles,
    hasAdoptable: slots.some(s => s.adoptable),
  };
}

export interface DecisionResult {
  ok: boolean;
  action: ReviewAction;
  agentId: string;
  /** 给群聊 note 的一句话（可追溯） */
  note: string;
  /** adopt 的结果细节 */
  merged?: { files: number };
  /** 冲突时保留的分支/目录 */
  kept?: { branch: string; dir: string };
  error?: string;
}

/**
 * 执行一个成员的决策。
 *
 * adopt：走 mergeWorktree（内部 merge --no-ff，绝不 rebase）；成功后槽位转
 *        merged 并清掉检出/分支。
 * keep：什么都不删，只把状态停在 pending_review，note 告诉用户分支与路径。
 * discard：清槽位记录并把状态标 abandoned；**磁盘目录不在这里删**
 *        （E: 盘删除进回收站不释放空间，且现场可能是用户还想找回的东西）。
 */
export async function applyDecision(
  sessionId: string,
  agentId: string,
  action: ReviewAction
): Promise<DecisionResult> {
  const slot = db.getGroupWorkspace(sessionId, agentId);
  if (!slot) {
    return { ok: false, action, agentId, note: '', error: '该成员没有可审查的隔离槽位' };
  }

  if (action === 'keep') {
    db.updateGroupWorkspaceSlot(sessionId, agentId, { status: 'pending_review' });
    return {
      ok: true,
      action,
      agentId,
      kept: { branch: slot.branch, dir: slot.dir },
      note: `保留 ${agentId} 的改动：分支 ${slot.branch}，检出在 ${slot.dir}`,
    };
  }

  if (action === 'discard') {
    db.updateGroupWorkspaceSlot(sessionId, agentId, { status: 'abandoned', changes: [] });
    return {
      ok: true,
      action,
      agentId,
      note: `已丢弃 ${agentId} 的待审查改动（检出保留在 ${slot.dir}，未删除磁盘文件）`,
    };
  }

  // adopt：先确认还能采纳（冲突/失败一律拒绝，不允许假装安全）
  const snapshot = await buildReviewSnapshot(sessionId);
  const target = snapshot.slots.find(s => s.agentId === agentId);
  if (!target) {
    return { ok: false, action, agentId, note: '', error: '槽位在快照里不存在' };
  }
  if (!target.adoptable) {
    return {
      ok: false,
      action,
      agentId,
      note: '',
      error: target.blockedReason ?? '该槽位当前不可采纳',
    };
  }

  const batch = rebuildBatch(sessionId);
  if (!batch) {
    return { ok: false, action, agentId, note: '', error: '会话没有绑定工作目录，无法合并' };
  }

  const outcome = await mergeWorktree(batch, { agentId, dir: slot.dir, branch: slot.branch }, agentId);
  if (outcome.kind === 'merged') {
    db.updateGroupWorkspaceSlot(sessionId, agentId, { status: 'merged', changes: [] });
    return {
      ok: true,
      action,
      agentId,
      merged: { files: outcome.files },
      note: `已采纳 ${agentId} 的改动：${outcome.files} 个文件进入主区`,
    };
  }
  if (outcome.kind === 'clean') {
    db.updateGroupWorkspaceSlot(sessionId, agentId, { status: 'merged', changes: [] });
    return { ok: true, action, agentId, merged: { files: 0 }, note: `${agentId} 没有实际改动，已清空槽位` };
  }
  if (outcome.kind === 'conflict') {
    // 冲突：主区已 abort 恢复原状，现场保留
    db.updateGroupWorkspaceSlot(sessionId, agentId, { status: 'conflict', changes: outcome.files });
    return {
      ok: false,
      action,
      agentId,
      kept: { branch: outcome.branch, dir: outcome.dir },
      error: `合并 ${agentId} 时与主区冲突（${outcome.files.length} 个文件），已保留现场`,
      note: `${agentId} 的改动与主区冲突：${outcome.files.join(', ')}（分支 ${outcome.branch} 已保留）`,
    };
  }
  db.updateGroupWorkspaceSlot(sessionId, agentId, { status: 'failed' });
  return { ok: false, action, agentId, note: '', error: `合并失败：${outcome.reason}` };
}
