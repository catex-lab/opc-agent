import { forwardRef, type ButtonHTMLAttributes } from 'react';

/**
 * 全站按钮（DESIGN-SYSTEM.md §4 控件清单）。
 *
 * 三档语义：
 *   · `primary`   —— 实心强调色，同一屏最多出现 1 个；
 *   · `secondary` —— 描边档，默认值；
 *   · `ghost`     —— 无底无框，用于刷新 / 移除 / 图标操作，替代裸下划线链接。
 *
 * 几何全部收在 `.ui-btn`（`src/ui-kit.css`）：32px 高、8px 圆角、13px 字、
 * 图标与文字之间强制 6px（`--ui-gap-tight`，即 `gap-1.5`），业务页不再写
 * 内联尺寸。
 *
 * 与旧 `TcButton`（TDesign 包装）并存：业务页迁移前互不影响，迁移时
 * 按「待替换旧组件清单」逐个替换即可。
 */
export type ButtonVariant = 'primary' | 'secondary' | 'ghost';

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  /** 按钮档位，默认 `secondary` */
  variant?: ButtonVariant;
}

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { variant = 'secondary', type = 'button', className, ...rest },
  ref
) {
  return (
    <button
      ref={ref}
      type={type}
      data-ui-button={variant}
      className={['ui-btn', `ui-btn-${variant}`, className].filter(Boolean).join(' ')}
      {...rest}
    />
  );
});
