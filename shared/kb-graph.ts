/**
 * 知识库关系图谱（P0）共享契约。
 *
 * 前后端共用这一份：节点/边/响应字段与错误码只在这里定义，服务端派生与
 * 前端渲染都不许各自再抄一份 —— 字段名漂了不会报错，只会静默读不到。
 *
 * 隐私红线（与检索同口径）：响应里只有脱敏后的 title / summary / snippet，
 * **没有 content 全文**；范围校验在服务端复用 `buildScopeWhere`。
 */

export type KbGraphScope = 'session' | 'workspace' | 'project' | 'all';

/** 默认/最大返回会话数（按切片数、最近活跃排序后截断）。 */
export const KB_GRAPH_DEFAULT_LIMIT = 200;
export const KB_GRAPH_MAX_LIMIT = 200;

/** 聚焦视图一次最多取多少个切片（时序链，避免把整段对话铺满右栏）。 */
export const KB_GRAPH_CHUNK_LIMIT = 40;

/** 主题（星团锚点）上限与最小成员数：单个会话不成团。 */
export const KB_GRAPH_MAX_TOPICS = 30;
export const KB_GRAPH_TOPIC_MIN_SESSIONS = 2;

/** 语义相近边：每个会话最多保留几条（按相似度降序贪心加边、每点度数上限）。 */
export const KB_GRAPH_SEMANTIC_TOPK = 3;

/** 主题色档数（6 个低饱和无蓝相主题色，具体色值由 UI 层令牌映射）。 */
export const KB_GRAPH_COLOR_SLOTS = 6;

/**
 * 图谱接口错误码。
 *
 * 范围越权沿用检索的 `knowledge_base_scope_denied`（不另造一个码，前端与
 * 闸门按同一码判断 403），这里只放图谱独有的三类。
 */
export const KB_GRAPH_ERROR_CODES = {
  badParam: 'kb_graph_bad_param',
  sessionNotFound: 'kb_graph_session_not_found',
  failed: 'kb_graph_failed',
} as const;

export interface KbGraphTopicRef {
  id: string;
  weight: number;
}

export interface KbGraphSessionNode {
  /** 节点 id：`s:<sessionId>` */
  id: string;
  type: 'session';
  sessionId: string;
  /** 已脱敏、截断的会话标题 */
  title: string;
  kind: 'direct' | 'group';
  agents: string[];
  workspaceKey: string | null;
  projectId: string | null;
  chunkCount: number;
  timeStart: string;
  timeEnd: string;
  topics: KbGraphTopicRef[];
  /** 被引用总次数（引用边入边的 count 之和） */
  citedBy: number;
  /** 无语义边、无引用进出 */
  orphan: boolean;
}

export interface KbGraphTopicNode {
  /** 节点 id：`t:<序号>` */
  id: string;
  type: 'topic';
  name: string;
  /** 重命名前的自动名；未重命名时缺省 */
  sourceName?: string;
  /** 0..KB_GRAPH_COLOR_SLOTS-1，映射到 UI 的主题色令牌 */
  colorIndex: number;
  sessionCount: number;
}

export type KbGraphNode = KbGraphSessionNode | KbGraphTopicNode;

export type KbGraphEdgeKind = 'topic' | 'semantic' | 'citation';

export interface KbGraphEdge {
  id: string;
  /** 节点 id（`s:...` 或 `t:...`） */
  source: string;
  target: string;
  kind: KbGraphEdgeKind;
  weight: number;
  /** 仅引用边：同一对会话被引用的次数（>1 时 UI 标 ×N） */
  count?: number;
  /** 仅引用边：被引片段摘要（已脱敏，≤240 字） */
  reason?: string;
}

export interface KbGraphStats {
  sessions: number;
  topics: number;
  edges: number;
  orphans: number;
  /** 引用了但来源切片已不存在（被清理/重建）而丢弃的条数 */
  droppedCitations: number;
}

export interface KbGraphDegraded {
  /** true = 向量层关闭或无可用向量，语义边与主题聚类不可用 */
  vectors: boolean;
}

export interface KbGraphResponse {
  scopeApplied: KbGraphScope;
  /** 布局缓存键：`scope|索引版本`；只有同一版本内才复用节点位置。 */
  layoutKey: string;
  generatedAt: string;
  degraded: KbGraphDegraded;
  nodes: KbGraphNode[];
  edges: KbGraphEdge[];
  stats: KbGraphStats;
  truncated: boolean;
}

/** 主题重命名映射：key 是自动生成的主题名，value 是用户给定名称。 */
export interface KbTopicNamesResponse {
  names: Record<string, string>;
}

/**
 * 聚焦视图的切片时序链条目（P1）。
 *
 * 只有脱敏后的 summary 与时间，**没有 content 全文**；
 * citationId 与 kb_chunks.id 一致，可用来跟 kb_refs 事件逐条对账。
 */
export interface KbGraphChunk {
  id: string;
  sessionId: string;
  summary: string;
  timeStart: string;
  timeEnd: string;
}

/** `GET /api/kb/graph/chunks` 响应；target 不在当前范围时 chunks 为空（不报 404）。 */
export interface KbGraphChunksResponse {
  scopeApplied: KbGraphScope;
  sessionId: string;
  chunks: KbGraphChunk[];
  truncated: boolean;
}

/** 溯源回放固定五拍：提问 → 检索 → 命中 → 相似度 → 来源会话。 */
export const KB_GRAPH_TRACE_STEPS = [
  'question',
  'search',
  'hit',
  'score',
  'source',
] as const;
export type KbTraceStepKind = (typeof KB_GRAPH_TRACE_STEPS)[number];

export interface KbTraceStep {
  kind: KbTraceStepKind;
  label: string;
  detail: string;
  /** 来源会话节点 id（仅 source 步） */
  nodeId?: string;
  citationId?: string;
  score?: number;
}

/** `GET /api/kb/graph/trace` 响应；complete=false 表示本轮没有可追溯的引用事件。 */
export interface KbGraphTraceResponse {
  sessionId: string;
  steps: KbTraceStep[];
  complete: boolean;
}
