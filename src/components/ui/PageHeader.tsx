import type { ReactNode } from 'react';

/**
 * 统一页头（DESIGN-SYSTEM.md §4 控件清单）。
 *
 * 规范：
 *   · 固定在顶部（`position: sticky; top: 0`）；
 *   · 左侧标题 + 可选计数徽标，副标题统一放在标题**正下方**（禁止塞到同一行右侧）；
 *   · 右侧操作区最多放 2 个按钮；
 *   · 底部一道 1px `--ui-border-subtle` 分割线。
 */
export interface PageHeaderProps {
  /** 页面标题 */
  title: ReactNode;
  /** 标题右侧的计数徽标（可选） */
  count?: ReactNode;
  /** 标题正下方的副标题（可选） */
  subtitle?: ReactNode;
  /** 右侧操作区（最多 2 个按钮） */
  actions?: ReactNode;
  className?: string;
}

export function PageHeader({ title, count, subtitle, actions, className }: PageHeaderProps) {
  const hasCount = count !== undefined && count !== null && count !== '';
  return (
    <header
      data-ui-page-header
      className={['ui-page-header', className].filter(Boolean).join(' ')}
    >
      <div className="ui-page-header-main">
        <div className="ui-page-header-title-row">
          <h1 className="ui-page-header-title">{title}</h1>
          {hasCount ? <span className="ui-page-header-badge">{count}</span> : null}
        </div>
        {subtitle ? <p className="ui-page-header-subtitle">{subtitle}</p> : null}
      </div>
      {actions ? <div className="ui-page-header-actions">{actions}</div> : null}
    </header>
  );
}
