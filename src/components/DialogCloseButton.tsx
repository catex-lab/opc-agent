import { X } from 'lucide-react';

/**
 * 所有弹窗共用的右上角关闭键（2026-12-05）。
 *
 * 此前两条路并存：设置弹窗是自定义 `<button>` + transform 硬挪到
 * 距顶 11 / 距右 16，TDesign Dialog 则用组件默认关闭键（更靠里），
 * 而且只有前者有 `data-dialog-close` 锚点 —— 闸门照不到后者。
 *
 * 这里把「锚点 + 几何 + 图标 + 令牌」收成一份：
 *   · 锚点 `data-dialog-close`：`verify-a124` 据此量落点；
 *   · 几何写在 `index.css` 的 `.tc-dialog-close`，值取 `--space-3/4`；
 *   · 只负责视觉与锚点，关闭动作仍由调用方给（谁打开谁负责关）。
 */
export interface DialogCloseButtonProps {
  onClick: () => void;
  label?: string;
  className?: string;
}

export function DialogCloseButton({ onClick, label = '关闭', className = '' }: DialogCloseButtonProps) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={label}
      data-tip={label}
      data-dialog-close
      className={`tc-dialog-close ${className}`.trim()}
    >
      <X size={16} aria-hidden="true" />
    </button>
  );
}
