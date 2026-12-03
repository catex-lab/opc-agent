/**
 * Agent 身份色板 —— 预设色值的唯一真源。
 *
 * 为什么单独成文件：此前 `SettingsPage.tsx` 与 `AgentConfigDialog.tsx`
 * 各存了一份逐字符相同的 PRESET_COLORS，改一处必漏一处。这两个页面
 * 是同一个「新建 / 编辑 Agent」流程的两个入口，色板必须同源。
 *
 * 这些是**身份数据**而不是界面语义色：它们标识「这是哪个 Agent」，
 * 不表达成功/警告/危险，因此不映射到 --td-success-color 等语义令牌，
 * 也不随亮暗主题反转。界面语义色一律走 DESIGN-SYSTEM.md 的令牌。
 */
export const PRESET_COLORS: readonly string[] = [
  '#1f1f1f', '#5f5e5a', '#00a870', '#ed7b2f',
  '#e34d59', '#834ec2', '#b0479e', '#0e7a8c',
];
