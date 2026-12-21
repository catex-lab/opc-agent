/**
 * 知识库关系图谱 —— 展示模型纯函数（不碰 DOM / Canvas）。
 *
 * 主题色不在这里写死色值：只给出 CSS 令牌名（亮/暗两套值定义在
 * `src/kb-graph.css` 的 `:root` / `:root.dark`），Canvas 运行时再从
 * `getComputedStyle` 解析成实际颜色，换肤只换令牌。
 */

import {
  KB_GRAPH_COLOR_SLOTS,
  type KbGraphEdgeKind,
  type KbGraphNode,
  type KbGraphSessionNode,
  type KbGraphTopicNode,
} from '../../../../shared/kb-graph';

/** 6 档主题色令牌名，下标 = colorIndex % KB_GRAPH_COLOR_SLOTS。 */
export const TOPIC_COLOR_VARS: readonly string[] = Array.from(
  { length: KB_GRAPH_COLOR_SLOTS },
  (_, index) => `--kb-graph-topic-${index}`
);

/** colorIndex → 主题色令牌名（负数与越界值按槽位数取模，非法值回落到 0 档）。 */
export function topicColorVar(colorIndex: number): string {
  const slots = TOPIC_COLOR_VARS.length;
  const safe = Number.isFinite(colorIndex) ? Math.trunc(colorIndex) : 0;
  const index = ((safe % slots) + slots) % slots;
  return TOPIC_COLOR_VARS[index] ?? TOPIC_COLOR_VARS[0]!;
}

/* ────────────── 节点几何 ────────────── */

export const SESSION_RADIUS_MIN = 8;
export const SESSION_RADIUS_MAX = 26;
export const TOPIC_PILL_HEIGHT = 26;

/**
 * 会话节点半径：切片数开方（面积感）+ 被引次数加成，封顶 26。
 * 与预览公式一致：`7 + sqrt(chunks) * 1.55 + min(5, citedBy * 1.1)`。
 */
export function sessionNodeRadius(chunkCount: number, citedBy: number): number {
  const chunks = Number.isFinite(chunkCount) && chunkCount > 0 ? chunkCount : 0;
  const cited = Number.isFinite(citedBy) && citedBy > 0 ? citedBy : 0;
  const radius = 7 + Math.sqrt(chunks) * 1.55 + Math.min(5, cited * 1.1);
  return Math.max(SESSION_RADIUS_MIN, Math.min(SESSION_RADIUS_MAX, radius));
}

/** 主题胶囊宽度：左右内边距 + 圆点 + 名称宽 + 计数宽（宽高由画布按字体实测后传入）。 */
export function topicPillWidth(nameWidth: number, countWidth: number): number {
  const name = Number.isFinite(nameWidth) ? Math.max(0, nameWidth) : 0;
  const count = Number.isFinite(countWidth) ? Math.max(0, countWidth) : 0;
  return Math.ceil(12 + 7 + 7 + name + 6 + count + 12);
}

/** 按像素宽度截断标签，超宽时末尾补省略号；`measure` 由 Canvas 的 measureText 提供。 */
export function truncateLabel(
  text: string,
  maxWidth: number,
  measure: (value: string) => number
): string {
  const raw = String(text ?? '');
  if (!raw) return '';
  if (!Number.isFinite(maxWidth) || maxWidth <= 0) return '';
  if (measure(raw) <= maxWidth) return raw;
  const chars = Array.from(raw);
  while (chars.length > 0 && measure(`${chars.join('')}…`) > maxWidth) chars.pop();
  return chars.length > 0 ? `${chars.join('')}…` : '…';
}

/* ────────────── 文案 ────────────── */

export const UNNAMED_SESSION_LABEL = '（未命名会话）';
export const UNNAMED_TOPIC_LABEL = '未命名主题';

export function nodeLabel(node: KbGraphNode): string {
  if (node.type === 'topic') return node.name || UNNAMED_TOPIC_LABEL;
  return node.title || UNNAMED_SESSION_LABEL;
}

export function sessionKindLabel(kind: KbGraphSessionNode['kind']): string {
  return kind === 'group' ? '群聊' : '单聊';
}

export function edgeKindLabel(kind: KbGraphEdgeKind): string {
  if (kind === 'semantic') return '语义相近';
  if (kind === 'citation') return '引用';
  return '主题';
}

/** 引用边次数徽标：只有 >1 才显示 `×N`。 */
export function citationCountBadge(count: number | undefined): string {
  const n = typeof count === 'number' && Number.isFinite(count) ? Math.trunc(count) : 0;
  return n > 1 ? `×${n}` : '';
}

export function agentDisplayName(agentId: string, agentNames: Record<string, string> = {}): string {
  return agentNames[agentId] || agentId;
}

/** 会话节点的主题名称列表（按 topics 数组顺序，缺失的主题节点忽略）。 */
export function sessionTopicNames(
  node: KbGraphSessionNode,
  topicNameById: Map<string, string>
): string[] {
  const names: string[] = [];
  for (const topic of node.topics) {
    const name = topicNameById.get(topic.id);
    if (name) names.push(name);
  }
  return names;
}

/** 从响应节点构造 `topicId → 名称` 映射（供搜索与展示共用）。 */
export function buildTopicNameMap(nodes: readonly KbGraphNode[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const node of nodes) {
    if (node.type === 'topic') map.set(node.id, node.name);
  }
  return map;
}

/** 会话节点上的主题 id 集合（含主/次主题），用于按主题筛选。 */
export function sessionHasTopic(node: KbGraphSessionNode, topicId: string): boolean {
  return node.topics.some(topic => topic.id === topicId);
}

export function topicVisibleCount(node: KbGraphTopicNode): number {
  return Math.max(0, Math.trunc(node.sessionCount));
}
