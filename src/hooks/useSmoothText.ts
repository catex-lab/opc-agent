import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { noteReveal } from '../utils/runTiming';
import {
  advancePacing,
  arriveText,
  createPacing,
  graphemeBoundary,
  nextRevealLength,
  REVEAL_SPREAD_MS,
  SMOOTH_FRAME_MS,
  type PacingState,
} from './revealPacing';

export { nextRevealLength, SMOOTH_FRAME_MS };

/* ── 正文的「匀速揭示」（方案 C 配套）────────────────────────────────────
 *
 * ## 为什么需要它
 *
 * 服务端把 token 按网络包切，一帧里可能来 3 个字，也可能一口气来 200 个。
 * 直接把 `block.text` 塞给 markdown，观感是「停一下、窜一截、再停一下」——
 * 文字在跳，不是在流。这里做的是**内容侧的节流**：目标文本照常到达，
 * 但屏幕上只按稳定速率把前缀吐出来，积压越多吐得越快（永不明显落后）。
 *
 * ## 2026-12-15：从「每帧推一步」升级为「到达时间戳 + 线性展开」
 *
 * 旧实现按固定 32ms 节拍、每帧按积压量推一段：慢模型下要么一帧全出、要么
 * 卡住不动；快模型下按帧率抖动。现在每批新到文本都记下到达时刻，各自在
 * {@link REVEAL_SPREAD_MS} 内线性展开，揭示游标再做词边界对齐（见
 * revealPacing.ts）—— 帧率只决定采样密度，不决定吐字节奏。
 *
 * ## 为什么不是给每个字套动画（像 TypingText 那样）
 *
 * 正文是 markdown，渲染出来是一棵树。逐字包 `<span>` 会切断行内标记
 * （`**粗` + `体**`），也会让代码块/表格每帧重建。这里只截字符串前缀，
 * 交给 CherryStream 增量解析 —— 结构始终合法。
 *
 * ## 边界
 *
 *   · 非流式（历史消息 / 一轮已结束）：立刻给全文，不重放。
 *   · 目标被整体替换（重新生成、编辑消息）：不追旧前缀，直接对齐。
 *   · 积压超过 MAX_LAG（断线补帧、粘贴）：跳到尾部附近，不做「慢放」。
 * ────────────────────────────────────────────────────────────────────── */

/** 一轮结束后的「收尾追赶」时长（ms）。
 *
 * 以前 `streaming` 落假就立刻换全文：屏幕上攒着的那截尾巴会在一帧内补完，
 * 多出一行，贴底的消息再被拽一下。现在改成固定时长线性追完 ——
 * 取 160ms（需求给的是 120–200ms），理由：
 *   · 肉眼看得出「在收尾」，又不会让人觉得回合还没完；
 *   · 典型收尾积压只有几十字，160ms 下每帧推进量与流式稳态同量级，
 *     不会出现「最后一段突然窜出来」；
 *   · 再短就接近瞬补，再长会和「状态行收起 / 操作行出现」抢注意力。
 * 这段时间里高度仍由消息区的贴底逻辑兜住，追完才撤光标占位。
 */
export const SMOOTH_SETTLE_MS = 160;
/**
 * 收尾追赶的时长上限（2026-12-19 加入）。
 *
 * 固定 160ms 只适合「尾巴几十字」；整段到达的通道常常 `block_open(全文)` 与
 * `run_end` 在同一毫秒到达（本机实测 deepseek-harness 就是 7432ms 同刻），
 * 若此刻已挂载的块还剩 400 字，160ms 收尾会在 2–3 帧内把它全部倒出来 ——
 * 又变回「整块弹出」。现在按剩余字数放大收尾时长（每字 2ms），上限 1200ms：
 * 小尾巴仍是 160ms，大尾巴在有限时长内平滑收完。
 */
export const SMOOTH_SETTLE_MAX_MS = 1200;

/**
 * 语法保护的兜底时长（ms）。
 *
 * 揭示位置停在一个未闭合结构里时最多等这么久；模型一直不闭合就强制揭示，
 * 宁可露出半截语法，也不能让正文永远卡住。
 */
export const SYNTAX_HOLD_MS = 400;

/** 扫描时压在栈上的未闭合结构 */
type OpenSyntax = {
  kind: 'fence' | 'code' | 'bold' | 'underscore' | 'bracket';
  start: number;
  /** 行内反引号：打开时的长度，闭合要求同长度 */
  len?: number;
};

/**
 * 语法感知的揭示保护（A5 第二版）。
 *
 * 半截语法会改变结构：`**粗` 先被渲染成字面量、闭合后再变成粗体；
 * 未闭合的 ``` 会把后文整段吞进代码块；`[链` 在闭合后会被当成链接。
 * 这里只处理五种**高频**结构 —— `**`、`__`、行内反引号、方括号 `[`、
 * 代码围栏 —— 不试图解析完整 markdown。
 *
 * 返回「可以安全揭示到的长度」：候选位置落在未闭合结构内部时，回退到
 * 该结构的起点（最早的那个）；否则原样返回候选长度。转义字符（`\*`）
 * 与代码内部的符号不参与配对。
 *
 * 只做延迟、不做截断以外的加工：它给揭示游标加一道上限，结构闭合后
 * 该怎么快就怎么快。
 */
export function syntaxSafeLength(text: string, candidate: number): number {
  const limit = Math.max(0, Math.min(candidate, text.length));
  const stack: OpenSyntax[] = [];
  let atLineStart = true;

  const popIf = (kind: OpenSyntax['kind']) => {
    const top = stack[stack.length - 1];
    if (top && top.kind === kind) stack.pop();
  };

  for (let i = 0; i < limit; i++) {
    const ch = text[i]!;
    const top = stack[stack.length - 1];

    // 代码围栏内部：只认同字符、行首、≥3 个的闭合围栏，其余原样跳过
    if (top && top.kind === 'fence') {
      if (ch === '\n') {
        atLineStart = true;
        continue;
      }
      if (atLineStart && (ch === '`' || ch === '~')) {
        let j = i;
        while (j < limit && text[j] === ch) j += 1;
        const run = j - i;
        const fenceChar = text[top.start];
        if (run >= 3 && ch === fenceChar) stack.pop();
        i = j - 1;
      }
      if (ch !== ' ' && ch !== '\t') atLineStart = false;
      continue;
    }

    // 行内反引号内部：只等同样长度的反引号串闭合
    if (top && top.kind === 'code') {
      if (ch === '`') {
        let j = i;
        while (j < limit && text[j] === '`') j += 1;
        if (j - i === top.len) stack.pop();
        i = j - 1;
      }
      if (ch === '\n') atLineStart = true;
      else if (ch !== ' ' && ch !== '\t') atLineStart = false;
      continue;
    }

    if (ch === '\n') {
      atLineStart = true;
      continue;
    }
    if (ch === ' ' || ch === '\t') continue; // 行首缩进不改变 atLineStart
    if (ch === '\\') {
      i += 1; // 转义：跳过下一个字符，它不参与配对
      atLineStart = false;
      continue;
    }

    // 行首 ``` / ~~~：代码围栏（≥3）。1–2 个按行内代码处理
    if (atLineStart && (ch === '`' || ch === '~')) {
      let j = i;
      while (j < limit && text[j] === ch) j += 1;
      const run = j - i;
      stack.push(run >= 3 ? { kind: 'fence', start: i } : { kind: 'code', start: i, len: run });
      i = j - 1;
      atLineStart = false;
      continue;
    }
    if (ch === '`') {
      let j = i;
      while (j < limit && text[j] === '`') j += 1;
      stack.push({ kind: 'code', start: i, len: j - i });
      i = j - 1;
      atLineStart = false;
      continue;
    }

    // ** / __：整串标记算一个开关，3 个及以上同上
    if (ch === '*' || ch === '_') {
      let j = i;
      while (j < limit && text[j] === ch) j += 1;
      const run = j - i;
      if (run >= 2) {
        const kind = ch === '*' ? 'bold' : 'underscore';
        if (top && top.kind === kind) stack.pop();
        else stack.push({ kind, start: i });
      }
      i = j - 1;
      atLineStart = false;
      continue;
    }

    if (ch === '[') {
      stack.push({ kind: 'bracket', start: i });
    } else if (ch === ']') {
      popIf('bracket');
    }
    atLineStart = false;
  }

  if (stack.length === 0) return limit;
  // 揭示到最早一个未闭合结构的起点之前
  let earliest = limit;
  for (const open of stack) {
    if (open.start < earliest) earliest = open.start;
  }
  return Math.max(0, earliest);
}

/**
 * 首帧整段揭示（intro）的三个参数。
 *
 * 有些通道不是 token 流：DevEco / OpenCode 的 jsonl 只在 part 完成时吐一次
 * 整段正文（`block_open` 就带着全文）。旧实现 `useState(text)` 初始即全文 ⇒
 * 等半天后「突然闪现」。现在新开块首帧够长时从空开始，按字数配时长线性揭示，
 * 封顶 {@link INTRO_MAX_MS}（不做慢放，也不拖慢首字 —— 首字 1 帧内出现）。
 */
export const INTRO_MIN_CHARS = 24;
/** 每字配的揭示时长（ms） */
const INTRO_MS_PER_CHAR = 4;
const INTRO_MIN_MS = 200;
const INTRO_MAX_MS = 1400;

export interface SmoothTextOptions {
  /**
   * 这个文本块是不是「本轮实时新开的」（不是历史 / 快照里本来就有的）。
   * 只在挂载那一帧生效：为 true 且首帧文本 ≥ {@link INTRO_MIN_CHARS} 时走
   * 限时揭示；否则保持旧行为（初始即全文，中途切进正在流的会话不重放）。
   */
  fresh?: boolean;
  /**
   * 这一轮是**用户主动停止**的（不是自然结束）。
   * 停止后不再继续吐字：跳过 160ms 收尾与首帧整段揭示，立刻对齐到已到达的全文。
   * 自然结束时 run_end 往往紧跟整段正文到达，intro 仍需播完（不能靠 streaming 翻假区分）。
   */
  stopped?: boolean;
}

interface IntroState {
  startAt: number;
  duration: number;
  /** 挂载时收到的首帧长度（intro 只对它做揭示；期间新到的增量交给常规循环） */
  total: number;
  done: boolean;
}

/** 用户有输入（按键 / 点击）正排队等主线程时，这一帧不推进揭示，先让输入被处理 */
function inputPending(): boolean {
  if (typeof navigator === 'undefined') return false;
  const scheduling = (navigator as Navigator & {
    scheduling?: { isInputPending?: () => boolean };
  }).scheduling;
  return typeof scheduling?.isInputPending === 'function' && scheduling.isInputPending() === true;
}

/**
 * 平滑揭示：`streaming` 或收尾追赶中返回已揭示的前缀，否则返回全文。
 *
 * 初始值取传入文本 —— 中途切进一个正在流的会话时，不该把已有内容重打一遍。
 * 例外：`options.fresh` 且首帧就是整段长文本时（一次性通道），从空开始做
 * 限时揭示，避免「突然闪现全文」。
 *
 * 一轮结束时不再瞬补：把剩下的字在 {@link SMOOTH_SETTLE_MS} 内线性追完，
 * 期间 `settling` 为真（调用方据此保留光标占位，追完再撤）。
 *
 * 返回值里的 `revealing` 表示「屏幕上还有字没揭示完」（流式 / 收尾 / intro 任一
 * 在跑），调用方据此决定要不要继续做块级增量渲染。
 */
export function useSmoothText(
  text: string,
  streaming: boolean,
  options: SmoothTextOptions = {}
): { shown: string; settling: boolean; revealing: boolean } {
  /**
   * fresh 只在块第一次出现那一帧为真；挂载时定死，后续 prop 变回 false 不影响
   * 已经在跑的动画。intro 也只在挂载时决定一次（首帧文本够长才做）。
   */
  const freshRef = useRef(options.fresh === true);
  const stoppedRef = useRef(options.stopped === true);
  stoppedRef.current = options.stopped === true;
  const introRef = useRef<IntroState | null>(null);
  /**
   * intro 只在**挂载那一帧**判定一次（2026-12-19 修正）。
   *
   * 旧代码把判定写在渲染体里且用挂载时定死的 `freshRef.current`：正文块先以
   * 短文本挂载（如 `开头。` 3 字 < INTRO_MIN_CHARS），后续一次到达大段正文时
   * 会在运行期**补建**一个 introRef —— 但 intro 的 rAF 效果只在挂载时启动过
   * 一次（当时 introRef 还是 null），动画永远不会跑，而 `introRef.done=false`
   * 又把流式循环与收尾路径永久挡住 ⇒ streaming 落假那一帧直接返回全文，
   * 整段在 3→403 一帧内弹出（verify:stream-pacing [4] 的偶发红灯）。
   * 运行期的大块到达本来就该走收尾/到达时间戳节拍，不需要补 intro。
   */
  const introInitRef = useRef(false);
  if (!introInitRef.current) {
    introInitRef.current = true;
    if (freshRef.current && text.length >= INTRO_MIN_CHARS) {
      const duration = Math.min(INTRO_MAX_MS, Math.max(INTRO_MIN_MS, text.length * INTRO_MS_PER_CHAR));
      introRef.current = { startAt: performance.now(), duration, total: text.length, done: false };
    }
  }
  const initialShown = introRef.current ? '' : text;
  const [shown, setShown] = useState(initialShown);
  const [settling, setSettling] = useState(false);
  const [introRunning, setIntroRunning] = useState(() => !!introRef.current);
  const shownRef = useRef(initialShown);
  const targetRef = useRef(text);
  /** 到达时间戳揭示游标（见 revealPacing.ts） */
  const pacingRef = useRef<PacingState>(createPacing(text, initialShown.length));
  const streamingRef = useRef(streaming);
  streamingRef.current = streaming;
  const prevStreamingRef = useRef(streaming);
  /** 语法保护：结构未闭合时从何时开始等待 */
  const holdSinceRef = useRef<number | null>(null);
  /** 等待超过 SYNTAX_HOLD_MS 后放行，直到该结构闭合才恢复保护 */
  const bypassSyntaxRef = useRef(false);
  /**
   * A210：本轮「目标文本首次非空」的时刻，以及「已揭示首字」是否已上报。
   * 这里量的是 `t4 − 首字进入 target` 的延迟，即平滑动画本身的代价，
   * **绝不能并进 TTFT** —— 那是渲染慢，不是 Agent 慢。
   */
  const firstTargetAtRef = useRef<number | null>(null);
  const revealReportedRef = useRef(false);
  targetRef.current = text;

  useEffect(() => {
    if (!streaming) return;
    if (text.length === 0) {
      // 新一轮 / 被清空：重新计一次，不把上一轮的延迟串进来
      firstTargetAtRef.current = null;
      revealReportedRef.current = false;
      return;
    }
    if (firstTargetAtRef.current === null) firstTargetAtRef.current = Date.now();
  }, [text, streaming]);

  /**
   * 到达登记：文本变长时把新增区间记成一批（带到达时刻）。
   * 重复执行是幂等的（`source === text` 直接返回），StrictMode 双跑也安全。
   */
  useEffect(() => {
    if (!streaming) return;
    if (introRef.current && !introRef.current.done) return;
    const pacing = pacingRef.current;
    if (pacing.source === text) return;
    pacingRef.current = arriveText(pacing, text, performance.now());
  }, [text, streaming]);

  /**
   * 首帧整段揭示：从空到首帧全文的限时线性动画（一次性通道专用）。
   * 独立于 `streaming` —— 整段正文到达后 run_end 往往几十毫秒内就到，
   * 不能让 160ms 的收尾追平把动画一把抹平（那又会变回「闪现」）。
   */
  useEffect(() => {
    const intro = introRef.current;
    if (!intro || intro.done) return;
    let raf = 0;
    const tick = (now: number) => {
      const target = targetRef.current;
      const cur = shownRef.current;
      // 用户主动停止：立刻对齐到已到达的全文，不再继续吐字
      if (stoppedRef.current) {
        shownRef.current = target;
        pacingRef.current = createPacing(target, target.length);
        setShown(target);
        intro.done = true;
        setIntroRunning(false);
        return;
      }
      // 目标被整体替换：放弃旧前缀，直接对齐并收尾
      if (cur.length > 0 && !target.startsWith(cur)) {
        shownRef.current = target;
        pacingRef.current = createPacing(target, target.length);
        setShown(target);
        intro.done = true;
        setIntroRunning(false);
        return;
      }
      const p = Math.min(1, Math.max(0, (now - intro.startAt) / intro.duration));
      let next = Math.min(target.length, Math.floor(intro.total * p));
      // 2026-12-19：切分点落在字素簇内部（代理对 / 组合字符 / ZWJ）时回退，不露半个 emoji
      next = graphemeBoundary(target, next);
      if (next < cur.length) next = cur.length;
      // 语法保护与流式路径同一口径（未闭合结构先停在结构起点，最多等 SYNTAX_HOLD_MS）
      const safe = syntaxSafeLength(target, next);
      if (safe >= next) {
        holdSinceRef.current = null;
        bypassSyntaxRef.current = false;
      } else if (bypassSyntaxRef.current) {
        // 已超时放行
      } else {
        if (holdSinceRef.current == null) holdSinceRef.current = now;
        if (now - holdSinceRef.current >= SYNTAX_HOLD_MS) {
          bypassSyntaxRef.current = true;
        } else {
          next = Math.max(cur.length, safe);
        }
      }
      if (next > cur.length) {
        const sliced = target.slice(0, next);
        shownRef.current = sliced;
        setShown(sliced);
        if (
          !revealReportedRef.current &&
          firstTargetAtRef.current !== null &&
          shownRef.current.length > 0
        ) {
          revealReportedRef.current = true;
          noteReveal(Date.now() - firstTargetAtRef.current);
        }
      }
      if (p < 1) {
        raf = requestAnimationFrame(tick);
        return;
      }
      intro.done = true;
      if (!streamingRef.current) {
        // 动画结束时整轮已结束：把 intro 期间新到的尾巴对齐
        const t = targetRef.current;
        shownRef.current = t;
        pacingRef.current = createPacing(t, t.length);
        setShown(t);
      } else {
        // 仍在流式：intro 没来得及揭示的尾巴交给到达队列接着平滑吐
        const curLen = shownRef.current.length;
        pacingRef.current = createPacing(targetRef.current.slice(0, curLen), curLen);
      }
      setIntroRunning(false);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, []);

  /**
   * 收尾 effect 必须是 layout effect（2026-12-19）：
   * `streaming` 翻假的那一帧 `settling` 还是旧值 false，若用普通 useEffect，
   * 渲染返回 `revealing=false` 会把全文一次性吐出去，等 effect 跑完再切回收尾
   * 起点 —— 观感是「先整块闪一下全文，再倒回慢慢补」，采样上就是一帧跳几百字
   * 再倒退。layout effect 在绘制前同步 setSettling(true)，这一帧不会上屏。
   */
  useLayoutEffect(() => {
    const wasStreaming = prevStreamingRef.current;
    prevStreamingRef.current = streaming;
    if (streaming) {
      if (settling) setSettling(false);
      return;
    }
    // 首帧整段揭示动画进行中：交给 intro 自己收尾，别用 160ms 追平抹掉动画
    if (introRef.current && !introRef.current.done) return;

    const target = targetRef.current;
    const cur = shownRef.current;
    /** 直接对齐：目标被整体替换 / 变短 / 不是前缀时，追旧前缀没有意义 */
    const align = () => {
      shownRef.current = target;
      pacingRef.current = createPacing(target, target.length);
      setShown(target);
      setSettling(false);
    };
    // 用户主动停止：不再继续吐字（也不播 160ms 收尾），直接对齐
    if (stoppedRef.current) {
      align();
      return;
    }
    if (target.length <= cur.length || !target.startsWith(cur)) {
      align();
      return;
    }
    // 不是「刚流完」的文本变化（如非流式消息被替换、重新生成）：不重放
    if (!wasStreaming) {
      align();
      return;
    }

    // 收尾追赶：固定时长线性，保证「话一定说完」且不在一帧内补完
    const startLen = cur.length;
    const budget = target.length - startLen;
    const startedAt = performance.now();
    // 2026-12-19：大尾巴按字数放宽（上限 SMOOTH_SETTLE_MAX_MS），小尾巴仍 160ms
    const settleMs = Math.min(
      SMOOTH_SETTLE_MAX_MS,
      Math.max(SMOOTH_SETTLE_MS, budget * 2)
    );
    pacingRef.current = createPacing(target.slice(0, startLen), startLen);
    let raf = 0;
    setSettling(true);
    const tick = (now: number) => {
      // rAF 的 now 是帧起点，可能略早于 layout effect 里取的 startedAt（实测 p=-0.02）；
      // 不钳到 0 会让 ceil(budget*p) 为负、cut 落到 startLen 之前，正文先清空再长出来。
      const p = Math.min(1, Math.max(0, (now - startedAt) / settleMs));
      const cut = graphemeBoundary(target, Math.min(target.length, startLen + Math.ceil(budget * p)));
      const next = target.slice(0, cut);
      if (next !== shownRef.current) {
        shownRef.current = next;
        setShown(next);
      }
      if (p < 1) {
        raf = requestAnimationFrame(tick);
      } else {
        shownRef.current = target;
        pacingRef.current = createPacing(target, target.length);
        setSettling(false);
      }
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [text, streaming]);

  useEffect(() => {
    if (!streaming) return;
    holdSinceRef.current = null;
    bypassSyntaxRef.current = false;
    let raf = 0;
    const tick = (now: number) => {
      raf = requestAnimationFrame(tick);
      // 首帧整段揭示动画进行中：由 intro 动画独占揭示，常规循环让位
      if (introRef.current && !introRef.current.done) return;
      // 有按键 / 点击在排队：这一帧让路（下一帧接着走，deadline 不会丢）
      if (inputPending()) return;
      const target = targetRef.current;
      const cur = shownRef.current;
      // 目标被整体替换：旧前缀已经不是新文本的前缀，追它没有意义
      if (!target.startsWith(cur)) {
        shownRef.current = target;
        pacingRef.current = createPacing(target, target.length);
        setShown(target);
        return;
      }
      if (cur.length >= target.length) return;

      /**
       * 到达时间戳揭示：把新到的文本登记成批次，按「到达后 REVEAL_SPREAD_MS
       * 线性展开」推进游标。没有新批次时游标不动，等 deadline 到了再走。
       */
      let pacing = pacingRef.current;
      if (pacing.source !== target) {
        pacing = target.startsWith(pacing.source)
          ? arriveText(pacing, target, now)
          : createPacing(target.slice(0, cur.length), cur.length);
        if (pacing.source !== target) pacing = arriveText(pacing, target, now);
        pacingRef.current = pacing;
      }
      const advanced = advancePacing(pacing, now, REVEAL_SPREAD_MS);
      if (advanced !== pacing) {
        pacing = advanced;
        pacingRef.current = advanced;
      }
      let next = Math.max(pacing.shown, cur.length);
      if (next <= cur.length) {
        // 批次还在途中：等下一帧；批次已空却仍有积压（异常路径）：用每帧估算器兜底
        if (pacing.arrivals.length > 0 || cur.length >= target.length) return;
        // 异常路径（没有登记批次却仍有积压）：每帧推进积压的 1/8，不做「跳到最后」
        next = Math.min(
          target.length,
          cur.length + Math.max(1, Math.ceil((target.length - cur.length) / 8))
        );
      }

      /**
       * A5：语法感知的延迟揭示。
       *
       * 揭示位置落在未闭合的 `**` / `__` / 反引号 / `[` / 代码围栏里时，
       * 先停在结构起点，等它闭合再一次性放出来 —— 半截语法会让 Cherry 先
       * 按字面量排版、闭合后再跳成粗体/代码块。
       *
       * 兜底：最多等 {@link SYNTAX_HOLD_MS}。超时后放行（宁可露半截），
       * 并保持放行到该结构闭合为止，避免「等 400ms → 放一帧 → 又卡住」
       * 的抽搐。
       */
      const safe = syntaxSafeLength(target, next);
      if (safe >= next) {
        holdSinceRef.current = null;
        bypassSyntaxRef.current = false;
      } else if (bypassSyntaxRef.current) {
        // 已超时放行：继续揭示，等结构闭合后自动恢复保护
      } else {
        if (holdSinceRef.current == null) holdSinceRef.current = now;
        if (now - holdSinceRef.current >= SYNTAX_HOLD_MS) {
          bypassSyntaxRef.current = true;
        } else {
          next = Math.max(cur.length, safe);
        }
      }
      if (next <= cur.length) return;
      // 2026-12-19：字素簇边界（代理对 / 组合字符 / ZWJ / 国旗）—— 不切半个 emoji
      next = graphemeBoundary(target, next);
      if (next <= cur.length) return;
      const nextText = target.slice(0, next);
      shownRef.current = nextText;
      pacingRef.current = { ...pacing, shown: next };
      setShown(nextText);
      // A210：首字真正出现在屏幕上的那一刻上报一次揭示延迟。
      // 只报一次，由 runTiming 的 takeReveal() 在 run_end 时配对取走。
      if (
        !revealReportedRef.current &&
        firstTargetAtRef.current !== null &&
        shownRef.current.length > 0
      ) {
        revealReportedRef.current = true;
        noteReveal(Date.now() - firstTargetAtRef.current);
      }
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [streaming]);

  const revealing = streaming || settling || introRunning;
  // 只在前缀关系成立时才用 shown —— 目标变短的那一帧立刻回到全文
  return {
    shown: revealing && text.startsWith(shown) ? shown : text,
    settling,
    revealing,
  };
}
