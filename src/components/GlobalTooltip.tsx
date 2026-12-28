/**
 * 全站统一文字提示（Tooltip）渲染层。
 *
 * ## 为什么不再接管原生 `[title]`（tooltip 根治）
 *
 * 原生 `title` 由 Chromium / Electron / Windows 系统绘制：直角 + 亮描边 +
 * 紧内边距，不受 `--tc-tooltip-*` 令牌控制；更关键的是，一旦渲染进程把提示
 * 文本交给浏览器进程画出，**后续删除 `title` 也撤不回已显示的原生浮层**。
 * 曾用 `pointerover` 临时摘 `title` 来压制，但滚动后指针下的命中目标会变化、
 * React 重渲染又会把 `title` 写回，导致「统一浮层 + 系统原生浮层」同时出现。
 *
 * 根治：需要悬停提示的元素统一写 `data-tip`，DOM 里**不留原生 `title`**；
 * 无障碍名称由 `aria-label` 独立承担。本组件是唯一浮层来源，与 TDesign
 * `<Tooltip>`、图谱节点提示共用同一套 `--tc-tooltip-*` 令牌。
 */
import { useEffect, useState } from 'react';

interface TooltipView {
  text: string;
  x: number;
  y: number;
  placement: 'top' | 'bottom';
}

/** 悬停多久才出提示：太快会在鼠标扫过按钮时频繁闪现 */
const SHOW_DELAY_MS = 320;
const VIEWPORT_PAD = 8;
const TIP_ATTR = 'data-tip';

function estimateWidth(text: string): number {
  let width = 0;
  for (const ch of text) width += ch.charCodeAt(0) > 255 ? 12 : 7;
  return Math.min(240, Math.max(48, width + 24));
}

function tipOf(el: Element | null): string | null {
  const value = el?.getAttribute(TIP_ATTR)?.trim();
  return value ? value : null;
}

/** 已有自绘悬浮卡（如 AgentHoverCard）时不叠第二层文字提示 */
function hasRichTooltip(): boolean {
  return Boolean(document.querySelector('[role="tooltip"]:not(.tc-global-tooltip)'));
}

function placeTooltip(el: Element, text: string): TooltipView {
  const rect = el.getBoundingClientRect();
  const width = estimateWidth(text);
  const spaceBelow = window.innerHeight - rect.bottom;
  const placement: 'top' | 'bottom' =
    spaceBelow >= 56 || rect.top < 56 ? 'bottom' : 'top';
  const x = Math.max(
    VIEWPORT_PAD,
    Math.min(rect.left + rect.width / 2 - width / 2, window.innerWidth - width - VIEWPORT_PAD)
  );
  const y = placement === 'bottom' ? rect.bottom + VIEWPORT_PAD : rect.top - VIEWPORT_PAD;
  return { text, x, y, placement };
}

export function GlobalTooltip() {
  const [tip, setTip] = useState<TooltipView | null>(null);

  useEffect(() => {
    let hovered: Element | null = null;
    let timer: number | null = null;
    const pointer = { x: -1, y: -1 };

    const clearTimer = () => {
      if (timer !== null) {
        window.clearTimeout(timer);
        timer = null;
      }
    };

    const hide = () => {
      clearTimer();
      hovered = null;
      setTip(null);
    };

    const showFor = (el: Element | null) => {
      // 同一目标重复触发（如 scroll 与 pointerover 先后到达）时不要清掉已排队的计时器
      if (!el || el === hovered) return;
      clearTimer();
      hovered = el;
      const text = tipOf(el);
      if (!text) {
        hovered = null;
        setTip(null);
        return;
      }
      timer = window.setTimeout(() => {
        if (hovered !== el || hasRichTooltip()) return;
        setTip(placeTooltip(el, text));
      }, SHOW_DELAY_MS);
    };

    const onPointerOver = (event: PointerEvent) => {
      pointer.x = event.clientX;
      pointer.y = event.clientY;
      const target = event.target;
      if (!(target instanceof Element)) return;
      const el = target.closest(`[${TIP_ATTR}]`);
      // 滚动会产生乱序的 pointerout/pointerover；只有命中带 data-tip 的元素才切目标，
      // 不要因为无关元素的滞后事件清掉已经排队的提示。
      if (el) showFor(el);
    };

    const onPointerOut = (event: PointerEvent) => {
      if (!hovered) return;
      const from = event.target;
      // 忽略来自「旧 hovered 元素」的滞后 pointerout（滚动后 hovered 已由 onScroll 更新）
      if (from instanceof Node && from !== hovered && !hovered.contains(from)) return;
      const related = event.relatedTarget;
      if (related instanceof Node && hovered.contains(related)) return;
      hide();
    };

    // 滚动时内容会从静态指针下经过，pointerover 不会重新触发；
    // 按最后一次指针坐标重新命中，避免出现「该出提示却没出」的漏口。
    const onScroll = () => {
      const hit = pointer.x >= 0 ? document.elementFromPoint(pointer.x, pointer.y) : null;
      showFor(hit instanceof Element ? hit.closest(`[${TIP_ATTR}]`) : null);
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') hide();
    };

    document.addEventListener('pointerover', onPointerOver, true);
    document.addEventListener('pointerout', onPointerOut, true);
    document.addEventListener('pointerdown', hide, true);
    document.addEventListener('scroll', onScroll, true);
    document.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('blur', hide);

    return () => {
      document.removeEventListener('pointerover', onPointerOver, true);
      document.removeEventListener('pointerout', onPointerOut, true);
      document.removeEventListener('pointerdown', hide, true);
      document.removeEventListener('scroll', onScroll, true);
      document.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('blur', hide);
      hide();
    };
  }, []);

  if (!tip) return null;
  return (
    <div
      className="tc-global-tooltip"
      data-global-tooltip
      role="tooltip"
      style={{
        left: tip.x,
        top: tip.y,
        transform: tip.placement === 'top' ? 'translateY(-100%)' : undefined,
      }}
    >
      {tip.text}
    </div>
  );
}
