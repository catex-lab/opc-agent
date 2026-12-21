/**
 * 知识库关系图谱 —— 筛选 / 搜索 DSL / 高亮邻接（纯函数层）。
 *
 * 三件事分开：
 *   1. 可见性（filterGraph）：关系开关、参与者、主题、是否隐藏孤立会话
 *      —— 决定「画哪些节点和边」，并派生可见统计；
 *   2. 搜索（parseGraphQuery + computeSearchMatches）：DSL 只是「高亮」，
 *      不隐藏节点；非法语法整词回退纯文本，不抛错；
 *   3. 高亮邻接（computeHighlight + nodeOpacity / edgeOpacity）：悬停/选中
 *      取一跳邻居并算透明度系数（搜索淡化 0.16；聚焦淡出统一 0.12）。
 */

import type {
  KbGraphEdge,
  KbGraphEdgeKind,
  KbGraphNode,
  KbGraphSessionNode,
  KbGraphTopicNode,
} from '../../../../shared/kb-graph';
import {
  agentDisplayName,
  buildTopicNameMap,
  nodeLabel,
  sessionHasTopic,
  sessionTopicNames,
} from './graphModel';

/* ══════════════ 搜索 DSL ══════════════ */

export interface ParsedGraphQuery {
  /** `agent:<id 或显示名>`，全部 AND，已转小写 */
  agents: string[];
  /** `topic:<名称片段>`，全部 AND，已转小写 */
  topics: string[];
  /** `is:orphan` */
  onlyOrphans: boolean;
  /** 纯文本词（含非法已知键回退的词），全部 AND，已转小写 */
  texts: string[];
  /** 已知键但语法非法、整词回退为纯文本的原始词（UI 可提示） */
  fallback: string[];
  /** 没有解析出任何条件（空串/纯空白） */
  empty: boolean;
}

const KNOWN_DSL_KEYS = new Set(['agent', 'topic', 'is']);

/** 按空白切词；双引号内保留空格（如 `"流式 首字"`），未闭合的引号吃到结尾。 */
export function tokenizeGraphQuery(input: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let quoted = false;
  let started = false;
  for (const ch of String(input ?? '')) {
    if (ch === '"') {
      quoted = !quoted;
      started = true;
      continue;
    }
    if (!quoted && /\s/.test(ch)) {
      if (started || current) tokens.push(current);
      current = '';
      started = false;
      continue;
    }
    current += ch;
    started = true;
  }
  if (started || current) tokens.push(current);
  return tokens.filter(token => token.length > 0);
}

/**
 * 解析搜索 DSL：`agent:` / `topic:` / `is:orphan` + 纯文本。
 * 已知键（agent/topic/is）缺值或 `is:` 值不是 `orphan` 时，整词回退为纯文本并记入
 * `fallback`；未知键（如 `http://…`、`note:foo`）直接当纯文本，不提示。
 */
export function parseGraphQuery(input: string): ParsedGraphQuery {
  const tokens = tokenizeGraphQuery(input);
  const agents: string[] = [];
  const topics: string[] = [];
  const texts: string[] = [];
  const fallback: string[] = [];
  let onlyOrphans = false;

  for (const raw of tokens) {
    const lower = raw.toLowerCase();
    const colon = raw.indexOf(':');
    if (colon > 0) {
      const key = raw.slice(0, colon).toLowerCase();
      const value = raw.slice(colon + 1).trim();
      if (key === 'agent' && value) {
        agents.push(value.toLowerCase());
        continue;
      }
      if (key === 'topic' && value) {
        topics.push(value.toLowerCase());
        continue;
      }
      if (key === 'is' && value.toLowerCase() === 'orphan') {
        onlyOrphans = true;
        continue;
      }
      if (KNOWN_DSL_KEYS.has(key)) {
        fallback.push(raw);
        texts.push(lower);
        continue;
      }
    }
    texts.push(lower);
  }

  return {
    agents,
    topics,
    onlyOrphans,
    texts,
    fallback,
    empty: agents.length === 0 && topics.length === 0 && !onlyOrphans && texts.length === 0,
  };
}

export interface GraphQueryContext {
  topicNameById: Map<string, string>;
  agentNames?: Record<string, string>;
}

export function buildQueryContext(
  nodes: readonly KbGraphNode[],
  agentNames: Record<string, string> = {}
): GraphQueryContext {
  return { topicNameById: buildTopicNameMap(nodes), agentNames };
}

function sessionAgentMatches(
  node: KbGraphSessionNode,
  wanted: string,
  agentNames: Record<string, string>
): boolean {
  return node.agents.some(agent => {
    const id = agent.toLowerCase();
    const display = agentDisplayName(agent, agentNames).toLowerCase();
    return id === wanted || display === wanted;
  });
}

function sessionTopicNamesLower(
  node: KbGraphSessionNode,
  topicNameById: Map<string, string>
): string[] {
  return sessionTopicNames(node, topicNameById).map(name => name.toLowerCase());
}

/** 单个节点是否命中已解析的搜索条件（全部条件 AND）。 */
export function matchGraphNode(
  node: KbGraphNode,
  parsed: ParsedGraphQuery,
  context: GraphQueryContext
): boolean {
  if (parsed.empty) return true;
  const agentNames = context.agentNames ?? {};
  const topicNameById = context.topicNameById;

  if (node.type === 'topic') {
    if (parsed.agents.length > 0) return false;
    if (parsed.onlyOrphans) return false;
    const name = node.name.toLowerCase();
    for (const wanted of parsed.topics) {
      if (!name.includes(wanted)) return false;
    }
    for (const text of parsed.texts) {
      if (!name.includes(text)) return false;
    }
    return true;
  }

  for (const wanted of parsed.agents) {
    if (!sessionAgentMatches(node, wanted, agentNames)) return false;
  }
  if (parsed.onlyOrphans && !node.orphan) return false;

  const topicNames = sessionTopicNamesLower(node, topicNameById);
  for (const wanted of parsed.topics) {
    if (!topicNames.some(name => name.includes(wanted))) return false;
  }

  if (parsed.texts.length > 0) {
    const parts: string[] = [node.title];
    for (const agent of node.agents) {
      parts.push(agent, agentDisplayName(agent, agentNames));
    }
    for (const name of topicNames) parts.push(name);
    const haystack = parts.join(' ').toLowerCase();
    for (const text of parsed.texts) {
      if (!haystack.includes(text)) return false;
    }
  }
  return true;
}

/** 搜索高亮集合；查询为空时返回 null（表示「没有搜索态」）。 */
export function computeSearchMatches(
  nodes: readonly KbGraphNode[],
  parsed: ParsedGraphQuery,
  context: GraphQueryContext
): Set<string> | null {
  if (parsed.empty) return null;
  const matches = new Set<string>();
  for (const node of nodes) {
    if (matchGraphNode(node, parsed, context)) matches.add(node.id);
  }
  return matches;
}

/* ══════════════ 可见性筛选 ══════════════ */

export interface GraphRelations {
  topic: boolean;
  semantic: boolean;
  citation: boolean;
}

export const DEFAULT_GRAPH_RELATIONS: GraphRelations = {
  topic: true,
  semantic: true,
  citation: true,
};

export interface GraphFilterState {
  /** 关系类型开关，缺省全开 */
  relations?: Partial<GraphRelations>;
  /** 左栏主题筛选：主题节点 id（`t:<n>`）；null/缺省 = 不筛 */
  topicId?: string | null;
  /** 左栏参与者筛选：agent id（大小写不敏感）；null/缺省 = 不筛 */
  agentId?: string | null;
  /** 是否显示孤立会话，默认 true */
  showOrphans?: boolean;
  /** 搜索框原文（只影响高亮集合与 matched 统计，不影响可见性） */
  query?: string;
  /** Agent id → 显示名，用于搜索与参与者匹配 */
  agentNames?: Record<string, string>;
}

export interface GraphViewStats {
  sessions: number;
  topics: number;
  edges: number;
  topicEdges: number;
  semanticEdges: number;
  citationEdges: number;
  orphans: number;
  /** 搜索命中节点数；无查询时为 0 */
  matched: number;
}

export interface FilteredGraph {
  nodes: KbGraphNode[];
  edges: KbGraphEdge[];
  nodeById: Map<string, KbGraphNode>;
  stats: GraphViewStats;
  /** null = 没有搜索态 */
  searchMatches: Set<string> | null;
  parsedQuery: ParsedGraphQuery;
}

export interface GraphInput {
  nodes: readonly KbGraphNode[];
  edges: readonly KbGraphEdge[];
}

/**
 * 按可见性筛选图谱并派生统计。
 *
 * 规则：
 *   - 关系开关：关掉某类边就不画这类边；`topic` 关掉时主题节点一起隐藏；
 *   - 主题节点：只在「至少挂着一个可见会话」时保留，`sessionCount` 改写为
 *     可见会话数（不改原对象，输入只读）；
 *   - 边：两端都可见才保留；
 *   - 搜索：只算高亮集合（基于可见节点），不隐藏节点。
 */
export function filterGraph(input: GraphInput, filter: GraphFilterState = {}): FilteredGraph {
  const relations: GraphRelations = { ...DEFAULT_GRAPH_RELATIONS, ...(filter.relations ?? {}) };
  const showOrphans = filter.showOrphans !== false;
  const agentWanted = filter.agentId ? filter.agentId.trim().toLowerCase() : '';
  const topicWanted = filter.topicId ?? null;

  const allTopicNameById = buildTopicNameMap(input.nodes);
  const context: GraphQueryContext = {
    topicNameById: allTopicNameById,
    agentNames: filter.agentNames ?? {},
  };
  const parsedQuery = parseGraphQuery(filter.query ?? '');

  /* 1. 可见会话 */
  const visibleSessions = new Map<string, KbGraphSessionNode>();
  for (const node of input.nodes) {
    if (node.type !== 'session') continue;
    if (!showOrphans && node.orphan) continue;
    if (agentWanted && !sessionAgentMatches(node, agentWanted, context.agentNames ?? {})) continue;
    if (topicWanted && !sessionHasTopic(node, topicWanted)) continue;
    visibleSessions.set(node.id, node);
  }

  /* 2. 可见主题（按可见会话重算成员数） */
  const visibleTopicCount = new Map<string, number>();
  if (relations.topic) {
    for (const session of visibleSessions.values()) {
      for (const ref of session.topics) {
        if (allTopicNameById.has(ref.id)) {
          visibleTopicCount.set(ref.id, (visibleTopicCount.get(ref.id) ?? 0) + 1);
        }
      }
    }
  }

  /* 3. 输出节点（保持输入顺序，主题节点克隆后改写计数） */
  const nodes: KbGraphNode[] = [];
  for (const node of input.nodes) {
    if (node.type === 'session') {
      if (visibleSessions.has(node.id)) nodes.push(node);
      continue;
    }
    if (!relations.topic) continue;
    const count = visibleTopicCount.get(node.id) ?? 0;
    if (count <= 0) continue;
    const clone: KbGraphTopicNode = { ...node, sessionCount: count };
    nodes.push(clone);
  }
  const nodeById = new Map<string, KbGraphNode>(nodes.map(node => [node.id, node]));

  /* 4. 可见边（按 kind 开关 + 两端可见） */
  const edges: KbGraphEdge[] = [];
  const kindCounts: Record<KbGraphEdgeKind, number> = { topic: 0, semantic: 0, citation: 0 };
  for (const edge of input.edges) {
    if (!relations[edge.kind]) continue;
    if (!nodeById.has(edge.source) || !nodeById.has(edge.target)) continue;
    edges.push(edge);
    kindCounts[edge.kind] += 1;
  }

  /* 5. 搜索高亮（只针对可见节点） */
  const searchMatches = computeSearchMatches(nodes, parsedQuery, context);

  let orphans = 0;
  let sessionCount = 0;
  let topicCount = 0;
  for (const node of nodes) {
    if (node.type === 'session') {
      sessionCount += 1;
      if (node.orphan) orphans += 1;
    } else {
      topicCount += 1;
    }
  }

  const stats: GraphViewStats = {
    sessions: sessionCount,
    topics: topicCount,
    edges: edges.length,
    topicEdges: kindCounts.topic,
    semanticEdges: kindCounts.semantic,
    citationEdges: kindCounts.citation,
    orphans,
    matched: searchMatches ? searchMatches.size : 0,
  };

  return { nodes, edges, nodeById, stats, searchMatches, parsedQuery };
}

/* ══════════════ 高亮邻接与透明度 ══════════════ */

export const SEARCH_DIM_ALPHA = 0.16;
/** 聚焦淡出：非邻域节点统一压到 12%（参考稿的 focus dim）。 */
export const HOVER_DIM_ALPHA = 0.12;
export const SELECTED_DIM_ALPHA = 0.12;
export const FOCUS_EDGE_ALPHA = 0.96;
export const SEARCH_EDGE_NONE_ALPHA = 0.14;
export const SEARCH_EDGE_ONE_ALPHA = 0.55;
export const HOVER_EDGE_DIM_ALPHA = 0.14;
export const SELECTED_EDGE_DIM_ALPHA = 0.38;

export interface GraphHighlightOptions {
  /** 当前高亮节点（悬停优先于选中，由调用方决定） */
  activeId?: string | null;
  /** true = 悬停（更强淡化），false = 选中 */
  strong?: boolean;
  /** 搜索命中集合；null/缺省 = 无搜索态 */
  searchMatches?: Set<string> | null;
}

export interface GraphHighlight {
  activeId: string | null;
  strong: boolean;
  /** 高亮节点自身 + 一跳邻居；null = 没有高亮 */
  neighborNodes: Set<string> | null;
  /** 与高亮节点相连的边 id；null = 没有高亮 */
  neighborEdges: Set<string> | null;
  searchMatches: Set<string> | null;
}

export function computeHighlight(
  nodes: readonly Pick<KbGraphNode, 'id'>[],
  edges: readonly Pick<KbGraphEdge, 'id' | 'source' | 'target'>[],
  options: GraphHighlightOptions = {}
): GraphHighlight {
  const candidate = options.activeId ?? null;
  const activeId = candidate && nodes.some(node => node.id === candidate) ? candidate : null;
  let neighborNodes: Set<string> | null = null;
  let neighborEdges: Set<string> | null = null;
  if (activeId) {
    neighborNodes = new Set([activeId]);
    neighborEdges = new Set();
    for (const edge of edges) {
      if (edge.source === activeId) {
        neighborNodes.add(edge.target);
        neighborEdges.add(edge.id);
      } else if (edge.target === activeId) {
        neighborNodes.add(edge.source);
        neighborEdges.add(edge.id);
      }
    }
  }
  return {
    activeId,
    strong: Boolean(options.strong) && activeId !== null,
    neighborNodes,
    neighborEdges,
    searchMatches: options.searchMatches ?? null,
  };
}

/** 节点透明度系数：搜索不中 ×0.16；非高亮邻居 ×0.12（聚焦淡出）。 */
export function nodeOpacity(nodeId: string, highlight: GraphHighlight): number {
  let alpha = 1;
  if (highlight.searchMatches && !highlight.searchMatches.has(nodeId)) {
    alpha *= SEARCH_DIM_ALPHA;
  }
  if (highlight.neighborNodes && !highlight.neighborNodes.has(nodeId)) {
    alpha *= highlight.strong ? HOVER_DIM_ALPHA : SELECTED_DIM_ALPHA;
  }
  return alpha;
}

/** 边透明度系数：搜索命中（双端 1 / 单端 0.55 / 都不中 0.14）+ 高亮邻接边提升到 0.96。 */
export function edgeOpacity(
  edge: Pick<KbGraphEdge, 'id' | 'source' | 'target'>,
  highlight: GraphHighlight
): number {
  let alpha = 1;
  if (highlight.searchMatches) {
    const sourceMatched = highlight.searchMatches.has(edge.source);
    const targetMatched = highlight.searchMatches.has(edge.target);
    if (!sourceMatched && !targetMatched) alpha *= SEARCH_EDGE_NONE_ALPHA;
    else if (!(sourceMatched && targetMatched)) alpha *= SEARCH_EDGE_ONE_ALPHA;
  }
  if (highlight.neighborEdges) {
    if (highlight.neighborEdges.has(edge.id)) alpha = Math.max(alpha, FOCUS_EDGE_ALPHA);
    else alpha *= highlight.strong ? HOVER_EDGE_DIM_ALPHA : SELECTED_EDGE_DIM_ALPHA;
  }
  return alpha;
}

/* ══════════════ 侧栏派生 ══════════════ */

export interface GraphAgentFacet {
  id: string;
  count: number;
}

/** 参与者清单（按显示名排序，同名再按 id），供左栏 Agent 芯片使用。 */
export function collectAgentFacets(
  sessions: readonly KbGraphSessionNode[],
  agentNames: Record<string, string> = {}
): GraphAgentFacet[] {
  const counts = new Map<string, number>();
  for (const session of sessions) {
    for (const agent of session.agents) {
      counts.set(agent, (counts.get(agent) ?? 0) + 1);
    }
  }
  return Array.from(counts.entries())
    .map(([id, count]) => ({ id, count }))
    .sort((a, b) => {
      const byName = agentDisplayName(a.id, agentNames).localeCompare(
        agentDisplayName(b.id, agentNames)
      );
      return byName !== 0 ? byName : a.id.localeCompare(b.id);
    });
}

/** 节点展示名（转导出，方便侧栏/检查器统一走 model）。 */
export { nodeLabel };
