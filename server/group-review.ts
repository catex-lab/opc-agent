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

/**
 * M2 review：一个评审员的评分。
 *
 * 语义是「多评审员取最高」：同一份产物可以有多个评审员各打一分，
 * 面板上的徽标取最高分，明细全部保留 —— 只留最高分会让用户看不到
 * 「谁给了低分、为什么」，而那往往才是要看的。
 */
export interface ReviewScore {
  /** 评审员标识（Agent id / 用户 id）。同一评审员再次打分是**覆盖**，不是追加 */
  reviewerId: string;
  /** 展示名（可缺省，UI 退回 reviewerId） */
  reviewerName?: string;
  /** 0–100 的整数 */
  score: number;
  /** 一句话理由（可缺省） */
  note?: string;
  /** ISO 时间 */
  at: string;
}

/** 解析库里存的明细；任何脏数据都当「没有」，不让一条坏记录打挂面板 */
export function parseReviewScores(raw: string | null | undefined): ReviewScore[] {
  if (!raw) return [];
  try {
    const list = JSON.parse(raw);
    if (!Array.isArray(list)) return [];
    return list.filter((x): x is ReviewScore => {
      if (!x || typeof x !== 'object') return false;
      const r = x as Record<string, unknown>;
      return (
        typeof r.reviewerId === 'string' &&
        r.reviewerId.length > 0 &&
        typeof r.score === 'number' &&
        Number.isFinite(r.score) &&
        typeof r.at === 'string'
      );
    });
  } catch {
    return [];
  }
}

/** 最高分；没人打分返回 null（不返回 0 —— 0 分和没打分是两件事） */
export function bestScoreOf(scores: readonly ReviewScore[]): number | null {
  if (scores.length === 0) return null;
  return Math.max(...scores.map(s => s.score));
}

export interface SubmitScoreInput {
  reviewerId: string;
  reviewerName?: string;
  score: number;
  note?: string;
}

export interface SubmitScoreResult {
  ok: boolean;
  error?: string;
  scores?: ReviewScore[];
  best?: number | null;
}

/**
 * 记录一次评审打分。
 *
 * 同一 `reviewerId` 再次打分**覆盖**旧值：评审员改主意时追加会让面板上
 * 同时出现「80 和 60」，而最高分取 80 —— 用户看到的是自己已经撤回的判断。
 */
export function submitReviewScore(
  sessionId: string,
  slotKey: string,
  input: SubmitScoreInput
): SubmitScoreResult {
  const reviewerId = String(input.reviewerId ?? '').trim();
  if (!reviewerId) return { ok: false, error: '缺少评审员标识' };
  if (reviewerId.length > 120) return { ok: false, error: '评审员标识过长' };
  const score = Number(input.score);
  if (!Number.isInteger(score) || score < 0 || score > 100) {
    return { ok: false, error: '分数必须是 0～100 的整数' };
  }
  const note = typeof input.note === 'string' ? input.note.trim().slice(0, 500) : '';
  const reviewerName =
    typeof input.reviewerName === 'string' ? input.reviewerName.trim().slice(0, 80) : '';

  const row = db.getGroupWorkspace(sessionId, slotKey);
  if (!row) return { ok: false, error: '槽位不存在' };

  const prev = parseReviewScores(row.review_scores);
  const next: ReviewScore[] = [
    ...prev.filter(s => s.reviewerId !== reviewerId),
    {
      reviewerId,
      ...(reviewerName ? { reviewerName } : {}),
      score,
      ...(note ? { note } : {}),
      at: new Date().toISOString(),
    },
  ];
  // 按分数降序落库，读出来就是「从高到低」，UI 不必再排
  next.sort((a, b) => b.score - a.score);
  db.updateGroupWorkspaceSlot(sessionId, slotKey, { reviewScores: next });
  return { ok: true, scores: next, best: bestScoreOf(next) };
}

export interface ReviewSlot {
  /**
   * 槽位键（`member_id`，非编排路径退化成 `agent_id`）。
   *
   * 决策接口按它定位槽位。二期之前这里只有 agentId，于是「同一 Agent 两个
   * 身份」在面板上是一行、点采纳只合并其中一个检出。
   */
  slotKey: string;
  /** 槽位 id；NULL = 非编排路径（一个 Agent 一份检出） */
  memberId: string | null;
  /** 真正干活的 Agent —— 显示名、合并提交的署名都用它 */
  agentId: string;
  /**
   * 槽位在编排图里的角色（主控 / 审查 …）。非编排路径为 null。
   *
   * 同一个 Agent 两个槽位时，面板上两行只有 agentId 是**一模一样**的，
   * 用户无从分辨哪一行是哪个身份 —— 角色是唯一能区分它们的字段。
   */
  role: string | null;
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
  /** M2 review：各评审员评分（按分数降序） */
  scores: ReviewScore[];
  /** 最高分；没人打分 = null（0 分是有效分数，不能和「没打分」混） */
  bestScore: number | null;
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
 *
 * 归属按**槽位**算，不按 Agent：同一个 Agent 的主控槽位与审查槽位改了同一
 * 个文件，照样是两处独立改动，采纳一边就覆盖另一边。
 */
export function findConflictFiles(slots: ReadonlyArray<{ slotKey: string; files: string[] }>): string[] {
  const owners = new Map<string, Set<string>>();
  for (const slot of slots) {
    for (const file of slot.files) {
      const set = owners.get(file) ?? new Set<string>();
      set.add(slot.slotKey);
      owners.set(file, set);
    }
  }
  return [...owners.entries()]
    .filter(([, owners]) => owners.size > 1)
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
    // 键与 DB 唯一索引同口径：槽位优先，退化到 Agent
    const slotKey = db.groupWorkspaceKey(saved);
    slots.set(slotKey, {
      slotKey,
      agentId: saved.agent_id,
      ...(saved.member_id ? { memberId: saved.member_id } : {}),
      dir: saved.dir,
      branch: saved.branch,
    });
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
  /**
   * 槽位 id → 角色。只在编排路径上读得到；读库失败不该让整个面板打不开，
   * 所以整段吞掉异常、退化成「没有角色」。
   */
  const roles = new Map<string, string>();
  try {
    for (const m of db.getGroupOrchestration(sessionId).members) roles.set(m.id, m.role);
  } catch {
    /* 没有编排配置（或表读不出来）：面板照常显示，只是不带角色 */
  }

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
          : (await worktreeChangedFiles({
              slotKey: db.groupWorkspaceKey(slot),
              agentId: slot.agent_id,
              dir: slot.dir,
              branch: slot.branch,
            }))
              .map(porcelainPath)
              .filter(Boolean);
      const scores = parseReviewScores(slot.review_scores);
      return {
        slotKey: db.groupWorkspaceKey(slot),
        memberId: slot.member_id,
        agentId: slot.agent_id,
        role: slot.member_id ? (roles.get(slot.member_id) ?? null) : null,
        status: slot.status,
        branch: slot.branch,
        dir: slot.dir,
        files,
        // M2 review：明细从库里解析，最高分在这里派生（不另存列）
        scores,
        bestScore: bestScoreOf(scores),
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
  /** 槽位键（决策的定位依据） */
  slotKey: string;
  /** 干活的 Agent（note 与合并署名用） */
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
 * 执行一个槽位的决策。
 *
 * `slotKey` 是槽位键（memberId，非编排路径退化成 agentId）——二期之前这里
 * 收的是 agentId，同一 Agent 两个槽位时只能命中其中一行。
 *
 * adopt：走 mergeWorktree（内部 merge --no-ff，绝不 rebase）；成功后槽位转
 *        merged 并清掉检出/分支。
 * keep：什么都不删，只把状态停在 pending_review，note 告诉用户分支与路径。
 * discard：清槽位记录并把状态标 abandoned；**磁盘目录不在这里删**
 *        （E: 盘删除进回收站不释放空间，且现场可能是用户还想找回的东西）。
 */
export async function applyDecision(
  sessionId: string,
  slotKey: string,
  action: ReviewAction
): Promise<DecisionResult> {
  const slot = db.getGroupWorkspace(sessionId, slotKey);
  if (!slot) {
    return { ok: false, action, slotKey, agentId: slotKey, note: '', error: '该成员没有可审查的隔离槽位' };
  }
  const agentId = slot.agent_id;
  const who = slot.member_id && slot.member_id !== agentId ? `${agentId}（槽位 ${slot.member_id}）` : agentId;

  if (action === 'keep') {
    db.updateGroupWorkspaceSlot(sessionId, slotKey, { status: 'pending_review' });
    return {
      ok: true,
      action,
      slotKey,
      agentId,
      kept: { branch: slot.branch, dir: slot.dir },
      note: `保留 ${who} 的改动：分支 ${slot.branch}，检出在 ${slot.dir}`,
    };
  }

  if (action === 'discard') {
    db.updateGroupWorkspaceSlot(sessionId, slotKey, { status: 'abandoned', changes: [] });
    return {
      ok: true,
      action,
      slotKey,
      agentId,
      note: `已丢弃 ${who} 的待审查改动（检出保留在 ${slot.dir}，未删除磁盘文件）`,
    };
  }

  // adopt：先确认还能采纳（冲突/失败一律拒绝，不允许假装安全）
  const snapshot = await buildReviewSnapshot(sessionId);
  const target = snapshot.slots.find(s => s.slotKey === slotKey);
  if (!target) {
    return { ok: false, action, slotKey, agentId, note: '', error: '槽位在快照里不存在' };
  }
  if (!target.adoptable) {
    return {
      ok: false,
      action,
      slotKey,
      agentId,
      note: '',
      error: target.blockedReason ?? '该槽位当前不可采纳',
    };
  }

  const batch = rebuildBatch(sessionId);
  if (!batch) {
    return { ok: false, action, slotKey, agentId, note: '', error: '会话没有绑定工作目录，无法合并' };
  }

  const outcome = await mergeWorktree(
    batch,
    {
      slotKey,
      agentId,
      ...(slot.member_id ? { memberId: slot.member_id } : {}),
      dir: slot.dir,
      branch: slot.branch,
    },
    who
  );
  if (outcome.kind === 'merged') {
    db.updateGroupWorkspaceSlot(sessionId, slotKey, { status: 'merged', changes: [] });
    return {
      ok: true,
      action,
      slotKey,
      agentId,
      merged: { files: outcome.files },
      note: `已采纳 ${who} 的改动：${outcome.files} 个文件进入主区`,
    };
  }
  if (outcome.kind === 'clean') {
    db.updateGroupWorkspaceSlot(sessionId, slotKey, { status: 'merged', changes: [] });
    return { ok: true, action, slotKey, agentId, merged: { files: 0 }, note: `${who} 没有实际改动，已清空槽位` };
  }
  if (outcome.kind === 'conflict') {
    // 冲突：主区已 abort 恢复原状，现场保留
    db.updateGroupWorkspaceSlot(sessionId, slotKey, { status: 'conflict', changes: outcome.files });
    return {
      ok: false,
      action,
      slotKey,
      agentId,
      kept: { branch: outcome.branch, dir: outcome.dir },
      error: `合并 ${who} 时与主区冲突（${outcome.files.length} 个文件），已保留现场`,
      note: `${who} 的改动与主区冲突：${outcome.files.join(', ')}（分支 ${outcome.branch} 已保留）`,
    };
  }
  db.updateGroupWorkspaceSlot(sessionId, slotKey, { status: 'failed' });
  return { ok: false, action, slotKey, agentId, note: '', error: `合并失败：${outcome.reason}` };
}
