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
  agentId: string;
  status: string;
  branch: string;
  dir: string;
  files: string[];
  changeCount: number;
  adoptable: boolean;
  blockedReason?: string;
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
  agentId: string;
  note: string;
  error?: string;
  needConfirm?: boolean;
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
function normalizeSnapshot(raw: unknown, sessionId: string): ReviewSnapshot {
  const obj = (raw && typeof raw === 'object' ? raw : {}) as Partial<ReviewSnapshot>;
  const slots: ReviewSlot[] = Array.isArray(obj.slots)
    ? obj.slots
        .filter((s): s is ReviewSlot => !!s && typeof s === 'object' && typeof s.agentId === 'string')
        .map(s => ({
          agentId: s.agentId,
          status: typeof s.status === 'string' ? s.status : 'pending_review',
          branch: typeof s.branch === 'string' ? s.branch : '',
          dir: typeof s.dir === 'string' ? s.dir : '',
          files: Array.isArray(s.files) ? s.files.filter((f): f is string => typeof f === 'string') : [],
          changeCount: typeof s.changeCount === 'number' ? s.changeCount : 0,
          adoptable: s.adoptable === true,
          blockedReason: typeof s.blockedReason === 'string' ? s.blockedReason : undefined,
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
  decide: (agentId: string, action: ReviewAction, confirm?: boolean) => Promise<DecisionResult>;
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
    async (agentId: string, action: ReviewAction, confirm?: boolean): Promise<DecisionResult> => {
      if (!sessionId) {
        return { ok: false, action, agentId, note: '', error: '没有会话' };
      }
      try {
        const res = await api.post(`/api/group-workspaces/${sessionId}/decide`, {
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ agentId, action, confirm: confirm === true }),
        });
        const payload = (await res.json()) as Partial<DecisionResult>;
        // 无论成败都重拉：采纳成功要更新，冲突要刷新出新状态
        void load();
        return {
          ok: payload.ok === true,
          action,
          agentId,
          note: typeof payload.note === 'string' ? payload.note : '',
          error: typeof payload.error === 'string' ? payload.error : undefined,
          needConfirm: payload.needConfirm === true,
        };
      } catch (e) {
        return { ok: false, action, agentId, note: '', error: (e as Error)?.message || '决策失败' };
      }
    },
    [sessionId, load]
  );

  return { snapshot, loading, refresh: () => void load(), decide };
}
