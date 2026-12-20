/**
 * 探测状态契约（体验治理 P1，2026-12-20）。
 *
 * ## 为什么单独一层
 *
 * 过去「一轮探测跑到哪了」只有 `probeAllRunning: boolean` 一个比特：名册只能
 * 把未出结果的条目统一标成「探测中」，分不清排队、正在跑、失败等待重试；
 * 失败/超时条目也没有明确的「还能重试 / 正在重试」状态，只能停在「未验证」。
 *
 * 这里定义**探测轮次的单项状态机**（纯数据 + 纯函数，不碰进程、不读时钟）：
 *
 *   queued ──▶ running ──▶ done        （终态：拿到明确结论）
 *                 │
 *                 ├──▶ retry-wait ──▶ running （退避后自动重试，最多 maxAttempts 次）
 *                 │
 *                 ├──▶ failed          （重试用尽的失败：明确可重试状态，retryable=true）
 *                 └──▶ cancelled       （用户取消：终态，不再接受迟到结果）
 *
 * 验收口径（AUDIT-ARCH-EXPERIENCE-20261219 §五）：「探测验收以每项都有终态
 * 或明确重试状态为准」—— 轮次结束时每个条目必须是 done / failed / cancelled
 * 之一；failed 必须带 retryable=true（手动重试入口），retry-wait 必须带
 * nextRetryAt（自动重试时刻）。
 *
 * 本文件不依赖任何运行时模块，server（registry）与前端（进度文案 / 类型）
 * 共用同一份定义，避免两边各写一套阶段词。
 */

/** 单 Agent 探测的失败分类。只有这四类，前端不需要猜。 */
export type ProbeFailureReason = 'timeout' | 'not-found' | 'permission' | 'unknown';

/**
 * 单项探测阶段。
 *
 * - `queued`：本轮排队中，尚未开始
 * - `running`：正在探测（一次尝试进行中）
 * - `retry-wait`：本次尝试失败/超时，等待退避后自动重试（`nextRetryAt` 有值）
 * - `done`：已有明确结论（ready / needs-auth / not-installed / unsupported / ...）
 * - `failed`：重试用尽的失败（`retryable: true`，用户可手动重试）
 * - `cancelled`：用户取消（终态，迟到结果按代次丢弃）
 */
export type ProbeItemPhase = 'queued' | 'running' | 'retry-wait' | 'done' | 'failed' | 'cancelled';

/** 一轮探测的默认最大尝试次数（首次 + 最多 2 次自动重试） */
export const PROBE_MAX_ATTEMPTS = 3;

/**
 * 自动重试退避（ms）：第 1 次失败后等 1s，第 2 次失败后等 3s。
 *
 * 只对**后台/启动轮次**自动重试（用户显式点「重新探测」是阻塞动作，重试次数
 * 上限由调用方按需配置，默认只跑一次，失败后给明确的可重试状态）。
 */
export const PROBE_RETRY_BACKOFF_MS: readonly number[] = [1000, 3000];

/** 单项探测快照（对外可序列化，时间均为 epoch ms） */
export interface ProbeItemSnapshot {
  agentId: string;
  phase: ProbeItemPhase;
  /** 已尝试次数（0 = 尚未开始，1 = 首次） */
  attempt: number;
  /** 本轮允许的最大尝试次数 */
  maxAttempts: number;
  /** 最近一次尝试开始时刻；未开始为 null */
  startedAt: number | null;
  /** 最近一次尝试结束时刻（进入终态或 retry-wait）；进行中为 null */
  finishedAt: number | null;
  /** phase = retry-wait 时的下次自动重试时刻；其它阶段为 null */
  nextRetryAt: number | null;
  /** 最近一次失败分类（仅失败 / 超时 / 重试等待时有值） */
  reason?: ProbeFailureReason;
  /** 是否还有明确的手动重试入口（failed / cancelled 为 true） */
  retryable: boolean;
}

/** 一轮探测的对外快照（`GET /api/agents` 的 `probeRound` 字段） */
export interface ProbeRoundSnapshot {
  /** 递增轮次号；0 = 尚未跑过任何一轮 */
  round: number;
  /** 本轮是否仍在跑（含退避等待） */
  running: boolean;
  startedAt: number | null;
  finishedAt: number | null;
  /** 本轮条目总数 */
  total: number;
  /** 已有终态的条目数（done + failed + cancelled） */
  settled: number;
  queued: number;
  runningCount: number;
  /** 等待自动重试的条目数（retry-wait） */
  retrying: number;
  /** 重试用尽的失败条目数（failed） */
  failed: number;
  items: ProbeItemSnapshot[];
}

/** `summarizeProbeRound` 的输入（不含派生计数） */
export interface ProbeRoundInput {
  round: number;
  running: boolean;
  startedAt: number | null;
  finishedAt: number | null;
  items: readonly ProbeItemSnapshot[];
}

/** 尚未跑过探测时的空快照（不编造时间戳） */
export function emptyProbeRound(): ProbeRoundSnapshot {
  return {
    round: 0,
    running: false,
    startedAt: null,
    finishedAt: null,
    total: 0,
    settled: 0,
    queued: 0,
    runningCount: 0,
    retrying: 0,
    failed: 0,
    items: [],
  };
}

/**
 * 第 `failedAttempt` 次尝试失败后的退避时长（ms）。
 *
 * `failedAttempt` 从 1 起；超过退避表长度返回 null（表示不再自动重试）。
 * 非法输入（0 / 负数 / 非整数 / NaN）一律返回 null，不编造 0ms 重试。
 */
export function probeRetryDelayMs(
  failedAttempt: number,
  delaysMs: readonly number[] = PROBE_RETRY_BACKOFF_MS
): number | null {
  if (!Number.isInteger(failedAttempt) || failedAttempt < 1) return null;
  if (failedAttempt > delaysMs.length) return null;
  const delay = delaysMs[failedAttempt - 1];
  if (typeof delay !== 'number' || !Number.isFinite(delay) || delay < 0) return null;
  return delay;
}

/**
 * 这个 probeState 是否属于「探测动作本身失败、可自动重试」。
 *
 * 只认 `timeout` 与 `probe-failed`：`credential-invalid` / `session-invalid`
 * 是真实鉴权结论，`needs-auth` / `not-installed` 也是结论 —— 重试只会白起进程。
 */
export function isAutoRetryableProbeState(probeState: string | null | undefined): boolean {
  return probeState === 'timeout' || probeState === 'probe-failed';
}

/** 是否终态（done / failed / cancelled） */
export function isTerminalProbePhase(phase: ProbeItemPhase): boolean {
  return phase === 'done' || phase === 'failed' || phase === 'cancelled';
}

/** 从条目列表派生轮次计数（纯函数；不修改入参） */
export function summarizeProbeRound(input: ProbeRoundInput): ProbeRoundSnapshot {
  const items = input.items.map(item => ({ ...item }));
  let queued = 0;
  let runningCount = 0;
  let retrying = 0;
  let failed = 0;
  let settled = 0;
  for (const item of items) {
    if (item.phase === 'queued') queued += 1;
    else if (item.phase === 'running') runningCount += 1;
    else if (item.phase === 'retry-wait') retrying += 1;
    else {
      settled += 1;
      if (item.phase === 'failed') failed += 1;
    }
  }
  return {
    round: input.round,
    running: input.running,
    startedAt: input.startedAt,
    finishedAt: input.finishedAt,
    total: items.length,
    settled,
    queued,
    runningCount,
    retrying,
    failed,
    items,
  };
}
