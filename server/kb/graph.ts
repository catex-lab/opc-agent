/**
 * 知识库关系图谱（P0）：从索引行派生节点与边。
 *
 * 这里是**纯函数层**，不碰 SQLite、不读环境变量：输入是已按范围过滤好的会话种子、
 * 引用事件与 chunk→session 映射，输出是节点/边/统计。派生规则：
 *
 *   - 会话节点：切片聚合（数量、时间范围、Agent、质心向量）
 *   - 主题节点：会话质心标签传播聚类（确定性），类内高频词命名
 *   - 语义相近边：会话质心余弦 ≥ 阈值，按相似度降序贪心加边、每点度数 ≤ K
 *   - 引用溯源边：kb_refs 事件 citationId（= chunk id）反查被引会话
 *   - 孤立会话：无语义边、无引用进出（主题边不计）
 *
 * 隐私：输出里没有任何 `content` 字段；标题/摘要/引用片段都由调用方先脱敏。
 */

import {
  KB_GRAPH_COLOR_SLOTS,
  KB_GRAPH_DEFAULT_LIMIT,
  KB_GRAPH_MAX_TOPICS,
  KB_GRAPH_SEMANTIC_TOPK,
  KB_GRAPH_TOPIC_MIN_SESSIONS,
  type KbGraphEdge,
  type KbGraphNode,
  type KbGraphSessionNode,
  type KbGraphStats,
  type KbGraphTopicNode,
  type KbGraphTopicRef,
} from '../../shared/kb-graph.js';
import { KB_VECTOR_MIN_SIMILARITY, cosineSimilarity } from './embedding.js';
import { clipChars } from './text.js';

export interface GraphSessionSeed {
  sessionId: string;
  /** 已脱敏、截断的标题 */
  title: string;
  kind: 'direct' | 'group';
  agents: string[];
  workspaceKey: string | null;
  projectId: string | null;
  chunkCount: number;
  timeStart: string;
  timeEnd: string;
  /** L2 归一化的会话质心；无可用向量时为 null */
  centroid: Float32Array | null;
  /** 主题命名的文本（已脱敏的标题/摘要） */
  texts: string[];
}

export interface GraphCitationSeed {
  /** 发出引用的会话（kb_refs 事件所在消息的会话） */
  citingSessionId: string;
  /** 被引用的切片 id（= kb_chunks.id） */
  citationId: string;
  snippet: string;
}

export interface BuildGraphOptions {
  limit: number;
  topicLimit: number;
  topicMinSessions: number;
  similarityThreshold: number;
  semanticTopK: number;
  /** 向量层是否可用（关闭或无向量时不出语义边/主题） */
  vectorsEnabled: boolean;
}

export const DEFAULT_GRAPH_OPTIONS: BuildGraphOptions = {
  limit: KB_GRAPH_DEFAULT_LIMIT,
  topicLimit: KB_GRAPH_MAX_TOPICS,
  topicMinSessions: KB_GRAPH_TOPIC_MIN_SESSIONS,
  similarityThreshold: KB_VECTOR_MIN_SIMILARITY,
  semanticTopK: KB_GRAPH_SEMANTIC_TOPK,
  vectorsEnabled: true,
};

export interface BuildGraphInput {
  sessions: GraphSessionSeed[];
  citations: GraphCitationSeed[];
  /** chunkId → sessionId，用来解析引用边的被引会话 */
  chunkSession: ReadonlyMap<string, string>;
  options?: Partial<BuildGraphOptions>;
}

export interface GraphDerivation {
  degraded: { vectors: boolean };
  nodes: KbGraphNode[];
  edges: KbGraphEdge[];
  stats: KbGraphStats;
  truncated: boolean;
}

/* ══════════════ 小工具 ══════════════ */

function round(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function sessionNodeId(sessionId: string): string {
  return `s:${sessionId}`;
}

/** 会话排序：切片多者优先，其次最近活跃，最后按 id —— 同时决定截断的 Top-N。 */
function compareSessions(a: GraphSessionSeed, b: GraphSessionSeed): number {
  return (
    b.chunkCount - a.chunkCount ||
    b.timeEnd.localeCompare(a.timeEnd) ||
    a.sessionId.localeCompare(b.sessionId)
  );
}

/* ══════════════ 质心 ══════════════ */

/**
 * 一组切片向量的质心（先求和再 L2 归一化）。
 *
 * 任何一片都没有向量、或求和后模长为 0（互相抵消）时返回 null ——
 * 调用方据此把该会话排除在语义边/主题聚类之外。
 */
export function centroidOf(vectors: readonly Float32Array[]): Float32Array | null {
  const first = vectors[0];
  if (!first || first.length === 0) return null;
  const dim = first.length;
  const sum = new Float32Array(dim);
  let used = 0;
  for (const vec of vectors) {
    if (vec.length !== dim) continue;
    for (let i = 0; i < dim; i += 1) sum[i] = sum[i]! + vec[i]!;
    used += 1;
  }
  if (used === 0) return null;
  let norm = 0;
  for (let i = 0; i < dim; i += 1) norm += sum[i]! * sum[i]!;
  norm = Math.sqrt(norm);
  if (norm === 0) return null;
  for (let i = 0; i < dim; i += 1) sum[i] = sum[i]! / norm;
  return sum;
}

/* ══════════════ 语义相近边 ══════════════ */

interface CandidatePair {
  left: string;
  right: string;
  weight: number;
}

/**
 * 语义相近边：所有 ≥ 阈值的会话对按余弦降序，**贪心**加边且两端度数都不超过 topK。
 *
 * 为什么不是「两端各自 Top-K 取并集」：并集会让一个节点被别人的 Top-K 拉进
 * 超过 K 条边（如 5 个全同节点会得到 4 度），与「每个会话最多保留 K 条」矛盾。
 * 贪心 + 度数上限既守住上限，又优先保留相似度更高的边；同分按 id 字典序，结果确定。
 */
export function deriveSemanticEdges(
  sessions: readonly GraphSessionSeed[],
  threshold: number,
  topK: number
): KbGraphEdge[] {
  const withVec = sessions.filter(s => s.centroid);
  const candidates: CandidatePair[] = [];

  for (let i = 0; i < withVec.length; i += 1) {
    for (let j = i + 1; j < withVec.length; j += 1) {
      const a = withVec[i]!;
      const b = withVec[j]!;
      const weight = cosineSimilarity(a.centroid!, b.centroid!);
      if (!(weight >= threshold)) continue;
      const [left, right] =
        a.sessionId < b.sessionId ? [a.sessionId, b.sessionId] : [b.sessionId, a.sessionId];
      candidates.push({ left, right, weight });
    }
  }
  candidates.sort(
    (a, b) => b.weight - a.weight || a.left.localeCompare(b.left) || a.right.localeCompare(b.right)
  );

  const degree = new Map<string, number>();
  const edges: KbGraphEdge[] = [];
  for (const pair of candidates) {
    const leftDegree = degree.get(pair.left) ?? 0;
    const rightDegree = degree.get(pair.right) ?? 0;
    if (leftDegree >= topK || rightDegree >= topK) continue;
    degree.set(pair.left, leftDegree + 1);
    degree.set(pair.right, rightDegree + 1);
    edges.push({
      id: `e:sem:${pair.left}|${pair.right}`,
      source: sessionNodeId(pair.left),
      target: sessionNodeId(pair.right),
      kind: 'semantic',
      weight: round(pair.weight, 2),
    });
  }
  edges.sort((a, b) => a.id.localeCompare(b.id));
  return edges;
}

function addNeighbor<T extends { other: string; weight: number }>(
  map: Map<string, T[]>,
  id: string,
  neighbor: T
): void {
  const list = map.get(id);
  if (list) list.push(neighbor);
  else map.set(id, [neighbor]);
}

/* ══════════════ 主题聚类（标签传播） ══════════════ */

export interface TopicCluster {
  id: string;
  name: string;
  colorIndex: number;
  members: string[];
}

export interface TopicDerivation {
  clusters: TopicCluster[];
  /** sessionId → 归属主题（主主题权重 1，次主题按得分比 0.6–1） */
  assignments: Map<string, KbGraphTopicRef[]>;
}

interface TopicOptions {
  threshold: number;
  minSessions: number;
  topicLimit: number;
}

const LABEL_PROPAGATION_MAX_ITER = 20;
/** 次主题入选门槛：邻居标签得分至少是主标签的 60% */
const SECONDARY_TOPIC_RATIO = 0.6;

/**
 * 会话质心标签传播聚类。
 *
 * 确定性：节点按 sessionId 升序遍历、原地更新；得分相同取字典序更小的标签；
 * 同一份输入两次调用输出完全一致（闸门钉死）。
 */
export function clusterTopics(
  sessions: readonly GraphSessionSeed[],
  options: TopicOptions
): TopicDerivation {
  const withVec = sessions
    .filter(s => s.centroid)
    .slice()
    .sort((a, b) => a.sessionId.localeCompare(b.sessionId));
  if (withVec.length === 0) return { clusters: [], assignments: new Map() };

  const neighbors = buildNeighborMap(withVec, options.threshold);
  const labels = new Map<string, string>();
  for (const seed of withVec) labels.set(seed.sessionId, seed.sessionId);

  for (let iter = 0; iter < LABEL_PROPAGATION_MAX_ITER; iter += 1) {
    let changed = false;
    for (const seed of withVec) {
      const scores = labelScores(seed.sessionId, labels, neighbors);
      const best = pickBestLabel(scores, labels.get(seed.sessionId)!);
      if (best !== labels.get(seed.sessionId)) {
        labels.set(seed.sessionId, best);
        changed = true;
      }
    }
    if (!changed) break;
  }

  const groups = new Map<string, GraphSessionSeed[]>();
  for (const seed of withVec) {
    const label = labels.get(seed.sessionId)!;
    const members = groups.get(label);
    if (members) members.push(seed);
    else groups.set(label, [seed]);
  }

  const ordered = [...groups.entries()]
    .filter(([, members]) => members.length >= options.minSessions)
    .sort(
      (a, b) =>
        b[1].length - a[1].length || a[1][0]!.sessionId.localeCompare(b[1][0]!.sessionId)
    )
    .slice(0, Math.max(0, options.topicLimit));

  const topicIdByLabel = new Map<string, string>();
  const clusters: TopicCluster[] = ordered.map(([label, members], index) => {
    const id = `t:${index}`;
    topicIdByLabel.set(label, id);
    const texts = members.flatMap(m => m.texts);
    return {
      id,
      name: nameTopic(texts) || `主题 ${index + 1}`,
      colorIndex: index % KB_GRAPH_COLOR_SLOTS,
      members: members.map(m => m.sessionId),
    };
  });

  const assignments = buildAssignments(withVec, labels, neighbors, topicIdByLabel);
  return { clusters, assignments };
}

function buildNeighborMap(
  sessions: readonly GraphSessionSeed[],
  threshold: number
): Map<string, Array<{ other: string; weight: number }>> {
  const neighbors = new Map<string, Array<{ other: string; weight: number }>>();
  for (let i = 0; i < sessions.length; i += 1) {
    for (let j = i + 1; j < sessions.length; j += 1) {
      const a = sessions[i]!;
      const b = sessions[j]!;
      const weight = cosineSimilarity(a.centroid!, b.centroid!);
      if (!(weight >= threshold)) continue;
      addNeighbor(neighbors, a.sessionId, { other: b.sessionId, weight });
      addNeighbor(neighbors, b.sessionId, { other: a.sessionId, weight });
    }
  }
  return neighbors;
}

/**
 * 邻居标签得分（**不含自身权重**）。
 *
 * 早期版本把自身标签记为 1 分：当邻居相似度都在 0.999 量级时，每个节点
 * 都会以「1 > 0.999」保住自己的标签，传播一步都不动、所有团退化成单点。
 * 标准标签传播只用邻居得分，得分相同取字典序更小的标签（确定性）。
 */
function labelScores(
  sessionId: string,
  labels: ReadonlyMap<string, string>,
  neighbors: ReadonlyMap<string, ReadonlyArray<{ other: string; weight: number }>>
): Map<string, number> {
  const scores = new Map<string, number>();
  for (const neighbor of neighbors.get(sessionId) ?? []) {
    const label = labels.get(neighbor.other);
    if (!label) continue;
    scores.set(label, (scores.get(label) ?? 0) + neighbor.weight);
  }
  return scores;
}

function pickBestLabel(scores: ReadonlyMap<string, number>, current: string): string {
  let bestLabel = current;
  let bestScore = -Infinity;
  for (const [label, score] of scores) {
    const better =
      score > bestScore + 1e-9 || (Math.abs(score - bestScore) <= 1e-9 && label < bestLabel);
    if (better) {
      bestScore = score;
      bestLabel = label;
    }
  }
  return bestLabel;
}

function buildAssignments(
  sessions: readonly GraphSessionSeed[],
  labels: ReadonlyMap<string, string>,
  neighbors: ReadonlyMap<string, ReadonlyArray<{ other: string; weight: number }>>,
  topicIdByLabel: ReadonlyMap<string, string>
): Map<string, KbGraphTopicRef[]> {
  const assignments = new Map<string, KbGraphTopicRef[]>();
  for (const seed of sessions) {
    const label = labels.get(seed.sessionId)!;
    const primaryId = topicIdByLabel.get(label);
    if (!primaryId) continue; // 团太小不成主题
    const scores = labelScores(seed.sessionId, labels, neighbors);
    const primaryScore = scores.get(label) ?? 0;
    const list: KbGraphTopicRef[] = [{ id: primaryId, weight: 1 }];

    let secondary: { id: string; score: number } | null = null;
    for (const [otherLabel, score] of scores) {
      if (otherLabel === label) continue;
      const topicId = topicIdByLabel.get(otherLabel);
      if (!topicId) continue;
      if (!secondary || score > secondary.score || (score === secondary.score && topicId < secondary.id)) {
        secondary = { id: topicId, score };
      }
    }
    if (secondary && primaryScore > 0 && secondary.score / primaryScore >= SECONDARY_TOPIC_RATIO) {
      list.push({ id: secondary.id, weight: round(secondary.score / primaryScore, 2) });
    }
    assignments.set(seed.sessionId, list);
  }
  return assignments;
}

/* ══════════════ 主题命名（高频词） ══════════════ */

const ASCII_TOKEN_RE = /[a-z][a-z0-9_.-]{2,}/g;
const CJK_RUN_RE = /[\u3400-\u9fff]{2,}/g;

const STOPWORDS = new Set([
  '我们', '你们', '他们', '它们', '这个', '那个', '这些', '那些', '一个', '一些', '什么', '怎么',
  '这样', '那样', '这里', '那里', '时候', '现在', '已经', '还是', '只是', '就是', '不是', '没有',
  '可以', '需要', '应该', '可能', '如果', '因为', '所以', '但是', '然后', '而且', '或者', '以及',
  '进行', '通过', '使用', '支持', '相关', '所有', '每个', '之后', '之前', '当前', '内容', '部分',
  '情况', '方式', '方法', '问题', '方案', '设计', '实现', '处理', '结果', '数据', '信息', '功能',
  '关于', '对于', '由于', '根据', '包括', '主要', '同时', '另外', '此外', '比如', '例如', '一下',
  '一点', '一次', '一直', '一起', '不能', '不会', '不要', '还有', '关于', '这里', '那里', '时候',
  'the', 'and', 'for', 'with', 'this', 'that', 'from', 'http', 'https', 'www', 'com', 'org',
  'json', 'null', 'true', 'false', 'const', 'function', 'return', 'import', 'export', 'type',
  'let', 'var', 'async', 'await', 'error', 'test', 'tsx', 'npm', 'src',
]);

function extractTokens(text: string): string[] {
  const out: string[] = [];
  const lower = text.toLowerCase();
  for (const match of lower.matchAll(ASCII_TOKEN_RE)) {
    const token = match[0];
    if (token.length <= 24 && !STOPWORDS.has(token)) out.push(token);
  }
  for (const match of text.matchAll(CJK_RUN_RE)) {
    const chars = Array.from(match[0]);
    for (let size = 2; size <= 3; size += 1) {
      for (let i = 0; i + size <= chars.length; i += 1) {
        const token = chars.slice(i, i + size).join('');
        if (STOPWORDS.has(token)) continue;
        out.push(token);
      }
    }
  }
  return out;
}

/**
 * 给一个主题团起名：取团内文本中出现文档数最多、总频次最高的词（2–3 字中文或英文词）。
 * 没有候选时返回空串，由调用方回退「主题 N」。
 */
export function nameTopic(texts: readonly string[]): string {
  const docFreq = new Map<string, number>();
  const total = new Map<string, number>();
  for (const text of texts) {
    const tokens = extractTokens(text);
    for (const token of tokens) total.set(token, (total.get(token) ?? 0) + 1);
    for (const token of new Set(tokens)) docFreq.set(token, (docFreq.get(token) ?? 0) + 1);
  }
  if (total.size === 0) return '';
  const ranked = [...total.entries()].sort((a, b) => {
    const dfA = docFreq.get(a[0]) ?? 0;
    const dfB = docFreq.get(b[0]) ?? 0;
    return (
      dfB - dfA ||
      b[1] - a[1] ||
      a[0].length - b[0].length ||
      a[0].localeCompare(b[0])
    );
  });
  const best = ranked[0]?.[0] ?? '';
  return clipChars(best, 12).replace(/…$/, '');
}

/* ══════════════ 引用溯源边 ══════════════ */

export interface CitationDerivation {
  edges: KbGraphEdge[];
  citedBy: Map<string, number>;
  citesOut: Map<string, number>;
  /** 来源切片已不存在而丢弃的引用条数 */
  dropped: number;
}

export function deriveCitationEdges(
  citations: readonly GraphCitationSeed[],
  chunkSession: ReadonlyMap<string, string>,
  sessionIds: ReadonlySet<string>
): CitationDerivation {
  const agg = new Map<string, { citing: string; cited: string; count: number; snippet: string }>();
  let dropped = 0;

  for (const citation of citations) {
    const cited = chunkSession.get(citation.citationId);
    if (!cited) {
      dropped += 1;
      continue;
    }
    if (cited === citation.citingSessionId) continue; // 自引用不成边
    if (!sessionIds.has(citation.citingSessionId) || !sessionIds.has(cited)) continue;

    const key = `${citation.citingSessionId}\0${cited}`;
    const existing = agg.get(key);
    if (existing) {
      existing.count += 1;
      if (citation.snippet) existing.snippet = citation.snippet; // 事件按时间升序，后者更新
    } else {
      agg.set(key, {
        citing: citation.citingSessionId,
        cited,
        count: 1,
        snippet: citation.snippet,
      });
    }
  }

  const edges: KbGraphEdge[] = [];
  const citedBy = new Map<string, number>();
  const citesOut = new Map<string, number>();
  for (const key of [...agg.keys()].sort()) {
    const item = agg.get(key)!;
    edges.push({
      id: `e:cit:${item.citing}->${item.cited}`,
      source: sessionNodeId(item.citing),
      target: sessionNodeId(item.cited),
      kind: 'citation',
      weight: 1,
      count: item.count,
      reason: clipChars(item.snippet, 240),
    });
    citedBy.set(item.cited, (citedBy.get(item.cited) ?? 0) + item.count);
    citesOut.set(item.citing, (citesOut.get(item.citing) ?? 0) + item.count);
  }
  return { edges, citedBy, citesOut, dropped };
}

/* ══════════════ 组装 ══════════════ */

export function buildGraph(input: BuildGraphInput): GraphDerivation {
  const options: BuildGraphOptions = { ...DEFAULT_GRAPH_OPTIONS, ...input.options };
  const sorted = [...input.sessions].sort(compareSessions);
  const kept = sorted.slice(0, Math.max(1, options.limit));
  const truncated = sorted.length > kept.length;
  const keptIds = new Set(kept.map(s => s.sessionId));
  const vectorsUsable = options.vectorsEnabled && kept.some(s => s.centroid);

  const semanticEdges = vectorsUsable
    ? deriveSemanticEdges(kept, options.similarityThreshold, options.semanticTopK)
    : [];
  const topics = vectorsUsable
    ? clusterTopics(kept, {
        threshold: options.similarityThreshold,
        minSessions: options.topicMinSessions,
        topicLimit: options.topicLimit,
      })
    : { clusters: [], assignments: new Map<string, KbGraphTopicRef[]>() };
  const citations = deriveCitationEdges(input.citations, input.chunkSession, keptIds);

  const semanticDegree = new Map<string, number>();
  for (const edge of semanticEdges) {
    bump(semanticDegree, edge.source.slice(2));
    bump(semanticDegree, edge.target.slice(2));
  }

  const sessionNodes = kept.map(seed =>
    toSessionNode(seed, topics.assignments.get(seed.sessionId) ?? [], citations, semanticDegree)
  );
  const topicNodes: KbGraphTopicNode[] = topics.clusters.map(cluster => ({
    id: cluster.id,
    type: 'topic',
    name: cluster.name,
    colorIndex: cluster.colorIndex,
    sessionCount: cluster.members.length,
  }));
  const topicEdges = buildTopicEdges(topics.assignments, kept);
  const edges = [...topicEdges, ...semanticEdges, ...citations.edges];
  const orphans = sessionNodes.filter(node => node.orphan).length;

  return {
    degraded: { vectors: !vectorsUsable },
    nodes: [...sessionNodes, ...topicNodes],
    edges,
    stats: {
      sessions: sessionNodes.length,
      topics: topicNodes.length,
      edges: edges.length,
      orphans,
      droppedCitations: citations.dropped,
    },
    truncated,
  };
}

function bump(map: Map<string, number>, key: string): void {
  map.set(key, (map.get(key) ?? 0) + 1);
}

function toSessionNode(
  seed: GraphSessionSeed,
  topicRefs: KbGraphTopicRef[],
  citations: CitationDerivation,
  semanticDegree: ReadonlyMap<string, number>
): KbGraphSessionNode {
  const citedBy = citations.citedBy.get(seed.sessionId) ?? 0;
  const citesOut = citations.citesOut.get(seed.sessionId) ?? 0;
  return {
    id: sessionNodeId(seed.sessionId),
    type: 'session',
    sessionId: seed.sessionId,
    title: seed.title,
    kind: seed.kind,
    agents: [...seed.agents].sort(),
    workspaceKey: seed.workspaceKey,
    projectId: seed.projectId,
    chunkCount: seed.chunkCount,
    timeStart: seed.timeStart,
    timeEnd: seed.timeEnd,
    topics: topicRefs,
    citedBy,
    orphan: (semanticDegree.get(seed.sessionId) ?? 0) === 0 && citedBy === 0 && citesOut === 0,
  };
}

function buildTopicEdges(
  assignments: ReadonlyMap<string, KbGraphTopicRef[]>,
  sessions: readonly GraphSessionSeed[]
): KbGraphEdge[] {
  const edges: KbGraphEdge[] = [];
  for (const seed of sessions) {
    for (const ref of assignments.get(seed.sessionId) ?? []) {
      edges.push({
        id: `e:topic:${seed.sessionId}->${ref.id}`,
        source: sessionNodeId(seed.sessionId),
        target: ref.id,
        kind: 'topic',
        weight: ref.weight,
      });
    }
  }
  return edges;
}
