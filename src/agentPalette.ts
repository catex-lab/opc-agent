/**
 * Agent 身份色板 —— 预设色值的唯一真源。
 *
 * 为什么单独成文件：此前 `SettingsPage.tsx` 与 `AgentConfigDialog.tsx`
 * 各存了一份逐字符相同的 PRESET_COLORS，改一处必漏一处。这两个页面
 * 是同一个「新建 / 编辑 Agent」流程的两个入口，色板必须同源。
 * 2026-12-22：预设模板色与默认色（#1f1f1f）也收进来 —— 两处模板列表
 * 各写了一份同样的四个十六进制值，同样是「改一处漏一处」的隐患。
 *
 * 这些是**身份数据**而不是界面语义色：它们标识「这是哪个 Agent」，
 * 不表达成功/警告/危险，因此不映射到 --td-success-color 等语义令牌，
 * 也不随亮暗主题反转。界面语义色一律走 DESIGN-SYSTEM.md 的令牌。
 */
export const PRESET_COLORS: readonly string[] = [
  '#1f1f1f', '#5f5e5a', '#00a870', '#ed7b2f',
  '#e34d59', '#834ec2', '#b0479e', '#0e7a8c',
];

/** 未选色 / 旧数据缺色时的默认身份色（与 PRESET_COLORS 首项同值）。 */
export const DEFAULT_AGENT_COLOR = '#1f1f1f';

/** 新建 Agent 的四个预设模板对应的身份色（代码 / 写作 / 翻译 / 创意）。 */
export const TEMPLATE_COLORS = {
  code: '#0e7a8c',
  write: '#00a870',
  translate: '#ed7b2f',
  creative: '#834ec2',
} as const;
