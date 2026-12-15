import { useEffect, useRef } from 'react';

const FOCUSABLE = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(',');

interface ModalA11yOptions {
  /** 弹窗是否打开。false 时不挂任何监听、不做焦点操作。 */
  open: boolean;
  /** Esc 与遮罩关闭共用的关闭回调。 */
  onClose: () => void;
  /**
   * 首焦点要落到的元素选择器（可选）。不传时取 dialog 内第一个可聚焦元素，
   * 再不济就把焦点落在 dialog 容器本身（role=dialog + tabIndex=-1 可程序聚焦）。
   */
  initialFocus?: string;
}

/**
 * 弹窗可访问性：Esc 关闭 + 首焦点 + Tab 环绕 + 焦点归还。
 *
 * ## 为什么单独抽出来
 *
 * 批次 4.5 之前，8 个 `role="dialog"` 弹窗里只有个别写了 Esc，且写法各异
 * （有的监听 document、有的没有首焦点、有的关闭后焦点回不到触发按钮）。
 * 键盘用户被卡在弹窗里出不来，屏幕阅读器也读不到焦点变化。把四件事收敛到
 * 一个 hook，8 个弹窗一行接入，之后新增弹窗不会再漏。
 *
 * ## 约束
 *
 * - 只在 `open === true` 期间生效；关闭时**无条件**移除监听并归还焦点，
 *   不依赖组件是否卸载（有些弹窗靠 open 条件渲染，关闭即卸载，此时
 *   cleanup 里归还焦点仍能落到上一次保存的触发元素）。
 * - Tab 环绕只在焦点**确切落在 dialog 内**时才拦截边界；焦点被 TDesign
 *   组件弹层（下拉/日期面板）带到 body 时不强行拉回，避免打断它们。
 * - 焦点归还要落到「打开前正在聚焦的元素」（通常是触发按钮）；若该元素
 *   已不在文档里（例如列表刚被刷新），则安静跳过，不抛错。
 */
export function useModalA11y<T extends HTMLElement = HTMLDivElement>({
  open,
  onClose,
  initialFocus,
}: ModalA11yOptions) {
  const dialogRef = useRef<T>(null);
  // 用 ref 持有最新 onClose，避免回调每次渲染都变导致监听器反复摘挂。
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open) return;

    const previouslyFocused = document.activeElement as HTMLElement | null;
    const dialog = dialogRef.current;

    // 首焦点：指定选择器 > 第一个可聚焦元素 > dialog 容器自身。
    const firstTarget = (initialFocus && dialog?.querySelector<HTMLElement>(initialFocus))
      || dialog?.querySelector<HTMLElement>(FOCUSABLE)
      || dialog;
    // rAF 让弹窗 DOM 先完成挂载与布局再聚焦，避免被后续渲染覆盖。
    const raf = requestAnimationFrame(() => firstTarget?.focus());

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        e.preventDefault();
        onCloseRef.current();
        return;
      }
      if (e.key !== 'Tab' || !dialog) return;
      const focusables = Array.from(dialog.querySelectorAll<HTMLElement>(FOCUSABLE))
        .filter(el => el.offsetParent !== null || el === document.activeElement);
      if (focusables.length === 0) {
        // 没有可聚焦子元素时把 Tab 钉在 dialog 容器上，防止焦点跑到背景。
        e.preventDefault();
        dialog.focus();
        return;
      }
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const active = document.activeElement;
      if (e.shiftKey && (active === first || !dialog.contains(active))) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && (active === last || !dialog.contains(active))) {
        e.preventDefault();
        first.focus();
      }
    };

    document.addEventListener('keydown', onKeyDown);
    return () => {
      cancelAnimationFrame(raf);
      document.removeEventListener('keydown', onKeyDown);
      // 焦点归还：只在焦点仍位于本弹窗内时才归回触发元素，避免抢走用户
      // 在别处主动点出的焦点；触发元素已移除时安静跳过。
      if (dialog && dialog.contains(document.activeElement)) {
        previouslyFocused?.focus?.();
      }
    };
  }, [open, initialFocus]);

  return dialogRef;
}
