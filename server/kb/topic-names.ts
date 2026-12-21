/**
 * 知识库图谱主题重命名（P2）。
 *
 * 映射存 kb_meta：`graph.topicNames.v1`，key 是自动生成的主题名，
 * value 是用户给定名称。索引重建后主题序号可能变，但自动名由高频词生成，
 * 比 `t:<序号>` 稳定；找不到映射就保持默认名。
 */

import type { KbGraphNode } from '../../shared/kb-graph.js';
import { getMeta, setMeta } from './store.js';

export const KB_TOPIC_NAMES_KEY = 'graph.topicNames.v1'; // secret-scan:ignore
export const KB_TOPIC_NAME_MAX = 40;

export function normalizeTopicNames(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  for (const [from, value] of Object.entries(raw as Record<string, unknown>)) {
    const key = from.trim();
    if (!key || key.length > KB_TOPIC_NAME_MAX || typeof value !== 'string') continue;
    const to = value.trim();
    if (!to || to.length > KB_TOPIC_NAME_MAX) continue;
    out[key] = to;
  }
  return out;
}

export function readTopicNames(): Record<string, string> {
  const raw = getMeta(KB_TOPIC_NAMES_KEY);
  if (!raw) return {};
  try {
    return normalizeTopicNames(JSON.parse(raw));
  } catch {
    return {};
  }
}

export function writeTopicNames(names: Record<string, string>): Record<string, string> {
  const clean = normalizeTopicNames(names);
  setMeta(KB_TOPIC_NAMES_KEY, JSON.stringify(clean));
  return clean;
}

export function resetTopicNames(): void {
  setMeta(KB_TOPIC_NAMES_KEY, '{}');
}

/** 只改主题节点显示名；没有映射的节点保持原名，不生成新节点。 */
export function applyTopicNames(
  nodes: KbGraphNode[],
  names: Record<string, string>
): KbGraphNode[] {
  if (Object.keys(names).length === 0) return nodes;
  return nodes.map(node => {
    if (node.type !== 'topic') return node;
    const source = node.sourceName ?? node.name;
    const next = names[source];
    return typeof next === 'string' && next.length > 0
      ? { ...node, name: next, sourceName: source }
      : node;
  });
}
