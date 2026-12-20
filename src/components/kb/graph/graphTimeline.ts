/**
 * 知识库关系图谱（P2）—— 时间轴回放（纯函数层）。
 *
 * 按会话 time_end 升序切片：每个切片保留「截止到该时刻」的会话，
 * 主题节点只在仍有可见成员时保留，边两端都可见才保留，并重算统计。
 * 不修改原图，输出形状与 FilteredGraph 一致，可直接喂给画布与检查器。
 */

import type { KbGraphSessionNode } from '../../../../shared/kb-graph';
import { formatShortTime } from '../format';
import type { FilteredGraph, GraphViewStats } from './graphFilter';

export const TIMELINE_MAX_STOPS = 8;
export const TIMELINE_STEP_MS = 900;

export interface TimelineStop {
  index: number;
  timeEnd: string;
  label: string;
  /** 截止到该时刻累计可见的会话数 */
  sessionCount: number;
}

export interface TimelineGraph extends FilteredGraph {
  active: boolean;
  cursor: number;
  stopCount: number;
}

/** unique timeEnd 超过上限时等距抽样，保证首末时刻一定在轴上。 */
function sampleStops(times: string[]): string[] {
  if (times.length <= TIMELINE_MAX_STOPS) return times;
  return Array.from({ length: TIMELINE_MAX_STOPS }, (_, index) => {
    const at = Math.round((index * (times.length - 1)) / (TIMELINE_MAX_STOPS - 1));
    return times[at]!;
  });
}

export function buildTimelineStops(graph: FilteredGraph): TimelineStop[] {
  const sessions = graph.nodes
    .filter((node): node is KbGraphSessionNode => node.type === 'session')
    .sort((a, b) => a.timeEnd.localeCompare(b.timeEnd));
  if (sessions.length === 0) return [];
  const unique = Array.from(new Set(sessions.map(node => node.timeEnd))).sort();
  return sampleStops(unique).map((timeEnd, index) => ({
    index,
    timeEnd,
    label: formatShortTime(timeEnd),
    sessionCount: sessions.filter(node => node.timeEnd <= timeEnd).length,
  }));
}

function timelineStats(
  graph: FilteredGraph,
  visible: ReadonlySet<string>
): GraphViewStats {
  const edges = graph.edges.filter(
    edge => visible.has(edge.source) && visible.has(edge.target)
  );
  const nodes = graph.nodes.filter(node => visible.has(node.id));
  const sessions = nodes.filter(node => node.type === 'session');
  const byKind = (kind: 'topic' | 'semantic' | 'citation') =>
    edges.filter(edge => edge.kind === kind).length;
  return {
    sessions: sessions.length,
    topics: nodes.length - sessions.length,
    edges: edges.length,
    topicEdges: byKind('topic'),
    semanticEdges: byKind('semantic'),
    citationEdges: byKind('citation'),
    orphans: sessions.filter(node => node.type === 'session' && node.orphan).length,
    matched: graph.searchMatches ? [...visible].filter(id => graph.searchMatches!.has(id)).length : 0,
  };
}

/** cursor 越界（或没有切片）时返回原图并标记 active=false，由调用方回退。 */
export function buildTimelineGraph(
  graph: FilteredGraph,
  stops: readonly TimelineStop[],
  cursor: number
): TimelineGraph {
  const stop = stops[cursor];
  if (!stop) {
    return {
      ...graph,
      active: false,
      cursor: 0,
      stopCount: stops.length,
    };
  }
  const sessions = graph.nodes.filter(
    (node): node is KbGraphSessionNode => node.type === 'session' && node.timeEnd <= stop.timeEnd
  );
  const sessionIds = new Set(sessions.map(node => node.id));
  const topicIds = new Set<string>();
  for (const session of sessions) {
    for (const ref of session.topics) topicIds.add(ref.id);
  }
  const visible = new Set<string>([...sessionIds, ...topicIds]);
  const nodes = graph.nodes.filter(node => visible.has(node.id));
  const edges = graph.edges.filter(
    edge => visible.has(edge.source) && visible.has(edge.target)
  );
  return {
    ...graph,
    active: true,
    cursor,
    stopCount: stops.length,
    nodes,
    edges,
    nodeById: new Map(nodes.map(node => [node.id, node])),
    stats: timelineStats(graph, visible),
  };
}
