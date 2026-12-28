import type { CSSProperties, ReactNode } from 'react';

/**
 * 列表头像 / 图标底盘（DESIGN-SYSTEM.md §4 控件清单）。
 *
 * 统一 28–32px、8px 圆角方形、暗底 `--ui-bg-hover` + 1px `--ui-border-subtle`；
 * 不再用纯白大圆饼，也不放系统彩色 Emoji 当预设头像。
 */
export interface IconBoxProps {
  children: ReactNode;
  /** 28（默认）或 32 */
  size?: 28 | 32;
  className?: string;
  title?: string;
  style?: CSSProperties;
  'aria-hidden'?: boolean;
}

export function IconBox({
  children,
  size = 28,
  className,
  title,
  style,
  'aria-hidden': ariaHidden,
}: IconBoxProps) {
  return (
    <span
      data-ui-icon-box
      data-icon-box-size={size}
      className={['ui-icon-box', className].filter(Boolean).join(' ')}
      style={{ '--ui-icon-box-size': `${size}px`, ...style } as CSSProperties}
      data-tip={title}
      aria-hidden={ariaHidden}
    >
      {children}
    </span>
  );
}
