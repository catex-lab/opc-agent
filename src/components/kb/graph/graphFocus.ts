/**
 * 知识库关系图谱（P1）—— 聚焦视图（纯函数层）。
 *
 * 从中心节点沿**所有可见边**做无向 BFS，深度 1–3；输出仍是 FilteredGraph 的形状，
 * 直接喂给 GraphCanvas / GraphInspector，避免让画布再学一套数据格式。
 *
 * 聚焦态与「选中淡化」互斥：画布在 focusActive 时不按选中节点淡化其他节点，
 * 否则聚焦图里只剩中心的一跳还亮着，BFS 的 2/3 跳看起来像 bug。
 */

import type { FilteredGraph, GraphViewStats } from './graphFilter';

export const GRAPH_FOCUS_DEPTH_MIN = 1;
export const GRAPH_FOCUS_DEPTH_MAX = 3;

export function clampFocusDepth(value: number): number {
  if (!Number.isFinite(value)) return GRAPH_FOCUS_DEPTH_MIN;
  return Math.min(GRAPH_FOCUS_DEPTH_MAX, Math.max(GRAPH_FOCUS_DEPTH_MIN, Math.floor(value)));
}

export interface FocusGraph extends FilteredGraph {
  active: boolean;
  centerId: string | null;
  depth: number;
}

function neighborIds(
  edges: FilteredGraph['edges'],
  nodeIds: ReadonlySet<string>
): Set<string> {
  const next = new Set<string>();
  for (const edge of edges) {
    if (!nodeIds.has(edge.source) && !nodeIds.has(edge.target)) continue;
    next.add(edge.source);
    next.add(edge.target);
  }
  return next;
}

function focusStats(graph: FilteredGraph, visible: ReadonlySet<string>): GraphViewStats {
  const edges = graph.edges.filter(
    edge => visible.has(edge.source) && visible.has(edge.target)
  );
  const nodes = graph.nodes.filter(node => visible.has(node.id));
  const sessions = nodes.filter(node => node.type === 'session');
  const topics = nodes.filter(node => node.type === 'topic');
  const byKind = (kind: 'topic' | 'semantic' | 'citation') =>
    edges.filter(edge => edge.kind === kind).length;
  return {
    sessions: sessions.length,
    topics: topics.length,
    edges: edges.length,
    topicEdges: byKind('topic'),
    semanticEdges: byKind('semantic'),
    citationEdges: byKind('citation'),
    orphans: sessions.filter(node => node.type === 'session' && node.orphan).length,
    matched: graph.searchMatches ? [...visible].filter(id => graph.searchMatches!.has(id)).length : 0,
  };
}

/** 中心不存在（被筛掉/数据刷新）时返回原图并标记 active=false，由调用方回退。 */
export function buildFocus(
  graph: FilteredGraph,
  centerId: string | null,
  depth: number
): FocusGraph {
  const steps = clampFocusDepth(depth);
  const base = {
    active: false,
    centerId: centerId ?? null,
    depth: steps,
    nodeById: graph.nodeById,
    searchMatches: graph.searchMatches,
    parsedQuery: graph.parsedQuery,
    stats: graph.stats,
  };
  if (!centerId || !graph.nodeById.has(centerId)) {
    return { ...base, nodes: graph.nodes, edges: graph.edges };
  }

  let visible = new Set([centerId]);
  for (let hop = 0; hop < steps; hop += 1) {
    const next = neighborIds(graph.edges, visible);
    if (next.size === visible.size) break;
    visible = next;
  }
  const nodes = graph.nodes.filter(node => visible.has(node.id));
  const edges = graph.edges.filter(
    edge => visible.has(edge.source) && visible.has(edge.target)
  );
  return {
    ...base,
    active: true,
    nodes,
    edges,
    nodeById: new Map(nodes.map(node => [node.id, node])),
    stats: focusStats(graph, visible),
  };
}
