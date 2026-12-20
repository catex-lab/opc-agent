/**
 * 流式交付形态分类（体验治理 P0，2026-12-20）。
 *
 * ## 为什么单独一层
 *
 * 同样是「Agent 在流式输出」，各通道送到前端的形状完全不同（2026-12-19 实测）：
 *
 *   · 增量文本 —— workbuddy / codex / grok：`block_open` 后连续多条 `block_delta`；
 *   · 突发增量 —— 网络包合并 / 同 tick 连写：多条 delta 在同一瞬间到达；
 *   · 整段完成 —— deepseek-harness：`block_open:text` 直接带全文，0 条 delta；
 *   · 累计快照 —— 个别通道反复 `block_patch` 整段覆盖（`patch.text`）。
 *
 * 把「到达形状」与「展示调度」混在一起谈，就会拿整段通道的指标去评价增量通道
 * （或者反过来）。这里只做一件事：**从事件序列本身判出交付形态与到达节拍**，
 * 给回放、运行时分层指标（runTiming）和界面状态共用同一份判据。
 *
 * 本文件是纯函数模块：不碰 React、不碰 DOM、不读时钟（时刻由调用方传入）。
 */

import { textEventInfo } from '../../shared/blocks';

export type DeliveryMode = 'incremental' | 'burst' | 'snapshot' | 'cumulative' | 'revision' | 'empty';

/**
 * 「突发」的时间窗（ms）。
 *
 * 依据：`src/lib/run-stream.ts` 的帧合并是 rAF + 120ms 兜底定时器 —— 落在同一个
 * 提交窗口里的多条增量，对渲染层来说是**同一拍**到达的，展示调度只能把它们
 * 当成一批处理。超过这个窗的才算真正的「逐段到达」。
 */
export const BURST_SPAN_MS = 120;

/** 一条携带正文的到达事件（空块 / 空 delta 由 classifyDelivery 过滤掉） */
export interface DeliveryObservation {
  /** 到达时刻（ms）。同一轮内同一时间基准，只用于相对差值（span / gap） */
  at: number;
  /**
   * open  = text 型 `block_open`（首帧可能自带全文，snapshot 语义）
   * delta = `channel === 'text'` 的 `block_delta`（append 语义）
   * patch = 带 `text` 字段的 `block_patch`（replace 语义；chars 只计新增后缀）
   */
  kind: 'open' | 'delta' | 'patch';
  /** 这次事件携带的正文字符数；空块 / 空串记 0（不算一次正文到达） */
  chars: number;
  /**
   * 整段替换不是「在旧文后面长」而是「改写旧文」（`patch.text` 不以旧全文为前缀）。
   * 修订内容显式替换，不算累计快照增长。
   */
  revision?: boolean;
}

/** 一轮的交付画像（只描述「怎么到的」，不含任何展示/动画指标） */
export interface DeliveryProfile {
  mode: DeliveryMode;
  /** 携带正文的事件数（chars > 0） */
  textEvents: number;
  /** 正文增量条数（kind = delta 且 chars > 0） */
  deltaEvents: number;
  /** 整段补丁条数（kind = patch 且 chars > 0） */
  patchEvents: number;
  /** 其中属于「修订旧文」的条数（非前缀增长，显式替换） */
  revisionEvents: number;
  /** 交付的正文载荷总量（字符）；patch 按整段长度计，不代表最终字数 */
  deliveredChars: number;
  /** 首个正文事件到达时刻；无正文为 null */
  firstTextAt: number | null;
  /** 最后一个正文事件到达时刻；无正文为 null */
  lastTextAt: number | null;
  /** 首个到最后一个正文事件的时间跨度（ms）；无正文为 null */
  spanMs: number | null;
  /** 相邻正文事件的最大间隔（ms）；不足两条为 null */
  maxGapMs: number | null;
}

/** 没有任何正文时的空画像（不编 0ms：时刻类字段一律 null） */
export function emptyDeliveryProfile(): DeliveryProfile {
  return {
    mode: 'empty',
    textEvents: 0,
    deltaEvents: 0,
    patchEvents: 0,
    revisionEvents: 0,
    deliveredChars: 0,
    firstTextAt: null,
    lastTextAt: null,
    spanMs: null,
    maxGapMs: null,
  };
}

/**
 * 从到达事件序列判出交付形态。
 *
 * 判定顺序（先具体后一般）：
 *   1. 一条正文都没到（只有思考 / 工具 / 空块） → `empty`；
 *   2. ≥2 条 delta 且**增量自身**首尾跨度 ≤ {@link BURST_SPAN_MS} → `burst`；
 *   3. 至少 1 条 delta → `incremental`；
 *   4. 没有 delta、但存在修订（非前缀增长）的整段替换 → `revision`（整段修订）；
 *   5. 没有 delta、但有 ≥2 次前缀增长的整段 patch → `cumulative`（累计快照）；
 *   6. 其余（单次 open/patch 带正文）→ `snapshot`（整段完成）。
 *
 * 入参顺序不要求有序（按 at 稳定排序后计算）；不修改入参数组。
 */
export function classifyDelivery(observations: readonly DeliveryObservation[]): DeliveryProfile {
  const list = observations
    .filter(
      (o) =>
        o &&
        Number.isFinite(o.at) &&
        Number.isFinite(o.chars) &&
        o.chars > 0 &&
        (o.kind === 'open' || o.kind === 'delta' || o.kind === 'patch')
    )
    .slice()
    .sort((a, b) => a.at - b.at);
  if (list.length === 0) return emptyDeliveryProfile();

  let deltaEvents = 0;
  let patchEvents = 0;
  let revisionEvents = 0;
  let deliveredChars = 0;
  let maxGapMs = 0;
  let firstDeltaAt: number | null = null;
  let lastDeltaAt: number | null = null;
  for (let i = 0; i < list.length; i++) {
    const o = list[i]!;
    deliveredChars += o.chars;
    if (o.kind === 'delta') {
      deltaEvents += 1;
      if (firstDeltaAt === null) firstDeltaAt = o.at;
      lastDeltaAt = o.at;
    }
    if (o.kind === 'patch') {
      patchEvents += 1;
      if (o.revision === true) revisionEvents += 1;
    }
    if (i > 0) maxGapMs = Math.max(maxGapMs, o.at - list[i - 1]!.at);
  }
  const firstTextAt = list[0]!.at;
  const lastTextAt = list[list.length - 1]!.at;
  const spanMs = lastTextAt - firstTextAt;
  /**
   * 「突发」看的是**增量自身的到达跨度**，不是整轮正文跨度：
   * 典型通道先 `block_open:text` 带一句开头（或空块），过一会儿再同一拍连写几十条
   * delta（网络包合并 / 整段快照以 delta 形式补发）。若拿首尾总跨度判，开头那一句
   * 会把突发拉开成「增量」—— 判据就失真了。
   */
  const deltaSpanMs = firstDeltaAt !== null && lastDeltaAt !== null ? lastDeltaAt - firstDeltaAt : 0;

  let mode: DeliveryMode;
  if (deltaEvents >= 2 && deltaSpanMs <= BURST_SPAN_MS) mode = 'burst';
  else if (deltaEvents >= 1) mode = 'incremental';
  else if (revisionEvents >= 1) mode = 'revision';
  else if (patchEvents >= 2) mode = 'cumulative';
  else mode = 'snapshot';

  return {
    mode,
    textEvents: list.length,
    deltaEvents,
    patchEvents,
    revisionEvents,
    deliveredChars,
    firstTextAt,
    lastTextAt,
    spanMs,
    maxGapMs: list.length >= 2 ? maxGapMs : null,
  };
}

/**
 * 从一条 RunEvent（或结构等价的事件对象）里抽正文到达观察。
 * 不是「正文到达」返回 null（思考 / 工具 / 空块 / 控制事件都不算）。
 *
 * 判据统一来自 `shared/blocks.ts` 的 {@link textEventInfo}（append / replace / snapshot）。
 * 整段替换语义（`block_patch` 带 text）的载荷按「新增后缀」计：
 *   · 累计快照（`patch.text` 是「旧全文 + 新后缀」）只算 `text.length - prevText.length`，
 *     避免把每次重发的全文都当新增内容重复计数；
 *   · 修订内容（`patch.text` 不是 prevText 的前缀）按整段载荷计（显式替换）。
 *
 * `prevText` 是**应用这条事件之前**该轮的正文全文（调用方从 blocks 取）。
 */
export function deliveryObservationOf(
  event: unknown,
  at: number,
  prevText: string = ''
): DeliveryObservation | null {
  const info = textEventInfo(event);
  if (!info) return null;
  if (info.origin === 'patch') {
    const prev = typeof prevText === 'string' ? prevText : '';
    const prefix = info.text.startsWith(prev);
    const chars = prefix ? info.text.length - prev.length : info.text.length;
    // 非前缀增长（且旧文非空）= 修订旧文，显式替换；空旧文的首个 patch 只是整段到达
    return {
      at,
      kind: 'patch',
      chars: Math.max(0, chars),
      ...(prev.length > 0 && !prefix ? { revision: true } : {}),
    };
  }
  return { at, kind: info.origin, chars: info.text.length };
}

/** 运行时累加器：useChat 每收到一条正文事件喂一次，run_end 时取画像 */
export interface DeliveryTracker {
  observe: (obs: DeliveryObservation) => void;
  summary: () => DeliveryProfile;
}

/** 对坏输入（缺字段 / 非有限数）宽容：丢弃这一条，不让观测拖垮对话 */
export function createDeliveryTracker(): DeliveryTracker {
  const list: DeliveryObservation[] = [];
  return {
    observe(obs) {
      if (!obs || typeof obs.at !== 'number' || !Number.isFinite(obs.at)) return;
      if (obs.kind !== 'open' && obs.kind !== 'delta' && obs.kind !== 'patch') return;
      const chars = typeof obs.chars === 'number' && Number.isFinite(obs.chars) ? Math.max(0, obs.chars) : 0;
      // revision 标记必须带上：丢了它，整段修订会被误判成累计快照
      list.push({
        at: obs.at,
        kind: obs.kind,
        chars,
        ...(obs.revision === true ? { revision: true } : {}),
      });
    },
    summary() {
      return classifyDelivery(list);
    },
  };
}

/** 交付形态的中文短名（报告 / 观测输出用；界面若展示请走 i18n） */
export const DELIVERY_MODE_LABEL: Record<DeliveryMode, string> = {
  incremental: '增量文本',
  burst: '突发增量',
  snapshot: '整段完成',
  cumulative: '累计快照',
  revision: '整段修订',
  empty: '无正文',
};
