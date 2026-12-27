/**
 * 全站统一文字提示（Tooltip）接管层。
 *
 * 背景：HTML 原生 `title` 属性触发的是 Chromium / Electron 绘制的系统提示，
 * 方形硬边 + 亮描边，不受 CSS 令牌控制，深浅主题下观感都与设计系统脱节。
 * 这里在指针进入带 `title` 的元素时临时把文案转存到 `data-opc-tip-title`
 * 并摘掉 `title`（抑制系统提示），由本组件按 `--tc-tooltip-*` 令牌渲染唯一浮层；
 * 指针离开时把 `title` 原样还回去，因此既有代码与依赖 `[title]` 选择器的
 * 测试、无障碍 `aria-label` 都不受影响。
 *
 * 样式与 TDesign `<Tooltip>`、图谱节点提示共用同一套 `--tc-tooltip-*` 令牌。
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

function estimateWidth(text: string): number {
  let width = 0;
  for (const ch of text) width += ch.charCodeAt(0) > 255 ? 12 : 7;
  return Math.min(240, Math.max(48, width + 24));
}

function suppressNativeTitle(el: Element): string | null {
  const saved = el.getAttribute('title');
  if (saved === null || saved.trim() === '') return null;
  el.setAttribute('data-opc-tip-title', saved);
  el.removeAttribute('title');
  return saved.trim();
}

function restoreNativeTitle(el: Element | null): void {
  if (!el) return;
  const saved = el.getAttribute('data-opc-tip-title');
  if (saved !== null) {
    el.setAttribute('title', saved);
    el.removeAttribute('data-opc-tip-title');
  }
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

    const clearTimer = () => {
      if (timer !== null) {
        window.clearTimeout(timer);
        timer = null;
      }
    };

    const hide = () => {
      clearTimer();
      restoreNativeTitle(hovered);
      hovered = null;
      setTip(null);
    };

    const onPointerOver = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      const el = target.closest('[title], [data-opc-tip-title]');
      if (!el || el === hovered) return;
      hide();
      const text = suppressNativeTitle(el) ?? el.getAttribute('data-opc-tip-title')?.trim();
      if (!text) {
        restoreNativeTitle(el);
        return;
      }
      hovered = el;
      clearTimer();
      timer = window.setTimeout(() => {
        if (hovered !== el || hasRichTooltip()) return;
        setTip(placeTooltip(el, text));
      }, SHOW_DELAY_MS);
    };

    const onPointerOut = (event: PointerEvent) => {
      if (!hovered) return;
      const related = event.relatedTarget;
      if (related instanceof Node && hovered.contains(related)) return;
      hide();
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') hide();
    };

    // React 重渲染若把 title 写回来，继续压住系统提示（不会重复显示）
    const observer = new MutationObserver(records => {
      if (!hovered) return;
      for (const record of records) {
        if (record.target === hovered && hovered.getAttribute('title')) {
          suppressNativeTitle(hovered);
        }
      }
    });
    observer.observe(document.body, {
      attributes: true,
      attributeFilter: ['title'],
      subtree: true,
    });

    document.addEventListener('pointerover', onPointerOver, true);
    document.addEventListener('pointerout', onPointerOut, true);
    document.addEventListener('pointerdown', hide, true);
    document.addEventListener('scroll', hide, true);
    document.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('blur', hide);

    return () => {
      observer.disconnect();
      document.removeEventListener('pointerover', onPointerOver, true);
      document.removeEventListener('pointerout', onPointerOut, true);
      document.removeEventListener('pointerdown', hide, true);
      document.removeEventListener('scroll', hide, true);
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
