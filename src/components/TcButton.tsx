import { forwardRef, type Ref } from 'react';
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
 *
 * ## type 默认 button
 *
 * TDesign 的 `Button` 把 `type` 直接透传（`Button.js` 的 `type: type`），
 * 不写就是 `undefined` ⇒ 浏览器按 `submit` 处理。以前用原生 `<button>` 的
 * 站点全都显式写了 `type="button"`，换成 TcButton 时如果不补默认值，
 * 这层保护会静默消失——将来把按钮放进 `<form>` 就会变成提交键。
 * 所以这里默认 `type="button"`；真要提交时显式传 `type="submit"`。
 *
 * ## ref 转发
 *
 * 必须转发，否则「迁移」会静默删掉功能：原生 `<button ref={r}>` 换成
 * `<TcButton>` 后 `r.current` 变 null，靠 ref 做的 focus / 滚动定位全部失效，
 * 而像素闸门量不到这种回归（元素还在、样式还对）。现有调用点是
 * `ConfirmDialog` 的取消键（打开时把焦点移出危险按钮）。
 *
 * 对外暴露 `HTMLButtonElement`（调用方直觉正确：`.focus()` / `.click()` 都在），
 * 内部断言成 TDesign 的 `HTMLElement` —— 它声明的 ref 类型比实际渲染的
 * `<button>` 宽，不是真实差异。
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

export const TcButton = forwardRef<HTMLButtonElement, TcButtonProps>(function TcButton(
  { intent = 'secondary', theme, variant, className, size, type = 'button', ...rest },
  ref
) {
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
      ref={ref as unknown as Ref<HTMLElement>}
      type={type}
      theme={theme ?? preset.theme}
      variant={variant ?? preset.variant}
      size={size}
      className={[cls, className].filter(Boolean).join(' ') || undefined}
      {...rest}
    />
  );
});
