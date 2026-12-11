import { useCallback, useEffect, useState } from 'react';
import { api } from '../api';
import type { GroupOrchestrationConfig } from '../types';

const EMPTY: GroupOrchestrationConfig = {
  members: [],
  stages: [],
  // M2：没配过 = 不设上限（不是 0 —— 0 是「一分都不许花」）
  budget: { budgetTokens: null, budgetCostUsd: null },
};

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
        // checklist 是二期加的字段：老服务端（或坏数据）可能缺 —— 补上默认值，
        // 不然弹窗里的受控输入会拿到 undefined。服务端给过值时以它为准。
        stages: Array.isArray(body.stages) ? body.stages.map(s => ({ ...s, checklist: s.checklist ?? '' })) : [],
        // M2：老服务端没有 budget 字段 —— 落成「不设上限」，不是 undefined
        budget: {
          budgetTokens: typeof body.budget?.budgetTokens === 'number' ? body.budget.budgetTokens : null,
          budgetCostUsd: typeof body.budget?.budgetCostUsd === 'number' ? body.budget.budgetCostUsd : null,
        },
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
