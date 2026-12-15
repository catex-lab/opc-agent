/**
 * 正文的「块级增量渲染」切分器（纯函数）。
 *
 * ## 为什么需要它
 *
 * 正文渲染走 TDesign 的 ChatMarkdown（Cherry 在 shadow DOM 里）：每次 `content`
 * 变化都会把**整段**文本重新解析、整棵 DOM 重写。流式时前缀每个字都在变，
 * 于是「回答越长、每帧越慢」—— 一条 3000 字的回答到后半段，每个揭示步都要
 * 重解析整篇。
 *
 * 但流式正文的真相是：**只有最后一块在长**，前面的段落/代码块早就定型了。
 * 这里把已揭示的文本按「顶层块」切成 `head`（已定型前缀）+ `tail`（正在增长的
 * 末块），调用方各用一个 ChatMarkdown 实例：`head` 的内容只在跨过块边界时变，
 * 用 memo 挡住重渲染；每帧真正重渲染的只有 `tail` 那一小块。
 *
 * ## 为什么保守到近乎笨拙
 *
 * 切错块边界比不切更糟（列表被劈成两个、表格被拆散、引用定义找不到目标）。
 * 所以只在**空行之后、且新块确定不能续写上一块**时下刀：
 *
 *   · 新块是标题 / 代码围栏 / 分隔线 → 任何上一块都已结束，切；
 *   · 上一块是普通段落 / 标题 / 围栏 / 分隔线，新块是普通段落 → 切；
 *   · 上一块是列表 / 引用 / 表格，或新块是列表 / 引用 / 表格 / 缩进 / HTML
 *     → 不切（可能仍是同一块，或语法可能跨块）；
 *   · 文本里出现跨块语法（链接引用定义 `[x]: url`、脚注定义 `[^x]: ...`、
 *     顶层 HTML）→ 整段回退成单块，交给 Cherry 整篇解析。
 *
 * 判定全部是行级前缀匹配，不解析完整 markdown，也不猜语义。
 */

/** 切分结果。`split` 为 false 时 `head` 为空、`tail` 为全文（调用方只渲染一个实例） */
export interface MarkdownChunks {
  /** 已定型的顶层块（前缀） */
  head: string;
  /** 仍在增长的末块 */
  tail: string;
  /** 末块在原文中的起始偏移（同一块内保持稳定） */
  tailStart: number;
  /** 是否真的切成了两段 */
  split: boolean;
}

const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})/;
const FENCE_CLOSE_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
const HEADING_RE = /^ {0,3}#{1,6}(?:[ \t]|$)/;
const HR_RE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const LIST_RE = /^ {0,3}(?:[-*+]|\d{1,9}[.)])(?:[ \t]|$)/;
const QUOTE_RE = /^ {0,3}>/;
const TABLE_RE = /^ {0,3}\|/;
const INDENT_RE = /^(?: {4}|\t)/;
const HTML_RE = /^ {0,3}</;
/** 链接引用定义 `[label]: url` 与脚注定义 `[^id]: ...` 会被别处的块引用，不能拆开渲染 */
const REF_DEF_RE = /^ {0,3}\[(?!\^)[^\]]+\]:[ \t]*\S/;
const FOOTNOTE_DEF_RE = /^ {0,3}\[\^[^\]]+\]:/;

type LineKind =
  | 'blank'
  | 'fence'
  | 'heading'
  | 'hr'
  | 'list'
  | 'quote'
  | 'table'
  | 'html'
  | 'indent'
  | 'text';

function classify(raw: string): LineKind {
  const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
  if (line.trim() === '') return 'blank';
  if (FENCE_OPEN_RE.test(line)) return 'fence';
  if (HEADING_RE.test(line)) return 'heading';
  if (HR_RE.test(line)) return 'hr';
  if (QUOTE_RE.test(line)) return 'quote';
  if (TABLE_RE.test(line)) return 'table';
  if (HTML_RE.test(line)) return 'html';
  if (INDENT_RE.test(line)) return 'indent';
  if (LIST_RE.test(line)) return 'list';
  return 'text';
}

function isFenceClose(raw: string, ch: string, len: number): boolean {
  const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
  const m = FENCE_CLOSE_RE.exec(line);
  return !!m && m[1]![0] === ch && m[1]!.length >= len;
}

/** 空行之后，新块与上一块之间能否下刀 */
function canCutAfter(prev: LineKind, next: LineKind): boolean {
  // 标题 / 围栏 / 分隔线永远是新块的开头，上一块必然已结束
  if (next === 'heading' || next === 'fence' || next === 'hr') return true;
  // 列表 / 引用 / 表格 / 缩进 / HTML 都可能是上一块（松散列表、多段引用）的延续
  if (next !== 'text') return false;
  return prev === 'text' || prev === 'heading' || prev === 'fence' || prev === 'hr';
}

function whole(text: string): MarkdownChunks {
  return { head: '', tail: text, tailStart: 0, split: false };
}

/**
 * 把已揭示的正文切成「已定型前缀 + 增长中的末块」。
 *
 * 只在最后一个安全边界处切一刀（head 取全部已定型块，tail 只留最后一块）；
 * 找不到安全边界 / 遇到跨块语法时返回 `split: false`（调用方按整段渲染）。
 */
export function splitMarkdownChunks(text: string): MarkdownChunks {
  if (!text) return whole(text);

  let fence: { ch: string; len: number } | null = null;
  let prevKind: LineKind | null = null;
  let sawContent = false;
  let pendingBlank = false;
  let boundary = -1;

  let lineStart = 0;
  for (let i = 0; i <= text.length; i++) {
    if (i < text.length && text[i] !== '\n') continue;
    const line = text.slice(lineStart, i);
    const at = lineStart;
    lineStart = i + 1;

    if (fence) {
      if (isFenceClose(line, fence.ch, fence.len)) {
        fence = null;
        prevKind = 'fence';
      }
      continue;
    }

    const kind = classify(line);
    if (kind === 'blank') {
      if (sawContent) pendingBlank = true;
      continue;
    }
    if (kind === 'fence') {
      const m = FENCE_OPEN_RE.exec(line);
      if (m) fence = { ch: m[1]![0]!, len: m[1]!.length };
    }
    // 跨块语法：整段回退，交给 Cherry 整篇解析
    if (kind === 'html' || REF_DEF_RE.test(line) || FOOTNOTE_DEF_RE.test(line)) {
      return whole(text);
    }
    if (pendingBlank && prevKind && canCutAfter(prevKind, kind)) {
      boundary = at;
    }
    pendingBlank = false;
    sawContent = true;
    prevKind = kind;
  }

  if (boundary <= 0 || boundary >= text.length) return whole(text);
  const head = text.slice(0, boundary);
  const tail = text.slice(boundary);
  if (!head.trim() || !tail.trim()) return whole(text);
  return { head, tail, tailStart: boundary, split: true };
}
