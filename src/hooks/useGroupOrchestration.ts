import { useCallback, useEffect, useState } from 'react';
import { api } from '../api';
import type { GroupOrchestrationConfig } from '../types';

const EMPTY: GroupOrchestrationConfig = { members: [], stages: [] };

/**
 * 群自主编排配置的读写。
 *
 * 空数组与「没配过」是同一件事：老群还没有这两张表的数据，GET 返回空数组，
 * 界面显示「尚未编排」而不是报错。保存走整份 PUT，与服务端契约一致。
 */
export function useGroupOrchestration(sessionId: string | null | undefined) {
  const [config, setConfig] = useState<GroupOrchestrationConfig>(EMPTY);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!sessionId) {
      setConfig(EMPTY);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const res = await api.get(`/api/sessions/${encodeURIComponent(sessionId)}/orchestration-config`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = (await res.json()) as Partial<GroupOrchestrationConfig>;
      setConfig({
        members: Array.isArray(body.members) ? body.members : [],
        stages: Array.isArray(body.stages) ? body.stages : [],
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [sessionId]);

  useEffect(() => {
    void load();
  }, [load]);

  const save = useCallback(async (next: GroupOrchestrationConfig) => {
    if (!sessionId) throw new Error('还没有选中会话');
    const res = await api.put(`/api/sessions/${encodeURIComponent(sessionId)}/orchestration-config`, {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(next),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body?.error || `HTTP ${res.status}`);
    setConfig(next);
    return next;
  }, [sessionId]);

  const clear = useCallback(async () => {
    if (!sessionId) return;
    const res = await api.delete(`/api/sessions/${encodeURIComponent(sessionId)}/orchestration-config`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    setConfig(EMPTY);
  }, [sessionId]);

  return { config, setConfig, loading, error, load, save, clear };
}
