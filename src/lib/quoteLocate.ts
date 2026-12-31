/**
 * 引用原文的定位与持续高亮（2026-12-31）。
 *
 * 输入区点击引文条、发送后点击气泡里的引用头都走这一处，保证「点哪都能跳回
 * 原文并高亮」行为一致。高亮是持续的，下一次定位 / 发送 / 切会话 / 取消引用时清掉。
 */
const HIT_CLASS = 'tc-quote-hit';
let highlighted: HTMLElement | null = null;

export function clearQuoteHighlight(): void {
  highlighted?.classList.remove(HIT_CLASS);
  highlighted = null;
}

export function locateQuoteMessage(messageId: string): boolean {
  clearQuoteHighlight();
  const el = document.querySelector<HTMLElement>(
    `[data-message-id="${CSS.escape(messageId)}"]`
  );
  if (!el) return false;
  el.classList.add(HIT_CLASS);
  highlighted = el;
  el.scrollIntoView({ block: 'center', behavior: 'smooth' });
  return true;
}
