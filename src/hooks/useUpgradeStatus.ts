/**
 * 静默升级状态（2026-11-29 夜，用户拍板「确认后弹窗消失、版本行闪烁箭头」）。
 *
 * 升级不再绑在对话框生命周期上：确认即关窗，后台继续。所以状态必须提到
 * App 层，由本 hook 轮询 `/api/agents/upgrade-terminal/state` 的 `sessions`
 * 快照——按 agentId 索引，多个 Agent 可同时升级（并发）。
 *
 * 失败站内信同样在这里拉：`/api/agents/upgrade-notices`，未读数驱动左下角
 * 通知图标。两条轮询合一，避免再多一套定时器。
 *
 * 轮询节奏：1.2s。只在「有会话在跑」或「有未读站内信」时保持这个频率，
 * 空闲时降到 15s（够快，又不空转）。页面隐藏时停轮询（可见性回来立即补拉）。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../api';

function noopSettled(_agentId: string, _exitCode: number | null): void {
  /* 未注入回调前的空实现 */
}

export interface UpgradeSessionState {
  agentId: string | null;
  command: string | null;
  running: boolean;
  pty: boolean;
  startedAt: string | null;
  exitCode: number | null;
  output: string;
}

export interface UpgradeNotice {
  id: string;
  agentId: string;
  title: string;
  body: string;
  createdAt: string;
  read: boolean;
}

interface StateResponse extends UpgradeSessionState {
  sessions: UpgradeSessionState[];
}

const FAST_MS = 1200;
const SLOW_MS = 15000;

export function useUpgradeStatus() {
  const [sessions, setSessions] = useState<Record<string, UpgradeSessionState>>({});
  const [notices, setNotices] = useState<UpgradeNotice[]>([]);
  const [noticePanelOpen, setNoticePanelOpen] = useState(false);
  /** 成功一轮的回调（重拉名册翻徽标）；由调用方注入，避免 hook 依赖 registry */
  const onSettledRef = useRef<(agentId: string, exitCode: number | null) => void>(noopSettled);
  const settledSeen = useRef<Set<string>>(new Set());

  const poll = useCallback(async () => {
    try {
      const [stateRes, noticeRes] = await Promise.all([
        api.get('/api/agents/upgrade-terminal/state'),
        api.get('/api/agents/upgrade-notices'),
      ]);
      if (stateRes.ok) {
        const data = (await stateRes.json()) as StateResponse;
        const next: Record<string, UpgradeSessionState> = {};
        for (const s of data.sessions ?? []) {
          if (s.agentId) next[s.agentId] = s;
        }
        setSessions(prev => {
          // 只在快照真的变了才替换，避免每 1.2s 触发无关重渲染
          const keys = Object.keys(next);
          const prevKeys = Object.keys(prev);
          if (keys.length === prevKeys.length && keys.every(k => {
            const a = prev[k];
            const b = next[k];
            return a?.running === b?.running && a?.exitCode === b?.exitCode && a?.startedAt === b?.startedAt;
          })) return prev;
          return next;
        });
        // 退出码落定且未处理过 → 通知调用方重拉名册（成功翻绿 / 失败恢复）
        for (const s of data.sessions ?? []) {
          if (!s.agentId || s.running || s.exitCode == null) continue;
          const key = `${s.agentId}:${s.startedAt ?? ''}`;
          if (settledSeen.current.has(key)) continue;
          settledSeen.current.add(key);
          onSettledRef.current?.(s.agentId, s.exitCode);
        }
      }
      if (noticeRes.ok) {
        const data = (await noticeRes.json()) as { notices?: UpgradeNotice[] };
        const incoming = Array.isArray(data.notices) ? data.notices : [];
        setNotices(prev => {
          if (prev.length === incoming.length && prev.every((n, i) =>
            n.id === incoming[i]?.id && n.read === incoming[i]?.read
          )) return prev;
          return incoming;
        });
      }
    } catch {
      /* 下轮再试 */
    }
  }, []);

  useEffect(() => {
    void poll();
    let timer: ReturnType<typeof setTimeout>;
    const schedule = () => {
      const anyRunning = Object.values(sessions).some(s => s.running);
      const anyUnread = notices.some(n => !n.read);
      timer = setTimeout(() => {
        void poll().finally(schedule);
      }, anyRunning || anyUnread ? FAST_MS : SLOW_MS);
    };
    schedule();
    return () => clearTimeout(timer);
  }, [poll, sessions, notices]);

  /** 页面隐藏时停轮询，回来立刻补拉（与 useAgentRegistry 同纪律） */
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === 'visible') void poll();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [poll]);

  const markRead = useCallback(async (id?: string) => {
    try {
      await api.post('/api/agents/upgrade-notices/read', {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(id ? { id } : {}),
      });
      await poll();
    } catch {
      /* 下次轮询会回来 */
    }
  }, [poll]);

  const clearAll = useCallback(async () => {
    try {
      await api.post('/api/agents/upgrade-notices/clear');
      await poll();
    } catch {
      /* 下次轮询会回来 */
    }
  }, [poll]);

  /** 中止某个 Agent 的后台升级（服务端会杀进程树并清会话；不写失败站内信） */
  const stopUpgrade = useCallback(async (agentId: string) => {
    try {
      await api.post('/api/agents/upgrade-terminal/stop', {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agentId }),
      });
      await poll();
    } catch {
      /* 下次轮询会回来 */
    }
  }, [poll]);

  const upgradingAgentIds = Object.keys(sessions).filter(id => sessions[id]?.running);
  const unreadCount = notices.filter(n => !n.read).length;

  return {
    /** 按 agentId 查：正在升级返回 true */
    isUpgrading: (agentId: string) => !!sessions[agentId]?.running,
    /** 升级输出尾巴（版本行显示最近一行进度） */
    outputFor: (agentId: string) => sessions[agentId]?.output ?? '',
    upgradingAgentIds,
    notices,
    unreadCount,
    noticePanelOpen,
    setNoticePanelOpen,
    markRead,
    clearAll,
    stopUpgrade,
    refresh: poll,
    /** 注入「某 Agent 升级结束」回调（重拉名册）；引用稳定，可安全放依赖数组 */
    setOnSettled: useCallback((fn: (agentId: string, exitCode: number | null) => void) => {
      onSettledRef.current = fn;
    }, []),
  };
}

export type UpgradeStatus = ReturnType<typeof useUpgradeStatus>;
