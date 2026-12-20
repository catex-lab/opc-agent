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
 *      推进取 `ceil`（2026-12-20 改）：到达后的第一帧就能露出这批的第一个字，
 *      不再因为 `floor` 在 1–3 字的小批量上要等到进度走完一整字才可见
 *      （旧实测首批首字延迟 128–176ms，高于「增量可见 <100ms」的目标）；
 *   3. **词边界对齐**：揭示游标不落在英文/数字词的中间（CJK 每字自成单位），
 *      词还没写完（后面仍在等 token）时先停在词首，避免「半个单词闪一下再补全」；
 *   4. **大块有限时长展开**：断线补帧 / 整段返回通道一次送来几百上千字时，
 *      按体量放大该批的展开时长（每字 2ms，上限 `MAX_SNAPSHOT_MS`），
 *      自然展开且不会慢放；不再「一帧跳到末尾前 120 字」（2026-12-19 改）。
 *   5. **字素簇边界**：切分点回退到代理对 / 组合字符 / ZWJ / 国旗序列之外，
 *      不把 emoji 拆成两帧。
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
 * 小批量快车道（2026-12-20 加入，体验治理 P1）。
 *
 * 增量通道逐 token 到达时一批只有 1–5 个字；按 340ms 展开意味着每个字要
 * 0.34 秒才露头，实测首字延迟 128–176ms，稳态滞后 ~170ms。小批量本来就没有
 * 「一次窜一截」的问题，用 60ms 短展开即可：首字下一帧可见（≤16ms），
 * 整批 ≤64ms 展完；大批量（> {@link SMALL_BATCH_MAX_CHARS}）仍走 340ms–1200ms
 * 的体量公式（`verify:smooth-text` 的 `spreadForBatch(10) === REVEAL_SPREAD_MS`
 * 契约不变）。
 */
export const SMALL_BATCH_MAX_CHARS = 6;
export const SMALL_BATCH_SPREAD_MS = 60;

/**
 * 一次性大块到达时的展开参数（2026-12-19 加入）。
 *
 * 背景：只支持「整段完成才吐一次」的通道（ACP 的 deepseek-harness、Hermes 的收尾
 * 突发、jsonl 只发完整 part 的通道）会一次送来几百上千字。旧逻辑在积压 > MAX_LAG
 * 时直接跳到「末尾前 120 字」，结果 800 字里 680 字在同一帧出现 —— 用户看到的就是
 * 「等半天后正文瞬间整块弹出」。
 *
 * 现在按批量大小分配展开时长：每字 2ms，下限仍是 REVEAL_SPREAD_MS，上限
 * MAX_SNAPSHOT_MS —— 整段 800 字用 1.2s 平滑展开，2000 字也在 1.2s 内追平，
 * 「自然展开」与「有限时长」同时成立；不再有「一帧跳 680 字」的硬跳。
 */
export const SNAPSHOT_MS_PER_CHAR = 2;
export const MAX_SNAPSHOT_MS = 1200;

/** 一批 len 字的到达应分摊的展开时长（ms） */
export function spreadForBatch(len: number, base: number = REVEAL_SPREAD_MS): number {
  if (len <= 0) return base;
  // 小批量走快车道：1–6 字的增量批 60ms 展完，不再被 340ms 基数拖慢
  if (len <= SMALL_BATCH_MAX_CHARS) return Math.min(base, SMALL_BATCH_SPREAD_MS);
  return Math.min(MAX_SNAPSHOT_MS, Math.max(base, len * SNAPSHOT_MS_PER_CHAR));
}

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
  /** 这一批的展开时长（ms）；缺省按 advancePacing 的 spreadMs。大块到达时由 arriveText 放大 */
  spread?: number;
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
  const from = prev.source.length;
  const to = text.length;
  const last = prev.arrivals[prev.arrivals.length - 1];
  // 同一拍到达的多条增量合并成一批（2026-12-20）：否则同 tick 连写 80 条 5 字 delta
  // 会各自按小批量 60ms 展开 —— 合起来 400 字在 60ms 内倾泻（单帧上百字）。
  // 合并后按总字数重新分摊时长（403 字 → 806ms），与「一帧收到一整批」同形。
  if (last && last.at === at && last.to === from) {
    const merged: TextArrival = {
      from: last.from,
      to,
      at,
      spread: spreadForBatch(to - last.from),
    };
    return { source: text, shown: prev.shown, arrivals: [...prev.arrivals.slice(0, -1), merged] };
  }
  return {
    source: text,
    shown: prev.shown,
    // 大块（整段到达 / 断线补帧）按体量分摊展开时长，不再走「瞬间跳到尾部」
    arrivals: [...prev.arrivals, { from, to, at, spread: spreadForBatch(to - from) }],
  };
}

/** 组合字符 / 变体选择符 / 肤色修饰 / 标签序列 / ZWJ —— 都不能被切开 */
function isExtendCodePoint(cp: number): boolean {
  return (
    (cp >= 0x0300 && cp <= 0x036f) || // combining diacritics
    (cp >= 0x1ab0 && cp <= 0x1aff) ||
    (cp >= 0x1dc0 && cp <= 0x1dff) ||
    (cp >= 0x20d0 && cp <= 0x20ff) ||
    (cp >= 0xfe00 && cp <= 0xfe0f) || // variation selectors
    (cp >= 0xfe20 && cp <= 0xfe2f) ||
    (cp >= 0x1f3fb && cp <= 0x1f3ff) || // emoji skin tones
    (cp >= 0xe0020 && cp <= 0xe007f) || // tag sequences
    (cp >= 0xe0100 && cp <= 0xe01ef) ||
    cp === 0x200d // ZWJ
  );
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/**
 * 把切分位置回退到**字素簇边界**（grapheme cluster boundary）。
 *
 * 2026-12-19：`slice(0, next)` 以前会切在 UTF-16 代理对中间（emoji 变成 �）、
 * 切在组合字符 / ZWJ 序列中间（一个 emoji 被拆成两帧）。中文与 ASCII 不受影响，
 * 这里只在真的落在簇内部时回退 1–2 个 code unit。
 *
 * 返回值 ≤ index 且 ≥ 0；不改变已揭示的前缀语义（永远只会「少揭示一点」）。
 */
export function graphemeBoundary(text: string, index: number): number {
  const len = text.length;
  let at = Math.max(0, Math.min(len, Math.floor(index)));
  if (at <= 0 || at >= len) return at;
  for (;;) {
    if (at <= 0) return 0;
    // 1) 不拆代理对：前一个是高代理、当前是低代理 ⇒ 回退到高代理之前
    const prev = text.charCodeAt(at - 1);
    const cur = text.charCodeAt(at);
    if (isHighSurrogate(prev) && isLowSurrogate(cur)) {
      at -= 1;
      continue;
    }
    // 2) 当前位置是组合字符 / 变体选择符 / 肤色修饰 / ZWJ：整个簇归前一个字素
    const cp = text.codePointAt(at)!;
    if (isExtendCodePoint(cp)) {
      at -= cp > 0xffff ? 2 : 1;
      continue;
    }
    // 3) 前一个 code point 是 ZWJ（emoji 连接序列）：不能停在 ZWJ 之后
    let prevCp = text.codePointAt(at - 1)!;
    let prevLen = 1;
    if (isLowSurrogate(prev) && at >= 2 && isHighSurrogate(text.charCodeAt(at - 2))) {
      prevCp = text.codePointAt(at - 2)!;
      prevLen = 2;
    }
    if (prevCp === 0x200d) {
      at -= prevLen;
      continue;
    }
    // 4) 区域指示符（国旗 emoji 由两个 RI 组成）：成对处理
    const isRI = (c: number) => c >= 0x1f1e6 && c <= 0x1f1ff;
    if (isRI(cp) && isRI(prevCp)) {
      // 数一数从当前位置往前连续多少个 RI；奇数个 ⇒ 落在第二个 RI 前（成对）
      let count = 0;
      let k = at;
      while (k >= 2) {
        const c = text.codePointAt(k - 2)!;
        if (c < 0x1f1e6 || c > 0x1f1ff) break;
        count += 1;
        k -= 2;
      }
      if (count % 2 === 1) {
        at -= 2;
        continue;
      }
    }
    return at;
  }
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
    const spread = arrival.spread ?? spreadMs;
    const progress = Math.min(1, Math.max(0, (now - arrival.at) / spread));
    cursor += (arrival.to - arrival.from) * progress;
    if (progress >= 1) settled = Math.max(settled, arrival.to);
    else pending = true;
  }

  // 2026-12-20：floor → ceil —— 到达后第一帧就能露出这批的第一个字（1–3 字的小批量
  // 用 floor 要等进度走完一整字才可见，实测首字延迟 128–176ms）。cursor 不会超过
  // 末批 to（各批 progress ≤ 1 且区间连续），所以 ceil 也不会越界多吐字；
  // 减 1e-6 防止浮点误差把整数值抬成下一个整数。
  let next = Math.max(settled, Math.ceil(cursor - 1e-6));

  next = wordEdge(prev.source, next, pending);
  // 2026-12-19：切分点回退到字素簇边界 —— 不拆代理对 / 组合字符 / ZWJ 序列。
  // 旧实现在积压 > MAX_LAG 时直接跳到「末尾前 JUMP_TAIL 字」，大块到达会整段弹出；
  // 现在大块的展开时长由 arriveText 按体量放大（上限 MAX_SNAPSHOT_MS），这里不再硬跳。
  next = graphemeBoundary(prev.source, next);
  if (next < prev.shown) next = prev.shown;
  if (next > prev.source.length) next = prev.source.length;

  const left = arrivals.filter((arrival) => arrival.at + (arrival.spread ?? spreadMs) > now);
  if (next === prev.shown && left.length === arrivals.length) return prev;
  return { source: prev.source, shown: next, arrivals: left };
}
