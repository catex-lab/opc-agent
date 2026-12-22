/**
 * UI Kit 统一出口（DESIGN-SYSTEM.md，2026-12-21 第一轮基础设施）。
 *
 * 业务页迁移时从这里按名导入；旧组件（TcButton / PanelHeader / 旧 StatusDot /
 * 旧 PathRow 等）在迁移完成前保持不动，见 HANDOFF 的「待替换旧组件清单」。
 */
export { PageHeader } from './PageHeader';
export type { PageHeaderProps } from './PageHeader';
export { SearchInput } from './SearchInput';
export type { SearchInputProps } from './SearchInput';
export { Button } from './Button';
export type { ButtonProps, ButtonVariant } from './Button';
export { StatusDot, UI_STATUS_META } from './StatusDot';
export type { UiStatusDotProps, UiStatusKey, UiStatusMeta, UiStatusTone } from './StatusDot';
export { IconBox } from './IconBox';
export type { IconBoxProps } from './IconBox';
export { PathRow } from './PathRow';
export type { UiPathRowProps } from './PathRow';
export { SettingsSection, SettingsRow } from './SettingsSection';
export type { SettingsSectionProps, SettingsRowProps } from './SettingsSection';
export { sortAgents, agentReadyOf } from '../../agentSort';
export type { AgentSortOptions } from '../../agentSort';
