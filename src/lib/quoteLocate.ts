/**
 * 引用原文的定位与持续高亮（2026-12-31 三级降级版）。
 *
 * 输入区引文条、发送后气泡里的引用胶囊都走这一处，保证「点哪都能跳回原文并高亮」
 * 行为一致。旧版只给整条 `[data-message-id]` 容器套一层描边（用户反馈「引一句却
 * 圈出整条会话、边框尖锐」）；现在按「命中句 → 段落 → 气泡正文」三级降级：
 *
 *   L1 精确命中：在消息正文文本节点里找 quote.text（折叠空白后完整子串），命中
 *                的文本范围包 `<mark class="tc-quote-mark">`，只亮这一句。
 *   L2 段落降级：精确失败时去标点取首 12 字模糊匹配，命中点最近的块级祖先
 *                （p / li / blockquote / pre / td）加 `.tc-quote-block`。
 *   L3 正文降级：仍找不到（消息被编辑 / 截断 / 重新生成）只给气泡正文容器加
 *                `.tc-quote-msg`，不画外框、不含头部与操作栏。
 *
 * 助手正文渲染在 `t-chat-md-content` 的 open shadow root 里：文档样式穿不过 shadow
 * 边界，所以遍历要递归穿透 shadow root，并在碰到的 shadow root 里注入一份同款
 * 样式（`style[data-tc-quote-style]`，与 index.css 中的规则保持一致）。
 *
 * 高亮持续到下一次定位 / 发送 / 切会话 / 取消引用时由 clearQuoteHighlight() 清掉。
 */

type Tier = 'exact' | 'block' | 'message';

interface Entry {
  /** 文本节点；null 表示容器之间的分隔哨兵（只占一个归一空格，不落 DOM） */
  node: Text | null;
  /** 该文本节点所属的树（Document 或 ShadowRoot），决定要不要注入 shadow 样式 */
  root: Node;
  text: string;
}

interface Pos {
  entry: number;
  offset: number;
}

const TIER_ATTR = 'data-quote-locate-tier';
const MARK_CLASS = 'tc-quote-mark';
const BLOCK_CLASS = 'tc-quote-block';
const MSG_CLASS = 'tc-quote-msg';
const PULSE_CLASS = 'is-pulse';
const SHADOW_STYLE_ATTR = 'data-tc-quote-style';
const BLOCK_SELECTOR = 'p, li, blockquote, pre, td';
const SKIP_TAGS = new Set(['STYLE', 'SCRIPT', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'TEXTAREA']);
const PULSE_MS = 1200;

/**
 * shadow root 内的高亮样式。与 index.css 里的 `.tc-quote-mark` / `.tc-quote-block`
 * 规则同值（shadow 边界外由 index.css 管，边界内只能注入）。
 */
const SHADOW_CSS = `
mark.tc-quote-mark {
  background-color: color-mix(in srgb, var(--td-brand-color) 20%, transparent);
  color: inherit;
  border-radius: 4px;
  padding: 1px 2px;
  margin: 0 -1px;
  -webkit-box-decoration-break: clone;
  box-decoration-break: clone;
  box-shadow: 0 0 0 1px color-mix(in srgb, var(--td-brand-color) 11%, transparent);
}
mark.tc-quote-mark.is-pulse { animation: tc-quote-mark-pulse 1.1s ease-out 1; }
@keyframes tc-quote-mark-pulse {
  0% {
    background-color: color-mix(in srgb, var(--td-brand-color) 34%, transparent);
    box-shadow: 0 0 0 3px color-mix(in srgb, var(--td-brand-color) 34%, transparent);
  }
  100% {
    background-color: color-mix(in srgb, var(--td-brand-color) 20%, transparent);
    box-shadow: 0 0 0 1px color-mix(in srgb, var(--td-brand-color) 11%, transparent);
  }
}
.tc-quote-block {
  background-color: color-mix(in srgb, var(--td-brand-color) 8%, transparent);
  box-shadow: inset 2px 0 0 color-mix(in srgb, var(--td-brand-color) 60%, transparent);
  border-radius: 8px;
  padding: 4px 10px 4px 12px;
  margin: -4px -10px -4px -12px;
}
.tc-quote-block.is-pulse { animation: tc-quote-block-pulse 1.1s ease-out 1; }
@keyframes tc-quote-block-pulse {
  0% { background-color: color-mix(in srgb, var(--td-brand-color) 22%, transparent); }
  100% { background-color: color-mix(in srgb, var(--td-brand-color) 8%, transparent); }
}
@media (prefers-reduced-motion: reduce) {
  mark.tc-quote-mark.is-pulse, .tc-quote-block.is-pulse { animation: none; }
}
`;

let activeRoot: HTMLElement | null = null;
let marks: HTMLElement[] = [];
let blocks: HTMLElement[] = [];
let msgs: HTMLElement[] = [];
let shadowStyles: HTMLStyleElement[] = [];
let pulseTimer: number | null = null;

/** 清掉上一次定位留下的全部痕迹：解包 mark、摘类、移除注入样式、复位呼吸定时器 */
export function clearQuoteHighlight(): void {
  if (pulseTimer !== null) {
    window.clearTimeout(pulseTimer);
    pulseTimer = null;
  }
  const parents = new Set<Node>();
  for (const mark of marks) {
    if (!mark.isConnected) continue;
    const parent = mark.parentNode;
    if (!parent) continue;
    while (mark.firstChild) parent.insertBefore(mark.firstChild, mark);
    parent.removeChild(mark);
    parents.add(parent);
  }
  parents.forEach(parent => parent.normalize());
  for (const el of blocks) el.classList.remove(BLOCK_CLASS, PULSE_CLASS);
  for (const el of msgs) el.classList.remove(MSG_CLASS, PULSE_CLASS);
  for (const style of shadowStyles) style.remove();
  if (activeRoot) {
    activeRoot.removeAttribute(TIER_ATTR);
    activeRoot = null;
  }
  marks = [];
  blocks = [];
  msgs = [];
  shadowStyles = [];
}

function ensureShadowStyle(root: ShadowRoot): void {
  if (root.querySelector(`style[${SHADOW_STYLE_ATTR}]`)) return;
  const style = document.createElement('style');
  style.setAttribute(SHADOW_STYLE_ATTR, '');
  style.textContent = SHADOW_CSS;
  root.appendChild(style);
  shadowStyles.push(style);
}

function ensureStyleFor(el: Element): void {
  const root = el.getRootNode();
  if (root instanceof ShadowRoot) ensureShadowStyle(root);
}

/** 递归收集文本节点；遇到带 open shadow root 的宿主就钻进去（正文在 shadow 里） */
function collectEntries(root: Node, treeRoot: Node, entries: Entry[]): void {
  const children = root.childNodes;
  for (let i = 0; i < children.length; i++) {
    const child = children[i];
    if (child.nodeType === Node.TEXT_NODE) {
      const text = (child as Text).data;
      if (text) entries.push({ node: child as Text, root: treeRoot, text });
      continue;
    }
    if (child.nodeType !== Node.ELEMENT_NODE) continue;
    const el = child as Element;
    if (SKIP_TAGS.has(el.tagName)) continue;
    if (el.getAttribute('aria-hidden') === 'true') continue;
    const shadow = (el as HTMLElement).shadowRoot;
    if (shadow) {
      collectEntries(shadow, shadow, entries);
      continue;
    }
    collectEntries(el, treeRoot, entries);
  }
}

interface NormIndex {
  text: string;
  /** 归一字符串每个字符对应的原始位置；分隔哨兵 / 折叠掉的空白为 null */
  map: (Pos | null)[];
  entries: Entry[];
}

function isSpaceChar(ch: string): boolean {
  return /\s/.test(ch) || ch === '\u200b' || ch === '\ufeff';
}

/** 折叠连续空白（含跨节点）成单个空格，并保留回原始文本节点的映射 */
function buildNorm(entries: Entry[]): NormIndex {
  let text = '';
  const map: (Pos | null)[] = [];
  let lastWasSpace = false;
  for (let e = 0; e < entries.length; e++) {
    const entry = entries[e];
    if (entry.node === null) {
      if (!lastWasSpace && text.length > 0) {
        text += ' ';
        map.push(null);
        lastWasSpace = true;
      }
      continue;
    }
    const s = entry.text;
    for (let o = 0; o < s.length; o++) {
      const ch = s[o];
      if (isSpaceChar(ch)) {
        if (lastWasSpace) continue;
        text += ' ';
        map.push({ entry: e, offset: o });
        lastWasSpace = true;
        continue;
      }
      text += ch;
      map.push({ entry: e, offset: o });
      lastWasSpace = false;
    }
  }
  return { text, map, entries };
}

function normalizeNeedle(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}

function findExact(norm: NormIndex, needle: string): { from: number; to: number } | null {
  if (!needle) return null;
  const idx = norm.text.indexOf(needle);
  if (idx >= 0) return { from: idx, to: idx + needle.length };
  // 大小写差异（英文引用被改写大小写）再试一次；长度不变才映射得回去
  const lowerText = norm.text.toLowerCase();
  const lowerNeedle = needle.toLowerCase();
  if (lowerText.length !== norm.text.length) return null;
  const idx2 = lowerText.indexOf(lowerNeedle);
  if (idx2 < 0) return null;
  return { from: idx2, to: idx2 + lowerNeedle.length };
}

function segmentsFromRange(
  norm: NormIndex,
  from: number,
  to: number
): { entry: number; from: number; to: number }[] {
  const byEntry = new Map<number, { from: number; to: number }>();
  for (let i = from; i < to; i++) {
    const pos = norm.map[i];
    if (!pos) continue;
    const cur = byEntry.get(pos.entry);
    if (!cur) byEntry.set(pos.entry, { from: pos.offset, to: pos.offset + 1 });
    else if (pos.offset + 1 > cur.to) cur.to = pos.offset + 1;
  }
  return Array.from(byEntry.entries()).map(([entry, range]) => ({
    entry,
    from: range.from,
    to: range.to,
  }));
}

/** 把命中区间包成 <mark>；同一节点内从后往前切，避免前面的 splitText 让后面的偏移失效 */
function wrapSegments(
  norm: NormIndex,
  segs: { entry: number; from: number; to: number }[]
): void {
  const byEntry = new Map<number, { from: number; to: number }[]>();
  for (const seg of segs) {
    const list = byEntry.get(seg.entry);
    if (list) list.push(seg);
    else byEntry.set(seg.entry, [seg]);
  }
  for (const [entryIdx, list] of byEntry) {
    const entry = norm.entries[entryIdx];
    const node = entry.node;
    if (!node || !node.isConnected) continue;
    if (entry.root instanceof ShadowRoot) ensureShadowStyle(entry.root);
    const doc = node.ownerDocument ?? document;
    list.sort((a, b) => b.from - a.from);
    for (const seg of list) {
      const start = Math.max(0, seg.from);
      const end = Math.min(seg.to, node.length);
      if (start >= end) continue;
      let target: Text = node;
      if (end < target.length) target.splitText(end);
      if (start > 0) target = target.splitText(start);
      const parent = target.parentNode;
      if (!parent) continue;
      const mark = doc.createElement('mark');
      mark.className = `${MARK_CLASS} ${PULSE_CLASS}`;
      parent.insertBefore(mark, target);
      mark.appendChild(target);
      marks.push(mark);
    }
  }
}

/** 模糊匹配：去标点与空白后取引用前 12 字，找命中点 */
function findFuzzyPos(norm: NormIndex, needle: string): Pos | null {
  const flatNeedle = needle.replace(/[\s\p{P}\p{S}]/gu, '').toLowerCase().slice(0, 12);
  if (flatNeedle.length < 2) return null;
  let flat = '';
  const flatMap: number[] = [];
  const strip = /[\s\p{P}\p{S}]/u;
  for (let i = 0; i < norm.text.length; i++) {
    const ch = norm.text[i];
    if (strip.test(ch)) continue;
    flat += ch;
    flatMap.push(i);
  }
  const idx = flat.toLowerCase().indexOf(flatNeedle);
  if (idx < 0) return null;
  const normIdx = flatMap[idx];
  return norm.map[normIdx] ?? null;
}

function applyBlock(norm: NormIndex, pos: Pos): HTMLElement | null {
  const entry = norm.entries[pos.entry];
  const node = entry?.node;
  if (!node) return null;
  const el = node.parentElement;
  if (!el) return null;
  const block = el.closest<HTMLElement>(BLOCK_SELECTOR);
  if (!block) return null;
  ensureStyleFor(block);
  block.classList.add(BLOCK_CLASS, PULSE_CLASS);
  blocks.push(block);
  return block;
}

/** L3：只染气泡正文容器（用户 = .tc-user-msg-body；助手 = 各段 .tc-bubble-assistant） */
function applyMessageFallback(msgEl: HTMLElement, isUser: boolean): HTMLElement[] {
  const selector = isUser ? '.tc-user-msg-body' : '.tc-bubble-assistant';
  const targets = Array.from(msgEl.querySelectorAll<HTMLElement>(selector));
  for (const target of targets) {
    target.classList.add(MSG_CLASS, PULSE_CLASS);
    msgs.push(target);
  }
  return targets;
}

function messageBodyRoots(msgEl: HTMLElement, isUser: boolean): HTMLElement[] {
  if (isUser) {
    const body = msgEl.querySelector<HTMLElement>('.tc-user-msg-body');
    return body ? [body] : [];
  }
  return Array.from(msgEl.querySelectorAll<HTMLElement>('.tc-bubble-assistant'));
}

/**
 * 定位某条消息里被引用的原文并高亮。
 * @param messageId 引用来源消息 id
 * @param quoteText 引用原文（缺省时直接走 L3 正文降级）
 * @returns 是否在消息里落下高亮（找不到消息或正文容器时 false）
 */
export function locateQuoteMessage(messageId: string, quoteText?: string): boolean {
  clearQuoteHighlight();
  const msgEl = document.querySelector<HTMLElement>(
    `[data-message-id="${CSS.escape(messageId)}"]`
  );
  if (!msgEl) return false;

  const isUser = !!msgEl.querySelector('.tc-bubble-user');
  const bodyRoots = messageBodyRoots(msgEl, isUser);
  const roots = bodyRoots.length ? bodyRoots : [msgEl];

  const entries: Entry[] = [];
  roots.forEach((root, i) => {
    if (i > 0) entries.push({ node: null, root, text: '' });
    collectEntries(root, root, entries);
  });
  const norm = buildNorm(entries);

  let tier: Tier | null = null;
  let target: HTMLElement | null = null;

  const needle = normalizeNeedle(quoteText ?? '');
  if (needle) {
    const exact = findExact(norm, needle);
    if (exact) {
      wrapSegments(norm, segmentsFromRange(norm, exact.from, exact.to));
      if (marks.length > 0) {
        tier = 'exact';
        target = marks[0];
      }
    }
    if (!tier) {
      const pos = findFuzzyPos(norm, needle);
      if (pos) {
        const block = applyBlock(norm, pos);
        if (block) {
          tier = 'block';
          target = block;
        }
      }
    }
  }
  if (!tier) {
    const list = applyMessageFallback(msgEl, isUser);
    if (list.length > 0) {
      tier = 'message';
      target = list[0];
    }
  }

  if (!tier) {
    // 连正文容器都没有：至少把这条消息滚到视野中央，不画任何高亮
    msgEl.scrollIntoView({ block: 'center', behavior: 'smooth' });
    return false;
  }

  activeRoot = msgEl;
  msgEl.setAttribute(TIER_ATTR, tier);
  // 呼吸动画只播一次：播完摘掉 is-pulse，静态高亮保留到清除
  pulseTimer = window.setTimeout(() => {
    for (const el of [...marks, ...blocks, ...msgs]) el.classList.remove(PULSE_CLASS);
    pulseTimer = null;
  }, PULSE_MS);

  target?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  return true;
}
