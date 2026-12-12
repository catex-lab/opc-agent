/**
 * 编排回滚点列表（M2 ⑦b）。
 *
 * 只做三件事：拉列表、归一、发回滚请求。回滚的 git 语义与「不动对话」的
 * 边界全在 server/orchestration-checkpoints.ts，这里不复制判定 ——
 * 否则 UI 的「这个点能不能回滚」会和服务端的「允不允许」漂移。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../api';

/** 与 server/db.ts 的 OrchestrationCheckpointEntry 同构 */
export interface OrchestrationCheckpoint {
  id: string;
  session_id: string;
  ledger_id: string;
  run_id: string | null;
  member_id: string | null;
  stage_id: string | null;
  agent_id: string;
  phase: string;
  seq: number;
  status: 'pending' | 'ok' | 'unsupported' | 'failed';
  ref: string | null;
  commit_sha: string | null;
  cwd: string | null;
  reason: string | null;
  created_at: string;
  updated_at: string;
}

export interface CheckpointRollbackResult {
  ok: boolean;
  error?: string;
  ref?: string;
  conversationRewound?: boolean;
}

/** 和 useGroupReview 同一个理由：形状不对不能让整个会话页白掉 */
const STATUSES = new Set(['pending', 'ok', 'unsupported', 'failed']);

function normalize(raw: unknown): OrchestrationCheckpoint[] {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  if (!Array.isArray(obj.entries)) return [];
  return obj.entries
    .filter((x): x is Record<string, unknown> => !!x && typeof x === 'object' && typeof x.id === 'string')
    .map(x => ({
      id: x.id as string,
      session_id: typeof x.session_id === 'string' ? x.session_id : '',
      ledger_id: typeof x.ledger_id === 'string' ? x.ledger_id : '',
      run_id: typeof x.run_id === 'string' ? x.run_id : null,
      member_id: typeof x.member_id === 'string' ? x.member_id : null,
      stage_id: typeof x.stage_id === 'string' ? x.stage_id : null,
      agent_id: typeof x.agent_id === 'string' ? x.agent_id : '',
      phase: typeof x.phase === 'string' ? x.phase : '',
      // 脏序号不能排在最前面冒充「第一棒」；0 是明确的哨兵
      seq: typeof x.seq === 'number' && Number.isFinite(x.seq) ? x.seq : 0,
      status:
        typeof x.status === 'string' && STATUSES.has(x.status)
          ? (x.status as OrchestrationCheckpoint['status'])
          : 'pending',
      ref: typeof x.ref === 'string' ? x.ref : null,
      commit_sha: typeof x.commit_sha === 'string' ? x.commit_sha : null,
      cwd: typeof x.cwd === 'string' ? x.cwd : null,
      reason: typeof x.reason === 'string' ? x.reason : null,
      created_at: typeof x.created_at === 'string' ? x.created_at : '',
      updated_at: typeof x.updated_at === 'string' ? x.updated_at : '',
    }));
}

/** 闸门夹具直接喂脏数据；不导出就只能对着源码做字符串匹配 */
export const __normalizeCheckpointsForTest = normalize;

export function useOrchestrationCheckpoints(
  sessionId: string | null | undefined,
  isStreaming = false
): {
  entries: OrchestrationCheckpoint[];
  loading: boolean;
  refresh: () => void;
  rollback: (checkpointId: string) => Promise<CheckpointRollbackResult>;
} {
  const [entries, setEntries] = useState<OrchestrationCheckpoint[]>([]);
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
      setEntries([]);
      return;
    }
    setLoading(true);
    try {
      const res = await api.get(`/api/sessions/${sessionId}/orchestration-checkpoints`);
      const payload = (await res.json()) as unknown;
      if (aliveRef.current) setEntries(normalize(payload));
    } catch {
      /* 保留上一次列表，不把面板抹空 */
    } finally {
      if (aliveRef.current) setLoading(false);
    }
  }, [sessionId]);

  useEffect(() => {
    void load();
  }, [load]);

  // 一轮结束时重拉：每一棒都会新建点，只在「切会话」时拉会停在旧列表
  const wasStreaming = useRef(isStreaming);
  useEffect(() => {
    if (wasStreaming.current && !isStreaming) void load();
    wasStreaming.current = isStreaming;
  }, [isStreaming, load]);

  const rollback = useCallback(
    async (checkpointId: string): Promise<CheckpointRollbackResult> => {
      if (!sessionId) return { ok: false, error: '没有会话' };
      try {
        const res = await api.post(
          `/api/sessions/${sessionId}/orchestration-checkpoints/${encodeURIComponent(checkpointId)}/rollback`,
          {
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ confirm: true }),
          }
        );
        const payload = (await res.json().catch(() => ({}))) as Record<string, unknown>;
        const ok = payload.ok === true;
        if (ok) void load();
        return {
          ok,
          error: typeof payload.error === 'string' ? payload.error : undefined,
          ref: typeof payload.ref === 'string' ? payload.ref : undefined,
          conversationRewound: payload.conversationRewound === false ? false : undefined,
        };
      } catch (e) {
        return { ok: false, error: (e as Error)?.message || '回滚失败' };
      }
    },
    [sessionId, load]
  );

  return { entries, loading, refresh: () => void load(), rollback };
}
