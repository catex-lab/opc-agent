/**
 * 待审查变更（C4 期四）的前端数据与决策。
 *
 * 只做三件事：拉快照、执行决策、把决策结果交回调用方（由它落一条 group_note）。
 * 「采纳/保留/丢弃」的语义全在服务端 group-review.ts，这里不复制判定逻辑——
 * 否则 UI 的「能不能点」会和服务端的「允不允许」漂移成两套真相。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../api';

export type ReviewAction = 'adopt' | 'keep' | 'discard';

export interface ReviewSlot {
  /**
   * 槽位键：编排路径是槽位 id，非编排路径退化成 agentId。
   *
   * 面板的行 key、按钮锚点、决策请求都按它走 —— 同一个 Agent 两个槽位时
   * 两行 agentId 完全相同，拿 agentId 当 key 会让 React 只渲染出一行。
   */
  slotKey: string;
  /** 槽位 id；null = 非编排路径 */
  memberId: string | null;
  /** 干活的 Agent（显示名 / 二次确认文案用） */
  agentId: string;
  /** 槽位角色（主控 / 审查 …）；null = 没有编排配置 */
  role: string | null;
  status: string;
  branch: string;
  dir: string;
  files: string[];
  changeCount: number;
  adoptable: boolean;
  blockedReason?: string;
  /** M2 review：各评审员评分（按分数降序）；没人打分 = 空数组 */
  scores: ReviewScore[];
  /** 最高分；没人打分 = null（0 分是有效分数） */
  bestScore: number | null;
}

/** 一个评审员的一次打分。与 server/group-review.ts 的 ReviewScore 同构 */
export interface ReviewScore {
  reviewerId: string;
  reviewerName?: string;
  score: number;
  note?: string;
  at: string;
}

export interface ReviewSnapshot {
  sessionId: string;
  baseDir: string | null;
  slots: ReviewSlot[];
  conflictFiles: string[];
  hasAdoptable: boolean;
}

export interface DecisionResult {
  ok: boolean;
  action: ReviewAction;
  /** 槽位键 */
  slotKey: string;
  /** 干活的 Agent（服务端回的，可能与 slotKey 不同） */
  agentId: string;
  note: string;
  error?: string;
  needConfirm?: boolean;
}

/** 一次打分的入参。`reviewerId` 必填 —— 没有它就无法「覆盖同一评审员的旧分」 */
export interface ScoreInput {
  reviewerId: string;
  reviewerName?: string;
  score: number;
  note?: string;
}

export interface ScoreResult {
  ok: boolean;
  error?: string;
  /** 合并后的完整明细（服务端按分数降序返回）；失败时是空数组 */
  scores: ReviewScore[];
  /** 最高分；没人打分 = null */
  best: number | null;
}

/**
 * 把服务端响应归一成合法快照。
 *
 * 为什么不能直接 `setSnapshot(payload)`：`slots` 是渲染的入口，面板里
 * `snapshot.slots.length` 是第一句。只要响应形状不对（旧服务端、代理返回
 * `{}`、500 的错误体被当成 200 解析），`undefined.length` 会抛在渲染期，
 * 被 ErrorBoundary 接住 —— 用户看到的是**整个会话页白掉**，而不是
 * 「审查列表加载失败」。一个可选面板不该有这种杀伤力。
 */
function normalizeScores(raw: unknown): ReviewScore[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((x): x is ReviewScore => {
    if (!x || typeof x !== 'object') return false;
    const r = x as Record<string, unknown>;
    return (
      typeof r.reviewerId === 'string' &&
      r.reviewerId.length > 0 &&
      typeof r.score === 'number' &&
      Number.isFinite(r.score)
    );
  }).map(r => ({
    reviewerId: r.reviewerId,
    ...(typeof r.reviewerName === 'string' && r.reviewerName ? { reviewerName: r.reviewerName } : {}),
    score: r.score,
    ...(typeof r.note === 'string' && r.note ? { note: r.note } : {}),
    at: typeof r.at === 'string' ? r.at : '',
  }));
}

function normalizeSnapshot(raw: unknown, sessionId: string): ReviewSnapshot {
  const obj = (raw && typeof raw === 'object' ? raw : {}) as Partial<ReviewSnapshot>;
  const slots: ReviewSlot[] = Array.isArray(obj.slots)
    ? obj.slots
        .filter((s): s is ReviewSlot => !!s && typeof s === 'object' && typeof s.agentId === 'string')
        .map(s => ({
          // slotKey 缺失（旧服务端）时退化成 agentId —— 与老行为等价，不是猜测
          slotKey: typeof s.slotKey === 'string' && s.slotKey ? s.slotKey : s.agentId,
          memberId: typeof s.memberId === 'string' && s.memberId ? s.memberId : null,
          agentId: s.agentId,
          role: typeof s.role === 'string' && s.role ? s.role : null,
          status: typeof s.status === 'string' ? s.status : 'pending_review',
          branch: typeof s.branch === 'string' ? s.branch : '',
          dir: typeof s.dir === 'string' ? s.dir : '',
          files: Array.isArray(s.files) ? s.files.filter((f): f is string => typeof f === 'string') : [],
          changeCount: typeof s.changeCount === 'number' ? s.changeCount : 0,
          adoptable: s.adoptable === true,
          blockedReason: typeof s.blockedReason === 'string' ? s.blockedReason : undefined,
          scores: normalizeScores(s.scores),
          // 最高分以**明细**为准：服务端算的那份只当兜底（旧服务端可能没给）
          bestScore: (() => {
            const list = normalizeScores(s.scores);
            if (list.length > 0) return Math.max(...list.map(x => x.score));
            return typeof s.bestScore === 'number' ? s.bestScore : null;
          })(),
        }))
    : [];
  return {
    sessionId: typeof obj.sessionId === 'string' ? obj.sessionId : sessionId,
    baseDir: typeof obj.baseDir === 'string' ? obj.baseDir : null,
    slots,
    conflictFiles: Array.isArray(obj.conflictFiles)
      ? obj.conflictFiles.filter((f): f is string => typeof f === 'string')
      : [],
    hasAdoptable: obj.hasAdoptable === true || slots.some(s => s.adoptable),
  };
}

export function useGroupReview(sessionId: string | null | undefined, isStreaming = false): {
  snapshot: ReviewSnapshot | null;
  loading: boolean;
  refresh: () => void;
  decide: (slotKey: string, action: ReviewAction, confirm?: boolean) => Promise<DecisionResult>;
  submitScore: (slotKey: string, input: ScoreInput) => Promise<ScoreResult>;
} {
  const [snapshot, setSnapshot] = useState<ReviewSnapshot | null>(null);
  const [loading, setLoading] = useState(false);
  const aliveRef = useRef(true);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  const load = useCallback(async () => {
    if (!sessionId) {
      setSnapshot(null);
      return;
    }
    setLoading(true);
    try {
      const res = await api.get(`/api/group-workspaces/${sessionId}/review`);
      const payload = (await res.json()) as unknown;
      if (!aliveRef.current) return;
      setSnapshot(normalizeSnapshot(payload, sessionId));
    } catch {
      /* 保留上一次快照，不把面板抹空 */
    } finally {
      if (aliveRef.current) setLoading(false);
    }
  }, [sessionId]);

  useEffect(() => {
    void load();
  }, [load]);

  // 2026-12-05：一轮群聊结束时必须重拉。此前只有「切会话」触发 load，
  // 任务列表却在 isStreaming true→false 时刷新 —— 用户看到「待审查 2」，
  // 下面审查区还停在开会话时的空快照，像点了没反应。两条链同一拍子。
  const wasStreaming = useRef(isStreaming);
  useEffect(() => {
    if (wasStreaming.current && !isStreaming) void load();
    wasStreaming.current = isStreaming;
  }, [isStreaming, load]);

  const decide = useCallback(
    async (slotKey: string, action: ReviewAction, confirm?: boolean): Promise<DecisionResult> => {
      if (!sessionId) {
        return { ok: false, action, slotKey, agentId: slotKey, note: '', error: '没有会话' };
      }
      try {
        /**
         * 传 `slotKey` 而不是 `agentId`：服务端按
         * `COALESCE(member_id, agent_id) = ?` 匹配，非编排路径下 slotKey 恰好
         * 就是 agentId，同一条语句能命中两种行 —— 不需要在这里分支。
         */
        const res = await api.post(`/api/group-workspaces/${sessionId}/decide`, {
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ slotKey, action, confirm: confirm === true }),
        });
        const payload = (await res.json()) as Partial<DecisionResult>;
        // 无论成败都重拉：采纳成功要更新，冲突要刷新出新状态
        void load();
        return {
          ok: payload.ok === true,
          action,
          slotKey,
          agentId: typeof payload.agentId === 'string' ? payload.agentId : slotKey,
          note: typeof payload.note === 'string' ? payload.note : '',
          error: typeof payload.error === 'string' ? payload.error : undefined,
          needConfirm: payload.needConfirm === true,
        };
      } catch (e) {
        return { ok: false, action, slotKey, agentId: slotKey, note: '', error: (e as Error)?.message || '决策失败' };
      }
    },
    [sessionId, load]
  );

  /**
   * 记录一次评审打分（多评审员取最高）。
   *
   * 为什么不在前端合并明细再整体 PUT：`reviewerId` 相同即覆盖，这条语义
   * 只有服务端知道（它手里有库里那份明细）。前端要是自己拼数组，两个评审员
   * 几乎同时打分就会互相覆盖 —— 谁后落盘谁赢，而面板上看起来「两个分都在」。
   *
   * 成功后一律 `load()` 重拉：徽标上的最高分是从明细派生的，本地的
   * 一份乐观更新与服务端算的很容易漂移，而这是审查结论的展示位。
   */
  const submitScore = useCallback(
    async (slotKey: string, input: ScoreInput): Promise<ScoreResult> => {
      if (!sessionId) {
        return { ok: false, error: '没有会话', scores: [], best: null };
      }
      try {
        const res = await api.post(`/api/group-workspaces/${sessionId}/review-score`, {
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            slotKey,
            reviewerId: input.reviewerId,
            ...(input.reviewerName ? { reviewerName: input.reviewerName } : {}),
            score: input.score,
            ...(input.note ? { note: input.note } : {}),
          }),
        });
        const payload = (await res.json().catch(() => ({}))) as Record<string, unknown>;
        const ok = payload.ok === true;
        if (ok) void load();
        const scores = normalizeScores(payload.scores);
        return {
          ok,
          error: typeof payload.error === 'string' ? payload.error : undefined,
          scores,
          // 服务端给的 best 只当兜底，明细在就以明细为准 —— 与 normalizeSnapshot 同一口径
          best:
            scores.length > 0
              ? Math.max(...scores.map(s => s.score))
              : typeof payload.best === 'number'
                ? payload.best
                : null,
        };
      } catch (e) {
        return { ok: false, error: (e as Error)?.message || '记录评分失败', scores: [], best: null };
      }
    },
    [sessionId, load]
  );

  return { snapshot, loading, refresh: () => void load(), decide, submitScore };
}
