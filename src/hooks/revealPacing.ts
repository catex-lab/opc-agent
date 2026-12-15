/**
 * 正文节拍器 —— 流式揭示的纯计算层（不碰 React、不碰 DOM）。
 *
 * ## 为什么单独成层
 *
 * 服务端把 token 按网络包切：一帧里可能只来 1 个字，也可能一口气来 200 个。
 * 如果把 `block.text` 直接交给 markdown，观感是「停一下、窜一截、再停一下」。
 * 这里把「文本到达」和「屏幕揭示」拆成两件事：
 *
 *   1. **到达登记**：每批新到文本记一条 `{ from, to, at }`（何时、从哪到哪）；
 *   2. **线性展开**：每个字在它那一批到达后的 `REVEAL_SPREAD_MS` 内匀速出现，
 *      到期时刻（deadline）是硬约束 —— 晚到的批次会自动追上，不会越积越慢；
 *   3. **词边界对齐**：揭示游标不落在英文/数字词的中间（CJK 每字自成单位），
 *      词还没写完（后面仍在等 token）时先停在词首，避免「半个单词闪一下再补全」；
 *   4. **大积压兜底**：断线补帧 / 整段粘贴导致落后超过 `MAX_LAG` 时不做慢放，
 *      直接跳到尾部附近，再把最后 `JUMP_TAIL` 个字平滑收束。
 *
 * 和旧版「每帧按积压量推一步」相比，这里没有固定帧率假设：慢模型下字按到达
 * 时间平滑吐出（不会一帧全出），快模型下靠 deadline 自动提速；60Hz / 120Hz
 * 屏幕上的观感一致。
 */

/** 旧版推进间隔（ms），保留导出供 L1 契约与历史断言引用 */
export const SMOOTH_FRAME_MS = 32;
/** 每帧至少推进的字数 —— 再慢也要动，否则慢速模型下会「卡住」 */
const MIN_STEP = 1;
/** 积压 ÷ 这个数 = 每帧推进量。积压越多越快，稳定在 ~0.2s 的滞后 */
const CATCH_UP_DIVISOR = 3;
/** 落后超过这么多字就不再逐字补 */
export const MAX_LAG = 400;
/** 跳帧后保留的尾巴长度（留一点让用户看到「在动」） */
export const JUMP_TAIL = 120;
/** 每批新到文本在屏幕上展开的时长（ms） */
export const REVEAL_SPREAD_MS = 340;

/**
 * 每帧估算器（旧版纯函数，L1 契约保留）。
 *
 * 三条性质（scripts/verify-smooth-text.ts 按这三条打靶）：
 *   1. 单调不减、不越过目标；
 *   2. 积压越大单帧推进越多（追得上）；
 *   3. 积压超过 MAX_LAG 时直接跳到尾部附近（不慢放）。
 *
 * 运行时主路径已改为到达时间戳模型（见 advancePacing）；这个函数仍用于
 * 大积压跳帧的落点计算，也是 L1 的独立数学契约。
 */
export function nextRevealLength(shownLength: number, targetLength: number): number {
  if (targetLength <= shownLength) return targetLength;
  const backlog = targetLength - shownLength;
  if (backlog > MAX_LAG) return targetLength - JUMP_TAIL;
  return Math.min(
    targetLength,
    shownLength + Math.max(MIN_STEP, Math.ceil(backlog / CATCH_UP_DIVISOR))
  );
}

/** 一批新到文本：从源文本的 `from` 延伸到 `to`，到达时刻为 `at`（performance.now 口径） */
export interface TextArrival {
  from: number;
  to: number;
  at: number;
}

/** 揭示游标状态：`source` 是已登记的完整文本，`shown` 是已揭示字数，`arrivals` 是未到期的批次 */
export interface PacingState {
  source: string;
  shown: number;
  arrivals: TextArrival[];
}

export function createPacing(source: string, shown: number): PacingState {
  return { source, shown, arrivals: [] };
}

/**
 * 登记新到的文本。
 *
 *   · 内容没变：原样返回（不制造新对象，调用方可按引用判等）；
 *   · 前缀增长：把新增区间记成一批，带到达时间戳；
 *   · 不是前缀（重新生成 / 编辑消息 / 整体替换）：放弃旧游标，直接对齐全文。
 */
export function arriveText(prev: PacingState, text: string, at: number): PacingState {
  if (text === prev.source) return prev;
  if (!text.startsWith(prev.source)) {
    return { source: text, shown: text.length, arrivals: [] };
  }
  return {
    source: text,
    shown: prev.shown,
    arrivals: [...prev.arrivals, { from: prev.source.length, to: text.length, at }],
  };
}

function isWordCode(code: number): boolean {
  return (
    (code >= 0x30 && code <= 0x39) || // 0-9
    (code >= 0x41 && code <= 0x5a) || // A-Z
    (code >= 0x61 && code <= 0x7a) || // a-z
    code === 0x5f // _
  );
}

/**
 * 把揭示游标对齐到词边界。
 *
 * 英文/数字/下划线连成的串视作一个词；空白、标点、CJK 汉字天然是边界。
 *
 *   · 游标落在词中间且该词在文本里已经写完 → 一次放完整个词（不让半个词露出来）；
 *   · 游标落在文本末尾那个还没写完的词里，且 `holdPartial` 为真（仍有批次未到期）
 *     → 先停在词首，等它写完 / 到期再整体放出；
 *   · 到期后（`holdPartial` 为假）不再扣留，宁可露出半个词也不能卡住。
 */
export function wordEdge(text: string, position: number, holdPartial: boolean): number {
  const len = text.length;
  const at = Math.max(0, Math.min(len, Math.floor(position)));
  if (at <= 0 || at >= len) return at;
  if (!isWordCode(text.charCodeAt(at))) return at;
  let end = at;
  while (end < len && isWordCode(text.charCodeAt(end))) end += 1;
  if (end < len) return end;
  if (holdPartial) {
    let start = at;
    while (start > 0 && isWordCode(text.charCodeAt(start - 1))) start -= 1;
    return start;
  }
  return end;
}

/**
 * 推进一帧：按「每批到达时间 + 展开时长」算出此刻应揭示到第几个字。
 *
 * 纯函数：不读时钟（`now` 由调用方传入），不改入参。没有变化时返回原对象。
 */
export function advancePacing(
  prev: PacingState,
  now: number,
  spreadMs: number = REVEAL_SPREAD_MS
): PacingState {
  const arrivals = prev.arrivals;
  if (arrivals.length === 0) return prev;

  let cursor = arrivals[0]!.from;
  let settled = prev.shown;
  let pending = false;
  for (const arrival of arrivals) {
    const progress = Math.min(1, Math.max(0, (now - arrival.at) / spreadMs));
    cursor += (arrival.to - arrival.from) * progress;
    if (progress >= 1) settled = Math.max(settled, arrival.to);
    else pending = true;
  }

  let next = Math.max(settled, Math.floor(cursor));

  // 大积压：断线补帧 / 整段粘贴不做慢放，跳到尾部附近，剩下的尾巴再平滑收束
  if (prev.source.length - next > MAX_LAG) {
    const jump = Math.max(prev.shown, nextRevealLength(next, prev.source.length));
    const capped = Math.min(prev.source.length, jump);
    return {
      source: prev.source,
      shown: capped,
      arrivals:
        capped < prev.source.length
          ? [{ from: capped, to: prev.source.length, at: now }]
          : [],
    };
  }

  next = wordEdge(prev.source, next, pending);
  if (next < prev.shown) next = prev.shown;
  if (next > prev.source.length) next = prev.source.length;

  const left = arrivals.filter((arrival) => arrival.at + spreadMs > now);
  if (next === prev.shown && left.length === arrivals.length) return prev;
  return { source: prev.source, shown: next, arrivals: left };
}
