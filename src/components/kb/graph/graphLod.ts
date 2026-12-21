/**
 * 知识库关系图谱（P2）—— 低缩放 LOD / 社区折叠。
 *
 * 只在节点数达到下限且缩放低于阈值时启用：把每个主题社区折叠为主题节点，
 * 只保留「高分」会话（切片数多或被引用过），避免低缩放下画成一团墨点。
 * 输出可见 id 集合；返回 null 表示 LOD 关闭（正常画全部节点）。
 */

import type { FilteredGraph } from './graphFilter';

export const LOD_ZOOM_THRESHOLD = 0.6;
export const LOD_MIN_NODES = 4;
export const LOD_SESSION_MIN_CHUNKS = 30;

export function lodEnabled(graph: FilteredGraph, zoom: number): boolean {
  return (
    Number.isFinite(zoom) &&
    zoom < LOD_ZOOM_THRESHOLD &&
    graph.nodes.length >= LOD_MIN_NODES
  );
}

export function lodVisibleIds(graph: FilteredGraph, zoom: number): Set<string> | null {
  if (!lodEnabled(graph, zoom)) return null;
  const visible = new Set<string>();
  for (const node of graph.nodes) {
    if (node.type === 'topic') {
      visible.add(node.id);
      continue;
    }
    if (node.chunkCount >= LOD_SESSION_MIN_CHUNKS || node.citedBy >= 1) {
      visible.add(node.id);
    }
  }
  return visible;
}
