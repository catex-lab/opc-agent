import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ComingSoonAgent, RegisteredAgent } from '../types';
import {
  createProbeCanceller,
  createSingleProbeRunner,
  probeFeedbackFromResult,
  type AgentProbeFeedback,
  type ProbeRoundSnapshot,
} from '../agentProbe';
import { api } from '../api';
import { httpErrorText } from '../lib/http-error';

/**
 * Agent 注册表 hook。
 *
 * 数据来自后端 /api/agents。后端在进程内缓存探测结果（TTL 5 分钟），
 * 所以这里可以放心地在挂载时直接拉一次；只有用户点「重新探测」时才
 * 走 POST /api/agents/probe 强制刷新。
 *
 * A177：单个 Agent 的「重新探测」走 `probeOne()`（POST /api/agents/:id/probe），
 * 不再顺带全量。全量按钮仍然保留在通讯录顶部，语义没有变。
 */
export function useAgentRegistry() {
  const [agents, setAgents] = useState<RegisteredAgent[]>([]);
  /**
   * 用户从列表移除的内置 Agent。
   *
   * 与 agents 同源但**分开保存**：它们不出现在通讯录、新建会话等任何正常
   * 消费方里，只给「获取 Agent」弹窗的「已从列表移除」分组用。
   */
  const [hiddenAgents, setHiddenAgents] = useState<RegisteredAgent[]>([]);
  const [loading, setLoading] = useState(false);
  const [probing, setProbing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** 正在探测中的 agentId 集合：按钮据此进入 loading 并禁用 */
  const [probingIds, setProbingIds] = useState<Set<string>>(new Set());
  /**
   * 正在「重查」版本更新的 agentId 集合（2026-11-29）。
   * 与 probingIds 分开：探测是起子进程的慢动作，重查只是 npm 外呼，
   * 两者互斥会让「探测中」误禁用重查按钮（反之亦然）。
   */
  const [checkingIds, setCheckingIds] = useState<Set<string>>(new Set());
  /** 每个 Agent 最近一次单探测的反馈（时间戳 / 耗时 / 失败原因） */
  const [probeFeedback, setProbeFeedback] = useState<Record<string, AgentProbeFeedback>>({});
  /**
   * 当前探测轮次进度（P1）：服务端 `probeRound` 原样保存。
   * 用于显示「已确认 x/y · 等待重试 n」与单项重试状态；null = 还没拿到快照。
   */
  const [probeRound, setProbeRound] = useState<ProbeRoundSnapshot | null>(null);
  /**
   * A210「即将接入」占位清单。**与 agents 完全隔离的独立 state**：
   * 它不参与 grouped / readyCount / getAgent / 轮询判定，因此不可能被
   * 当成可选 Agent，也不可能被画出一个装不上的安装按钮。
   */
  const [comingSoon, setComingSoon] = useState<ComingSoonAgent[]>([]);
  /** 避免 StrictMode 下重复请求 */
  const fetchedRef = useRef(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.get('/api/agents');
      if (!res.ok) throw new Error(httpErrorText(res.status));
      const data = await res.json();
      setAgents(Array.isArray(data.agents) ? data.agents : []);
      setHiddenAgents(Array.isArray(data.hiddenAgents) ? data.hiddenAgents : []);
      setComingSoon(Array.isArray(data.comingSoon) ? data.comingSoon : []);
      setProbeRound(data.probeRound ?? null);
    } catch (err) {
      setError((err as Error).message || '获取 Agent 列表失败');
    } finally {
      setLoading(false);
    }
  }, []);

  /**
   * 单 Agent 探测协调器。
   *
   * `onSuccess` 只改一个条目（按 agentId 精确匹配），因此其他 Agent 的
   * 状态、探测时间戳、顺序全部原样保留 —— 这是「单探测隔离性」的 UI 侧保证。
   */
  const singleProbeRunner = useMemo(
    () =>
      createSingleProbeRunner({
        onStart: agentId => {
          setProbingIds(prev => {
            const next = new Set(prev);
            next.add(agentId);
            return next;
          });
          setProbeFeedback(prev => ({ ...prev, [agentId]: { state: 'probing' } }));
        },
        onSuccess: (agentId, data) => {
          setAgents(prev =>
            prev.map(agent =>
              agent.id === agentId
                ? {
                    ...agent,
                    status: data.status,
                    ...(data.diagnostic ? { diagnostic: data.diagnostic } : {}),
                  }
                : agent
            )
          );
          setProbeFeedback(prev => ({ ...prev, [agentId]: probeFeedbackFromResult(data) }));
          setProbingIds(prev => {
            if (!prev.has(agentId)) return prev;
            const next = new Set(prev);
            next.delete(agentId);
            return next;
          });
        },
        onFailure: (agentId, feedback) => {
          setProbeFeedback(prev => ({ ...prev, [agentId]: feedback }));
          setProbingIds(prev => {
            if (!prev.has(agentId)) return prev;
            const next = new Set(prev);
            next.delete(agentId);
            return next;
          });
        },
      }),
    []
  );

  /** 只重新探测指定的一个 Agent（同一 Agent 并发点击复用同一个请求） */
  const probeOne = useCallback(
    (agentId: string) => singleProbeRunner(agentId),
    [singleProbeRunner]
  );

  /** 取消探测的请求器（P1）：单项取消 / 整轮取消 */
  const probeCanceller = useMemo(() => createProbeCanceller(), []);

  /**
   * 取消单个 Agent 的探测（P1）。服务端会把对应探测以 cancelled 收口，
   * 原始探测请求随之返回；这里同时把本地 loading 清掉并重拉名册。
   */
  const cancelProbe = useCallback(
    async (agentId: string): Promise<boolean> => {
      const ok = await probeCanceller.cancelOne(agentId);
      if (!ok) return false;
      setProbingIds(prev => {
        if (!prev.has(agentId)) return prev;
        const next = new Set(prev);
        next.delete(agentId);
        return next;
      });
      await load();
      return true;
    },
    [probeCanceller, load]
  );

  /** 取消当前轮次全部探测（P1） */
  const cancelAllProbes = useCallback(async (): Promise<boolean> => {
    const ok = await probeCanceller.cancelAll();
    if (!ok) return false;
    setProbing(false);
    setProbingIds(new Set());
    await load();
    return true;
  }, [probeCanceller, load]);

  /**
   * 版本更新「重查」（2026-11-29）：POST /api/agents/:id/version-check，
   * 服务端强制绕过 TTL 真查 npm registry。成功后只改**这一条**的 update
   * 字段（单探测同款隔离纪律），其它 Agent 的状态与检查时间原样保留。
   */
  const checkUpdate = useCallback(async (agentId: string): Promise<boolean> => {
    setCheckingIds(prev => {
      const next = new Set(prev);
      next.add(agentId);
      return next;
    });
    try {
      const res = await api.post(`/api/agents/${encodeURIComponent(agentId)}/version-check`);
      if (!res.ok) return false;
      const data = (await res.json()) as { update?: RegisteredAgent['update'] };
      if (data?.update) {
        setAgents(prev =>
          prev.map(agent => (agent.id === agentId ? { ...agent, update: data.update } : agent))
        );
      }
      return true;
    } catch {
      return false;
    } finally {
      setCheckingIds(prev => {
        if (!prev.has(agentId)) return prev;
        const next = new Set(prev);
        next.delete(agentId);
        return next;
      });
    }
  }, []);

  /** 强制重新探测（会真的去跑 ACP 握手 / 鉴权，耗时约 20 秒） */
  const probe = useCallback(async () => {
    setProbing(true);
    setError(null);
    try {
      const res = await api.post('/api/agents/probe');
      if (!res.ok) throw new Error(httpErrorText(res.status));
      const data = await res.json();
      setAgents(Array.isArray(data.agents) ? data.agents : []);
      setHiddenAgents(Array.isArray(data.hiddenAgents) ? data.hiddenAgents : []);
      setComingSoon(Array.isArray(data.comingSoon) ? data.comingSoon : []);
      setProbeRound(data.probeRound ?? null);
      setProbeFeedback({});
    } catch (err) {
      setError((err as Error).message || '探测失败');
    } finally {
      setProbing(false);
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (fetchedRef.current) return;
    fetchedRef.current = true;
    void load();
  }, [load]);

  /**
   * 探测在后端是**后台**跑的（ACP 握手 20 秒以上，不能把首次请求挂住），
   * 所以第一次拉到的状态可能还是 unknown。这里轮询补齐，避免通讯录一直
   * 停在「未探测」——那会让用户以为所有 Agent 都没接上。
   */
  const pollCount = useRef(0);
  useEffect(() => {
    const hasUnknown = agents.some(a => a.status.availability === 'unknown');
    // P1：canary「检测中」同样驱动轮询——SDK 冷启动预算 120s，给足 50 拍（约 2.5 分钟）
    const hasChecking = agents.some(a => a.status.lastCanary?.state === 'checking');
    // P1：探测轮次仍在跑（含退避重试等待）也要继续轮询，直到每项落终态
    const roundRunning = probeRound?.running === true;
    if (!hasUnknown && !hasChecking && !roundRunning) {
      pollCount.current = 0;
      return;
    }
    // 2026-12-19：本机实测冷启动整轮探测最长 ~52s（最慢 ACP 握手），旧上限 20 拍
    // （60s）贴着边缘；慢机 / 多个慢 Agent 时轮询会先停、界面停在「未探测」直到
    // 下一次 60s 重拉。放宽到 40 拍（2 分钟），仍在有 unknown 时 3s 一次。
    // 体验治理 P1：带有限重试的轮次可能超过 2 分钟，轮次仍在跑时放宽到 60 拍。
    const limit = roundRunning ? 60 : hasUnknown ? 40 : 50;
    if (pollCount.current >= limit) return;
    const timer = setTimeout(() => {
      pollCount.current += 1;
      void load();
    }, 3000);
    return () => clearTimeout(timer);
  }, [agents, load, probeRound]);

  /**
   * P1：手动「真实检测」。force = 服务端不受 TTL 频控。
   * 立刻拉一次把 checking 状态带回来，后续由上面的 checking-aware 轮询收回结果。
   */
  const canaryAll = useCallback(async () => {
    try {
      await api.post('/api/agents/canary', {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
    } catch {
      /* 结果轮询会兜底 */
    }
    void load();
  }, [load]);

  /**
   * 把内置 Agent 移出 / 放回列表。
   *
   * 成功后必须重拉名册：隐藏状态是服务端下发的分区结果，本地直接挪数组
   * 会和「已移除」分组各存一份，容易漏同步。失败返回 false，由调用方提示。
   */
  const hideAgent = useCallback(
    async (agentId: string): Promise<boolean> => {
      try {
        const res = await api.post(`/api/agents/${encodeURIComponent(agentId)}/hide`);
        if (!res.ok) return false;
        await load();
        return true;
      } catch {
        return false;
      }
    },
    [load]
  );

  const showAgent = useCallback(
    async (agentId: string): Promise<boolean> => {
      try {
        const res = await api.post(`/api/agents/${encodeURIComponent(agentId)}/show`);
        if (!res.ok) return false;
        await load();
        return true;
      } catch {
        return false;
      }
    },
    [load]
  );

  const getAgent = useCallback(
    (id: string | undefined) =>
      id ? agents.find(a => a.id === id) ?? hiddenAgents.find(a => a.id === id) : undefined,
    [agents, hiddenAgents]
  );

  /**
   * 低频重拉（只读缓存，不触发新的探测）。
   *
   * 为什么需要：Codex / Claude / Kimi Code 的「用前校验」发生在**发送第一条
   * 消息时**，结果只写回后端名册缓存；前端不重拉就看不到绿点撤回。
   * 60 秒只是兜底节奏 —— 用户打开通讯录或手动重新探测都会立刻刷新。
   */
  useEffect(() => {
    const timer = setInterval(() => void load(), 60_000);
    return () => clearInterval(timer);
  }, [load]);

  /**
   * A222：从系统浏览器登录完回到应用时立刻重拉名册。
   *
   * 这里**只重拉、不重新探测**：探测的强制重探已由服务端在登录流
   * `onSettled` 时做过一次（`configureLoginFlowHooks`），再在前端每个焦点
   * 事件上 probe 一次只会重新起 CLI、把刚写好的会话又搅一遍。
   * 后端缓存是新的，重拉就够让绿点回来。
   */
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === 'visible') void load();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [load]);

  /** 按状态分组，供通讯录展示 */
  const grouped = useMemo(() => {
    const ready: RegisteredAgent[] = [];
    const actionNeeded: RegisteredAgent[] = [];
    const unavailable: RegisteredAgent[] = [];
    for (const a of agents) {
      const s = a.status.availability;
      if (s === 'ready') ready.push(a);
      // unreachable 也归入「待处理」：它已安装、凭据也可能齐全，
      // 用户要做的动作是查网络/代理 —— 属于「可处理」，不是「本机没这个东西」
      else if (s === 'needs-auth' || s === 'needs-setup' || s === 'unreachable') {
        actionNeeded.push(a);
      } else unavailable.push(a);
    }
    return { ready, actionNeeded, unavailable };
  }, [agents]);

  const readyCount = grouped.ready.length;

  return {
    agents,
    hiddenAgents,
    comingSoon,
    grouped,
    readyCount,
    loading,
    probing,
    error,
    load,
    probe,
    canaryAll,
    probeOne,
    checkUpdate,
    checkingIds,
    hideAgent,
    showAgent,
    probingIds,
    probeFeedback,
    probeRound,
    cancelProbe,
    cancelAllProbes,
    getAgent,
  };
}

export type AgentRegistry = ReturnType<typeof useAgentRegistry>;
