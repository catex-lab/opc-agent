import type { AgentStatus } from './types';
import { api } from './api';
import type { ProbeItemSnapshot, ProbeRoundSnapshot } from '../shared/probe-status';
import type { Diagnostic } from '../shared/diagnostics';

export type { ProbeItemSnapshot, ProbeRoundSnapshot };

/** 与 server/agents/registry.ts 的 `ProbeFailureReason` 同源（四类，不含凭据态） */
export type AgentProbeReason = 'timeout' | 'not-found' | 'permission' | 'unknown';

/**
 * 探测结果里的原因：四种失败分类 + 用户取消（P1）。
 * 取消不是失败原因，单独一档，不进 PROBE_REASON_LABEL 的四分类表。
 */
export type AgentProbeOutcomeReason = AgentProbeReason | 'cancelled';

/**
 * 探测请求只打一个固定 URL，收窄成 string 形参即可（真 fetch 也能赋值给
 * 它——参数逆变成立）。默认实现必须走 api.post 而不是裸 fetch：
 * M01 起服务端 /api/* 校验 x-opc-token（server/index.ts 鉴权中间件），
 * 裸 fetch 不带令牌会被 401 拒掉——2026-11-21 实测表现为「探测失败 ·
 * unauthorized · 11 ms」：请求根本没到探测逻辑，是被中间件秒拒的。
 * 闸门注入自己的 fetchImpl 时行为不变（离线假实现照旧）。
 */
type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export interface SingleProbeResponse {
  agentId: string;
  ok: boolean;
  status: AgentStatus;
  durationMs: number;
  probedAt: string;
  reason?: AgentProbeOutcomeReason;
  error?: string;
  /** 与列表 toAgentInfo 同源的诊断结论（含保留的 lastCanary / lastDiagnostic 合并结果） */
  diagnostic?: Diagnostic;
}

/**
 * 前端只保留「这次点击」的反馈，不复制一份 Agent 状态。
 *
 * 状态本身仍然以 `agents[].status` 为准（服务端返回后只合并目标 Agent），
 * 这里只记录按钮要显示的瞬时事实：正在探测 / 何时结束 / 耗时 / 失败原因。
 */
export interface AgentProbeFeedback {
  state: 'probing' | 'done';
  ok?: boolean;
  reason?: AgentProbeOutcomeReason;
 /** 服务端探测动作分类（timeout / credential-invalid / probe-failed / cancelled） */
  probeState?: AgentStatus['probeState'];
  message?: string;
  at?: string;
  durationMs?: number;
}

export const PROBE_REASON_LABEL: Record<AgentProbeReason, string> = {
  timeout: '探测超时',
  'not-found': '未找到',
  permission: '无权限',
  unknown: '探测失败',
};

/** 只保留时分秒，避免窄栏里被完整 ISO 撑开 */
export function formatProbeTime(iso?: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
}

export function formatProbeDuration(ms?: number): string {
  if (ms == null || !Number.isFinite(ms)) return '';
  return ms < 1000 ? `${Math.max(0, Math.round(ms))} ms` : `${(ms / 1000).toFixed(1)} s`;
}

/**
 * 结果行文案（A177）。
 *
 * 四种失败原因必须先说原因，再说时间与耗时；成功则说「探测完成」。
 * 时间戳永远带上，因为「刚才点过没有」是用户最先问的问题。
 */
export function describeProbeFeedback(fb?: AgentProbeFeedback): string {
  if (!fb) return '';
  if (fb.state === 'probing') return '正在探测…';
  const time = formatProbeTime(fb.at);
  const cost = formatProbeDuration(fb.durationMs);
  const tail = [time, cost].filter(Boolean).join(' · ');
  // P1：取消不是失败原因（不进 PROBE_REASON_LABEL 四分类），单独成句
  if (fb.reason === 'cancelled' || fb.probeState === 'cancelled') {
    return `已取消${tail ? ` · ${tail}` : ''}${fb.message ? `：${fb.message}` : ''}`;
  }
  if (fb.reason) {
    const reason = PROBE_REASON_LABEL[fb.reason];
    return `${reason}${tail ? ` · ${tail}` : ''}${fb.message ? `：${fb.message}` : ''}`;
  }
  if (fb.probeState === 'timeout') {
    return `探测超时${tail ? ` · ${tail}` : ''}${fb.message ? `：${fb.message}` : ''}`;
  }
  if (fb.probeState === 'credential-invalid') {
    return `凭据无效${tail ? ` · ${tail}` : ''}${fb.message ? `：${fb.message}` : ''}`;
  }
  if (fb.probeState === 'probe-failed') {
    return `探测失败${tail ? ` · ${tail}` : ''}${fb.message ? `：${fb.message}` : ''}`;
  }
  return `探测完成${tail ? ` · ${tail}` : ''}`;
}

/**
 * 轮次进度文案（P1）：给通讯录的探测横幅用。
 * 未跑过探测返回空串（不占行）；跑动中给已确认 / 探测中 / 等待重试；
 * 结束后给已确认与「失败可重试」数量 —— 每项都有终态或明确重试状态。
 */
export function formatProbeRoundProgress(round?: ProbeRoundSnapshot | null): string {
  if (!round || round.total === 0) return '';
  const head = `已确认 ${round.settled}/${round.total}`;
  if (round.running) {
    const parts = [head];
    if (round.runningCount > 0) parts.push(`探测中 ${round.runningCount}`);
    if (round.retrying > 0) parts.push(`等待重试 ${round.retrying}`);
    if (round.queued > 0) parts.push(`排队 ${round.queued}`);
    return parts.join(' · ');
  }
  return round.failed > 0 ? `${head} · ${round.failed} 项失败可重试` : head;
}

/** 单项在轮次里的状态文案（资料页探测反馈行用） */
export function describeProbeRoundItem(item: ProbeItemSnapshot): string {
  const reason = item.reason ? PROBE_REASON_LABEL[item.reason] : '';
  switch (item.phase) {
    case 'queued':
      return '排队中';
    case 'running':
      return item.attempt > 1
        ? `第 ${item.attempt}/${item.maxAttempts} 次探测中…`
        : '探测中…';
    case 'retry-wait':
      return `第 ${item.attempt}/${item.maxAttempts} 次失败${reason ? `（${reason}）` : ''}，等待自动重试`;
    case 'failed':
      return `探测失败${reason ? `（${reason}）` : ''}，可手动重试`;
    case 'cancelled':
      return '探测已取消，可手动重新探测';
    case 'done':
      return '已完成';
  }
}

/** 从轮次快照里取某个 Agent 的条目（没有则 undefined） */
export function probeRoundItemOf(
  round: ProbeRoundSnapshot | null | undefined,
  agentId: string
): ProbeItemSnapshot | undefined {
  return round?.items.find(item => item.agentId === agentId);
}

export interface SingleProbeRunnerDeps {
  /** 注入后可在闸门里完全离线执行，不依赖真实 HTTP */
  fetchImpl?: FetchLike;
  onStart: (agentId: string) => void;
  onSuccess: (agentId: string, data: SingleProbeResponse) => void;
  onFailure: (agentId: string, feedback: AgentProbeFeedback) => void;
  now?: () => number;
}

/**
 * 单 Agent 探测的前端协调器（A177）。
 *
 * 三个约束在这里落地，UI 只负责渲染：
 * 1. 同一 agentId 的重复点击返回**同一个 Promise**，不会叠加请求；
 * 2. 不同 agentId 的 in-flight 互不影响；
 * 3. 结果只通过 `onSuccess` 交给调用方合并**目标 Agent**，不触碰其它条目。
 */
export function createSingleProbeRunner(
  deps: SingleProbeRunnerDeps
): (agentId: string) => Promise<SingleProbeResponse | null> {
  const inflight = new Map<string, Promise<SingleProbeResponse | null>>();
  const fetchImpl = deps.fetchImpl ?? ((url, init) => api.post(url, init));
  const now = deps.now ?? (() => Date.now());

  return (agentId: string) => {
    const existing = inflight.get(agentId);
    if (existing) return existing;

    deps.onStart(agentId);
    const startedAt = now();

    const task = (async (): Promise<SingleProbeResponse | null> => {
      try {
        const response = await fetchImpl(`/api/agents/${encodeURIComponent(agentId)}/probe`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
        });
        const payload = (await response.json().catch(() => ({}))) as
          | (Partial<SingleProbeResponse> & { error?: string })
          | Record<string, never>;

        if (!response.ok) {
          const message = (payload as { error?: string }).error || `HTTP ${response.status}`;
          deps.onFailure(agentId, {
            state: 'done',
            ok: false,
            reason: 'unknown',
            message,
            at: new Date(startedAt).toISOString(),
            durationMs: now() - startedAt,
          });
          return null;
        }

        const data = payload as SingleProbeResponse;
        deps.onSuccess(agentId, data);
        return data;
      } catch (error) {
        deps.onFailure(agentId, {
          state: 'done',
          ok: false,
          reason: 'unknown',
          message: (error as Error)?.message || String(error),
          at: new Date(startedAt).toISOString(),
          durationMs: now() - startedAt,
        });
        return null;
      } finally {
        // 同一个 agentId 的 Promise 结束才释放；期间重复点击都复用它
        inflight.delete(agentId);
      }
    })();

    inflight.set(agentId, task);
    return task;
  };
}

/** 服务端 probeState → 前端反馈里的字段，避免两处各写一套映射 */
export function probeFeedbackFromResult(data: SingleProbeResponse): AgentProbeFeedback {
  return {
    state: 'done',
    ok: data.ok,
    reason: data.reason,
    probeState: data.status?.probeState,
    message: data.status?.message,
    at: data.probedAt,
    durationMs: data.durationMs,
  };
}

/**
 * 取消探测的请求器（P1）：单项取消与整轮取消。
 *
 * 取消后服务端会让对应探测立刻以 cancelled 收口，原始探测请求会带着
 * cancelled 结果返回，因此这里只负责发取消指令，结果统一由名册 / 探测
 * 响应收回 —— 不在本地先猜一个状态。
 */
export function createProbeCanceller(
  deps: { fetchImpl?: FetchLike } = {}
): {
  cancelOne: (agentId: string) => Promise<boolean>;
  cancelAll: () => Promise<boolean>;
} {
  const fetchImpl = deps.fetchImpl ?? ((url, init) => api.post(url, init));
  const post = async (url: string): Promise<boolean> => {
    try {
      const res = await fetchImpl(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      return res.ok;
    } catch {
      return false;
    }
  };
  return {
    cancelOne: agentId => post(`/api/agents/${encodeURIComponent(agentId)}/probe/cancel`),
    cancelAll: () => post('/api/agents/probe/cancel'),
  };
}
