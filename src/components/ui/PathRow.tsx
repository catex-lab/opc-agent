import {
  PathRow as BasePathRow,
  type PathRowProps as BasePathRowProps,
} from '../PathRow';

/**
 * 统一路径行（DESIGN-SYSTEM.md §4 控件清单）。
 *
 * 结构：`[固定最小宽度 76px 标签] [font-mono 路径，超出省略] [复制图标] [打开文件夹图标]`。
 *
 * 底层直接复用 2026-12-21 P1 已抽出的 `src/components/PathRow.tsx`
 * （复制走 `copyText()`、打开目录仅在原生桥可用时出现），这里只补上
 * DESIGN.md 要求的标签最小宽度（`.ui-path-row` 作用域，不影响旧调用点）。
 */
export type UiPathRowProps = BasePathRowProps;

export function PathRow(props: UiPathRowProps) {
  const { className, ...rest } = props;
  return (
    <BasePathRow
      {...rest}
      className={['ui-path-row', className].filter(Boolean).join(' ')}
    />
  );
}
