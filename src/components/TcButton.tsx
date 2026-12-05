import { Button, type ButtonProps } from 'tdesign-react';

/**
 * 全站按钮的唯一入口（E 段）。
 *
 * ## 为什么要有它
 *
 * 以前按钮有三套方言：
 *   · `<Button>` 裸用 → TDesign 默认 34/28px，几何由组件库说了算；
 *   · `<Button className="tc-btn-brand">` → 令牌类管 32/15/14，但每个站点
 *     自己记得加类，漏一个就退化成裸尺寸；
 *   · `<button class="tc-btn-*">` → 纯原生，又一种写法。
 *
 * 三套并存 = 全局多个设计标准：改一处几何要全站找一遍，新功能随手写一个
 * 又产生第四套。TcButton 把它们收成**一个入口 + 一套令牌**：
 *
 *   · `intent="primary"`   → theme=primary + tc-btn-brand（主档，实心）
 *   · `intent="secondary"` → variant=outline + tc-btn-secondary（次档）
 *   · `intent="text"`      → variant=text（行内文字档，a124 明确豁免 32）
 *   · `intent="danger"`    → theme=danger（危险语义，颜色携带信息）
 *
 * ## 为什么是「透明包装」
 *
 * 不在 DOM 里加任何额外节点 —— 直接渲染 TDesign 的 `<button class="t-button …">`。
 * a124 闸门按 `button, .t-button` 量真实像素、按 `tc-btn-brand` 认主按钮、
 * 按文本定位动作按钮；一旦包一层 div 或换成自定义标签，这些断言全红。
 * 所以 TcButton **只决定 class 和语义 props，其余一律透传**。
 *
 * ## 尺寸档位（不是「一律 32」）
 *
 * · 默认（不传 size）：走 tc-btn-* 令牌的 32/15/14 —— a124 钉的动作按钮档；
 * · `size="small"`：保留 TDesign 的 24px 档。它站在 `Input size="small"` 旁边、
 *   与输入框同高，硬拉到 32 反而高一头（a124 注释里点名的合理豁免）；
 *   这 18 处是 uiux-tokens [F] 棘轮刻意保留的档，收编写法但不改尺寸。
 *
 * ## 显式覆盖
 *
 * 传了 `theme` / `variant` / `className` 时以调用方为准，组件只补**缺失**的部分。
 * 这样存量按钮可以先原样迁入（保证零视觉回归），再逐批去掉冗余的显式 props。
 */
export type TcButtonIntent = 'primary' | 'secondary' | 'text' | 'danger' | 'default';

export interface TcButtonProps extends ButtonProps {
  /** 按钮意图，决定语义 props 与令牌类。默认 secondary。 */
  intent?: TcButtonIntent;
}

const INTENT_DEFAULTS: Record<
  TcButtonIntent,
  { theme?: ButtonProps['theme']; variant?: ButtonProps['variant']; cls?: string }
> = {
  primary: { theme: 'primary', cls: 'tc-btn-brand' },
  secondary: { variant: 'outline', cls: 'tc-btn-secondary' },
  text: { variant: 'text' },
  danger: { theme: 'danger' },
  default: {},
};

export function TcButton({ intent = 'secondary', theme, variant, className, size, ...rest }: TcButtonProps) {
  const preset = INTENT_DEFAULTS[intent];
  /**
   * size="small" 是字段级 24px 档（a124 明确豁免、[F] 棘轮刻意保留）。
   * tc-btn-brand/secondary 这两个类带 32/15/14 几何，叠到 small 上会把
   * 24px 顶成 32px，反而破坏「与 small 输入框同高」的语义。
   * 所以 small 档只保留 theme/variant 语义，不注入几何令牌类。
   */
  const cls = size === 'small' ? undefined : preset.cls;
  return (
    <Button
      theme={theme ?? preset.theme}
      variant={variant ?? preset.variant}
      size={size}
      className={[cls, className].filter(Boolean).join(' ') || undefined}
      {...rest}
    />
  );
}
