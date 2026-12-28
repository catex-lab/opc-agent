import type { ReactNode } from 'react';
import { GripVertical } from 'lucide-react';
import { useSortable } from '../hooks/useSortable';

/**
 * 通用可拖拽排序列表：垂直 / 水平、鼠标 / 触屏都可以。
 *
 * 受控组件：父组件持有顺序，拖拽中每次让位回调 onChange(nextIds) 回写，
 * 松手回调 onCommit(nextIds) 一次（父组件据此决定是否持久化）。
 * Esc / pointercancel 会回滚到拖拽前顺序。
 *
 * 样式走 src/sortable-list.css；颜色 / 阴影 / 间距 / 圆角 / 字号全部令牌化。
 * 与编排弹窗现有的 useHoldReorder 并存 —— 那两处是「松手才重排」的旧契约，
 * 本组件是「实时让位」的新能力，不互相替换，见闸门 verify-sortable-list。
 */
export interface SortableListProps<T extends string> {
  items: readonly T[];
  onChange: (nextIds: T[]) => void;
  onCommit?: (nextIds: T[]) => void;
  orientation?: 'vertical' | 'horizontal';
  /** 自定义每项内容；id 与当前下标原样透传。 */
  renderItem: (id: T, index: number) => ReactNode;
  /** 空列表时显示；不传则什么都不显示。 */
  emptyPlaceholder?: ReactNode;
  /** 手柄的无障碍名称，默认中文「拖拽排序」，调用方可传 i18n 文案。 */
  handleLabel?: string;
  /** 给每个列表项追加 data 锚点（如 data-orch-member），便于既有闸门定位。 */
  itemAttrs?: (id: T, index: number) => Record<string, string>;
  className?: string;
}

export function SortableList<T extends string>({
  items,
  onChange,
  onCommit,
  orientation = 'vertical',
  renderItem,
  emptyPlaceholder,
  handleLabel = '拖拽排序',
  itemAttrs,
  className,
}: SortableListProps<T>) {
  const sort = useSortable({ items, onChange, onCommit });

  if (items.length === 0) {
    return (
      <div
        data-sortable="1"
        data-orientation={orientation}
        role="list"
        className={['opc-sortable', orientation === 'horizontal' ? 'opc-sortable--horizontal' : '', className].filter(Boolean).join(' ')}
      >
        {emptyPlaceholder !== undefined && (
          <div data-sortable-empty="1" role="listitem" className="opc-sortable__empty">
            {emptyPlaceholder}
          </div>
        )}
      </div>
    );
  }

  return (
    <div
      data-sortable="1"
      data-orientation={orientation}
      role="list"
      className={['opc-sortable', orientation === 'horizontal' ? 'opc-sortable--horizontal' : '', className].filter(Boolean).join(' ')}
    >
      {items.map((id, i) => (
        <div key={id} {...sort.itemProps(id)} {...(itemAttrs?.(id, i) ?? {})} role="listitem" className="opc-sortable__item">
          <span
            {...sort.handleProps(id)}
            className="opc-sortable__handle"
            data-tip={handleLabel}
            aria-label={handleLabel}
          >
            <GripVertical size={13} aria-hidden="true" />
          </span>
          <span className="opc-sortable__content">{renderItem(id, i)}</span>
        </div>
      ))}
    </div>
  );
}
