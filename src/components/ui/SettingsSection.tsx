import type { ReactNode } from 'react';

/**
 * 设置分区 / 设置行（DESIGN-SYSTEM.md §4 控件清单）。
 *
 * 所有设置子页统一用「小标题 + 说明 + 1px 细分割线平铺」风格：
 * `SettingsSection` 负责分区标题与上边线，`SettingsRow` 负责一行
 * 「左侧标题 + 12px 灰色说明 / 右侧固定宽控件」。
 */
export interface SettingsSectionProps {
  title: ReactNode;
  /** 分区说明（可选） */
  description?: ReactNode;
  /** 标题右侧的操作区（可选） */
  action?: ReactNode;
  children?: ReactNode;
  className?: string;
}

export function SettingsSection({
  title,
  description,
  action,
  children,
  className,
}: SettingsSectionProps) {
  return (
    <section
      data-ui-settings-section
      className={['ui-settings-section', className].filter(Boolean).join(' ')}
    >
      <div className="ui-settings-section-head">
        <div className="ui-settings-section-head-row">
          <h3 className="ui-settings-section-title">{title}</h3>
          {action ? <div className="ui-settings-section-action">{action}</div> : null}
        </div>
        {description ? <p className="ui-settings-section-desc">{description}</p> : null}
      </div>
      <div className="ui-settings-section-body">{children}</div>
    </section>
  );
}

export interface SettingsRowProps {
  title: ReactNode;
  /** 12px 灰色说明（可选） */
  description?: ReactNode;
  /** 右侧固定宽控件（开关 / 下拉框 / 按钮） */
  children?: ReactNode;
  className?: string;
}

export function SettingsRow({ title, description, children, className }: SettingsRowProps) {
  return (
    <div data-ui-settings-row className={['ui-settings-row', className].filter(Boolean).join(' ')}>
      <div className="ui-settings-row-main">
        <span className="ui-settings-row-title">{title}</span>
        {description ? <span className="ui-settings-row-desc">{description}</span> : null}
      </div>
      {children ? <div className="ui-settings-row-control">{children}</div> : null}
    </div>
  );
}
