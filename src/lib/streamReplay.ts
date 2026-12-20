/**
 * 流式回放器（体验治理 P0，2026-12-20）。
 *
 * ## 为什么需要它
 *
 * 「流式看着顺不顺」过去只能靠真机点一遍、或者靠浏览器闸门每次起服务跑一遍。
 * 真机受网络/账号/排队影响不可复现，浏览器闸门慢且只覆盖几条固定剧本；
 * 而展示调度（到达时间戳节拍 + 收尾追赶）本质上是**确定性纯计算**——
 * 给同一串带时刻的事件，它每帧该揭示到第几个字是唯一确定的。
 *
 * 这里把「事件流 → 块状态（shared/blocks 的唯一 reducer）→ 节拍器 → 每帧揭示
 * 长度」整条链路在纯函数里重放一遍，输出**分层时间指标**：
 *
 *   L0 到达层（delivery）  ：交付形态（增量/突发/整段/累计快照）、事件数、
 *                            首个正文时刻、最大间隔（来自 deliveryProfile）
 *   L1 可见层（reveal）    ：首个可见字时刻、首个可见延迟、全文可见时刻、
 *                            揭示总时长、单帧最大推进、最大积压、是否倒退
 *
 * 回放口径对齐 `src/hooks/useSmoothText.ts`：
 *   · 流式阶段：新到文本登记为到达批次（`arriveText`，大块按体量放大展开时长），
 *     每帧 `advancePacing` 推进；
 *   · `run_end` 之后：按 hook 的收尾规则做线性追赶 ——
 *     `settleMs = min(SMOOTH_SETTLE_MAX_MS, max(SMOOTH_SETTLE_MS, 剩余字数 × 2))`，
 *     切分点走 `graphemeBoundary`；
 *   · 用户停止（`stopAt`）：立刻对齐到已到达全文，不再吐字（对齐 hook 的 `stopped`）。
 *
 * ## 刻意不重放的部分（由浏览器闸门 `verify:stream-pacing` 守）
 *
 *   · 首帧整段揭示（intro，只对「本轮实时新开且首帧 ≥24 字」的块生效）；
 *   · 语法感知保护（未闭合 `**` / 反引号 / 代码围栏 / 方括号，最多等 400ms）；
 *   · React 提交时机、Markdown 解析与 DOM 渲染耗时。
 *
 * 这些依赖真实组件生命周期 / 真实时钟，属于「浏览器行为」层；本模块只管
 * 「纯计算层该在什么时刻显示多少字」。
 *
 * 本文件是纯函数模块：不碰 React、不碰 DOM、不读时钟（时刻全部来自夹具/入参）。
 */

import { applyRunEvent, textOfBlocks, type Block, type RunEvent } from '../../shared/blocks';
import {
  advancePacing,
  arriveText,
  createPacing,
  graphemeBoundary,
  type PacingState,
} from '../hooks/revealPacing';
import { SMOOTH_SETTLE_MAX_MS, SMOOTH_SETTLE_MS } from '../hooks/useSmoothText';
import {
  classifyDelivery,
  DELIVERY_MODE_LABEL,
  deliveryObservationOf,
  type DeliveryObservation,
  type DeliveryProfile,
} from './deliveryProfile';

/** 一条带相对时刻的 RunEvent（时刻 = 距本轮起点的毫秒数） */
export interface ReplayEvent {
  t: number;
  event: RunEvent;
}

/** 一段可复现的流：事件序列本身就是完整输入，不依赖网络/时钟 */
export interface ReplayScenario {
  id: string;
  agentId?: string;
  /** 画像来源 / 夹具说明（给人看） */
  note?: string;
  events: ReplayEvent[];
}

export interface ReplayOptions {
  /** 帧间隔（ms），默认 16（约 60Hz） */
  frameMs?: number;
  /** 最后一个事件之后继续观察的时长（ms），默认 4000 */
  horizonMs?: number;
  /**
   * 关闭节拍器（诊断基线：正文一到就整段可见）。
   * 只用于对照「没有展示调度时会是什么样」，不是产品路径。
   */
  pacing?: boolean;
  /**
   * 用户停止时刻（ms）：此刻起对齐已到达全文、不再接受后续事件。
   * 对齐 `useSmoothText` 的 `stopped` 语义（停止后不再吐字）。
   */
  stopAt?: number;
}

/** 分层回放指标（全部来自本次重放，不估算、不补零） */
export interface ReplayMetrics {
  /** L0：到达层交付画像 */
  delivery: DeliveryProfile;
  /** 最终正文总字数（全部事件应用后 `textOfBlocks` 的长度） */
  finalChars: number;
  /** 首个正文事件到达时刻；无正文为 null */
  firstTextAt: number | null;
  /** 首个可见字出现的帧时刻；无正文为 null */
  firstVisibleAt: number | null;
  /** 首个正文到达 → 首个可见字（ms）；无正文为 null */
  firstRevealLagMs: number | null;
  /** 全文可见（且所有到达批次到期 / 收尾完成）的帧时刻；未收敛为 null */
  fullVisibleAt: number | null;
  /** 首个正文到达 → 全文可见（ms）；未收敛为 null */
  revealDurationMs: number | null;
  /** 全程最大积压：目标字数 − 已揭示字数（字符） */
  maxBacklogChars: number;
  /** 单帧最大揭示推进（字符） */
  maxStepChars: number;
  /** 出现过的不同揭示长度个数（含 0 与终值） */
  distinctShown: number;
  /** 揭示长度倒退的帧数（必须为 0） */
  backwards: number;
  /** 采样帧数 */
  frames: number;
  /** 结束时是否已揭示全文 */
  converged: boolean;
  /** 结束时的已揭示字数 */
  finalShown: number;
  /**
   * 批级可见延迟（ms）：每条让目标变长的正文到达，从事件时刻到**这批的第一个字**
   * 出现在屏幕上。对应审计目标「正常增量到可见更新 P95 < 100ms」。
   */
  batchRevealLagsMs: number[];
  /** 批级可见延迟的 P95（最近秩法）；没有样本为 null */
  p95BatchRevealLagMs: number | null;
  /** 批级可见延迟的最大值；没有样本为 null */
  maxBatchRevealLagMs: number | null;
}

function percentileNearest(sorted: number[], p: number): number | null {
  if (sorted.length === 0) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx]!;
}

/** 从一条事件里抽正文到达观察；不是正文事件返回 null（判据在 deliveryProfile） */
export function observationOf(
  event: RunEvent,
  at: number,
  prevText: string = ''
): DeliveryObservation | null {
  return deliveryObservationOf(event, at, prevText);
}

/**
 * 确定性重放一段流，输出分层指标。
 *
 * 同一 (scenario, options) 永远得到同一结果 —— 回放器不读时钟、不随机、不共享状态。
 */
export function replayStream(scenario: ReplayScenario, opts: ReplayOptions = {}): ReplayMetrics {
  const frameMs = Math.max(1, opts.frameMs ?? 16);
  const horizonMs = Math.max(0, opts.horizonMs ?? 4000);
  const usePacing = opts.pacing !== false;
  const stopAt = typeof opts.stopAt === 'number' && Number.isFinite(opts.stopAt) ? opts.stopAt : null;

  // 稳定排序：同一时刻的事件保持夹具原顺序（seq 顺序）
  const events = scenario.events
    .map((e, i) => ({ ...e, i }))
    .sort((a, b) => a.t - b.t || a.i - b.i);
  const lastT = events.length > 0 ? events[events.length - 1]!.t : 0;
  const horizon = Math.max(lastT + horizonMs, stopAt !== null ? stopAt + frameMs : 0);

  const blocks: Block[] = [];
  const observations: DeliveryObservation[] = [];
  let pacing: PacingState = createPacing('', 0);
  let target = '';
  let cursor = 0;
  let runEnded = false;
  let stopped = false;
  let settle: { startedAt: number; startLen: number; budget: number; ms: number } | null = null;

  let frames = 0;
  let prevShown = 0;
  let firstVisibleAt: number | null = null;
  let fullVisibleAt: number | null = null;
  let maxBacklogChars = 0;
  let maxStepChars = 0;
  let backwards = 0;
  const shownSet = new Set<number>([0]);
  /** 批级可见延迟：记录每条「让目标变长」的到达的起点，待其首字可见时结算 */
  const pendingBatches: { at: number; beforeLen: number; done: boolean }[] = [];
  const batchRevealLagsMs: number[] = [];

  for (let now = 0; now <= horizon; now += frameMs) {
    frames += 1;

    // 1) 应用此刻及之前到达的事件（同一帧内到达的合并成一次 target 变化，对齐
    //    run-stream 的帧合并：React 一帧只提交一次新文本）
    while (cursor < events.length && events[cursor]!.t <= now) {
      const item = events[cursor]!;
      cursor += 1;
      if (stopAt !== null && item.t > stopAt) continue;
      const prevText = textOfBlocks(blocks);
      const obs = observationOf(item.event, item.t, prevText);
      if (obs) observations.push(obs);
      applyRunEvent(blocks, item.event);
      if (item.event.type === 'run_end') runEnded = true;
      const afterText = textOfBlocks(blocks);
      if (afterText.length > prevText.length) {
        pendingBatches.push({ at: item.t, beforeLen: prevText.length, done: false });
      }
    }
    target = textOfBlocks(blocks);

    // 2) 用户停止：对齐已到达全文，不再吐字（也不再收尾）
    if (stopAt !== null && !stopped && now >= stopAt) {
      stopped = true;
      settle = null;
      pacing = createPacing(target, target.length);
    }

    // 3) 推进揭示
    if (stopped || !usePacing) {
      // 停止 / 无节拍器基线：直接对齐
      pacing = { source: target, shown: target.length, arrivals: [] };
    } else if (runEnded) {
      // 收尾追赶（对齐 useSmoothText 的 settle 分支）
      if (!settle) {
        const cur = Math.min(pacing.shown, target.length);
        const budget = target.length - cur;
        if (budget <= 0) {
          pacing = createPacing(target, target.length);
        } else {
          settle = {
            startedAt: now,
            startLen: cur,
            budget,
            ms: Math.min(SMOOTH_SETTLE_MAX_MS, Math.max(SMOOTH_SETTLE_MS, budget * 2)),
          };
        }
      }
      if (settle) {
        const p = Math.min(1, Math.max(0, (now - settle.startedAt) / settle.ms));
        const cut = graphemeBoundary(
          target,
          Math.min(target.length, settle.startLen + Math.ceil(settle.budget * p))
        );
        pacing = { source: target, shown: cut, arrivals: [] };
        if (p >= 1) {
          pacing = { source: target, shown: target.length, arrivals: [] };
          settle = null;
        }
      }
    } else {
      // 流式阶段：到达登记 + 到达时间戳节拍
      if (pacing.source !== target) {
        pacing = arriveText(pacing, target, now);
      }
      pacing = advancePacing(pacing, now);
    }

    const shown = pacing.shown;
    shownSet.add(shown);
    if (shown < prevShown) backwards += 1;
    if (shown > prevShown) maxStepChars = Math.max(maxStepChars, shown - prevShown);
    prevShown = shown;
    // 批级可见延迟结算：shown 越过这批到达前的长度 ⇒ 这批的第一个字已经上屏
    for (const batch of pendingBatches) {
      if (!batch.done && shown > batch.beforeLen) {
        batch.done = true;
        batchRevealLagsMs.push(Math.max(0, now - batch.at));
      }
    }
    maxBacklogChars = Math.max(maxBacklogChars, Math.max(0, target.length - shown));
    if (firstVisibleAt === null && shown > 0) firstVisibleAt = now;
    if (
      fullVisibleAt === null &&
      // 停止后不再接收后续事件：已到达全文在停止帧即视为全文可见（不再等原事件流走完）
      (stopped || cursor >= events.length) &&
      shown === target.length &&
      pacing.arrivals.length === 0 &&
      settle === null
    ) {
      fullVisibleAt = now;
    }
  }

  const delivery = classifyDelivery(observations);
  const finalShown = pacing.shown;
  const converged = finalShown === target.length;
  const sortedLags = batchRevealLagsMs.slice().sort((a, b) => a - b);

  return {
    delivery,
    finalChars: target.length,
    firstTextAt: delivery.firstTextAt,
    firstVisibleAt,
    firstRevealLagMs:
      firstVisibleAt !== null && delivery.firstTextAt !== null
        ? Math.max(0, firstVisibleAt - delivery.firstTextAt)
        : null,
    fullVisibleAt,
    revealDurationMs:
      fullVisibleAt !== null && delivery.firstTextAt !== null
        ? Math.max(0, fullVisibleAt - delivery.firstTextAt)
        : null,
    maxBacklogChars,
    maxStepChars,
    distinctShown: shownSet.size,
    backwards,
    frames,
    converged,
    finalShown,
    batchRevealLagsMs,
    p95BatchRevealLagMs: percentileNearest(sortedLags, 95),
    maxBatchRevealLagMs: sortedLags.length > 0 ? sortedLags[sortedLags.length - 1]! : null,
  };
}

/** 把分层指标排成一行/多行可读报告（闸门日志与人工对照用） */
export function formatReplayReport(scenario: ReplayScenario, m: ReplayMetrics): string {
  const d = m.delivery;
  const ms = (v: number | null) => (v === null ? '—' : `${v}ms`);
  return [
    `[${scenario.id}]${scenario.agentId ? ` (${scenario.agentId})` : ''}`,
    `  交付形态=${d.mode}(${DELIVERY_MODE_LABEL[d.mode]}) 正文事件=${d.textEvents} delta=${d.deltaEvents} patch=${d.patchEvents} 载荷=${d.deliveredChars}字`,
    `  到达: 首正文=${ms(d.firstTextAt)} 跨度=${ms(d.spanMs)} 最大间隔=${ms(d.maxGapMs)}`,
    `  可见: 首字=${ms(m.firstVisibleAt)}(延迟 ${ms(m.firstRevealLagMs)}) 全文=${ms(m.fullVisibleAt)}(总时长 ${ms(m.revealDurationMs)})`,
    `  批级可见延迟: 样本=${m.batchRevealLagsMs.length} P95=${ms(m.p95BatchRevealLagMs)} 最大=${ms(m.maxBatchRevealLagMs)}`,
    `  节拍: 帧=${m.frames} 不同揭示值=${m.distinctShown} 单帧最大步长=${m.maxStepChars}字 最大积压=${m.maxBacklogChars}字 倒退=${m.backwards} 收敛=${m.converged}(${m.finalShown}/${m.finalChars})`,
  ].join('\n');
}
