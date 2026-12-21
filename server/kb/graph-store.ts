/**
 * 知识库关系图谱（P0）数据读取层。
 *
 * 只读 kb.sqlite（切片 + 向量）与 chat.db（会话标题、kb_refs 事件），不写任何表。
 * 范围过滤只复用 search.ts 的 `resolveScopeContext + buildScopeWhere`，不另写 WHERE；
 * 隐私口径与检索一致：响应只有脱敏后的 title / summary / snippet，**没有 content**。
 */

import * as chatDb from '../db.js';
import { countChunkVectors, getKbDb, getScopePolicy, sha256 } from './store.js';
import {
  KB_VECTOR_PROVIDER_ID,
  deserializeVector,
  isVectorLayerEnabled,
} from './embedding.js';
import {
  DEFAULT_SCOPE,
  KB_VISIBLE_SQL,
  buildScopeWhere,
  resolveScopeContext,
  type KbScope,
} from './search.js';
import { safeSessionTitle } from './titles.js';
import { KB_MCP_ALLOWED_TOOL_IDS } from './tool.js';
import { buildTrace, type TraceCitationSeed } from './trace.js';
import { applyTopicNames, readTopicNames } from './topic-names.js';
import type { KbGraphTraceResponse } from '../../shared/kb-graph.js';
import { redactForStorage } from './redact.js';
import {
  buildGraph,
  centroidOf,
  type GraphCitationSeed,
  type GraphSessionSeed,
} from './graph.js';
import {
  KB_GRAPH_CHUNK_LIMIT,
  KB_GRAPH_DEFAULT_LIMIT,
  KB_GRAPH_MAX_LIMIT,
  type KbGraphChunksResponse,
  type KbGraphResponse,
} from '../../shared/kb-graph.js';

export interface GraphQueryOptions {
  sessionId: string;
  scope?: KbScope;
  limit?: number;
}

interface GraphChunkRow {
  id: string;
  session_id: string;
  agent_id: string | null;
  author_agent_id: string | null;
  workspace_key: string | null;
  project_id: string | null;
  source_kind: string;
  visibility: string;
  summary: string;
  time_start: string;
  time_end: string;
  indexed_at: string;
  vec: unknown;
  dim: number | null;
}

interface SessionAggregate {
  chunkCount: number;
  timeStart: string;
  timeEnd: string;
  workspaceKey: string | null;
  projectId: string | null;
  agents: Set<string>;
  texts: string[];
  vectors: Float32Array[];
  sourceKind: 'direct' | 'group';
}

/* ══════════════ 缓存（内存 LRU + 索引版本失效） ══════════════ */

const GRAPH_CACHE_MAX = 8;
const GRAPH_CACHE_TTL_MS = 60_000;

interface CacheEntry {
  key: string;
  at: number;
  value: KbGraphResponse;
}

let cache: CacheEntry[] = [];

/** 测试/排障用：清空图谱缓存。 */
export function clearGraphCache(): void {
  cache = [];
}

function cacheGet(key: string): KbGraphResponse | null {
  const index = cache.findIndex(entry => entry.key === key);
  if (index < 0) return null;
  const entry = cache[index]!;
  if (Date.now() - entry.at > GRAPH_CACHE_TTL_MS) {
    cache.splice(index, 1);
    return null;
  }
  cache.splice(index, 1);
  cache.push(entry); // 命中移到队尾（最近使用）
  return entry.value;
}

function cachePut(key: string, value: KbGraphResponse): void {
  const existing = cache.findIndex(entry => entry.key === key);
  if (existing >= 0) cache.splice(existing, 1);
  cache.push({ key, at: Date.now(), value });
  while (cache.length > GRAPH_CACHE_MAX) cache.shift();
}

/** 索引版本：切片数 + 最大 indexed_at + 向量数；任何一项变化都让缓存失效。 */
function indexVersion(): string {
  const row = getKbDb()
    .prepare(`SELECT COUNT(*) AS n, COALESCE(MAX(indexed_at), '') AS m FROM kb_chunks`)
    .get() as { n: number; m: string } | undefined;
  const vectorCount = countChunkVectors(KB_VECTOR_PROVIDER_ID);
  return sha256(`${row?.n ?? 0}|${row?.m ?? ''}|${vectorCount}`);
}

export function clampGraphLimit(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return KB_GRAPH_DEFAULT_LIMIT;
  return Math.min(KB_GRAPH_MAX_LIMIT, Math.max(1, Math.floor(value)));
}

function clampChunkLimit(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return KB_GRAPH_CHUNK_LIMIT;
  return Math.min(KB_GRAPH_CHUNK_LIMIT, Math.max(1, Math.floor(value)));
}

/* ══════════════ 脱敏小闸门 ══════════════ */

/** 摘要/片段出库前再扫一遍：能洗出东西就整条不要（与检索 fail-closed 同口径）。 */
function safeText(value: string): string {
  const result = redactForStorage(value);
  return result.redactedCount > 0 ? '' : result.text;
}

/* ══════════════ 读取 ══════════════ */

function loadChunkRows(whereSql: string, whereParams: string[]): GraphChunkRow[] {
  const db = getKbDb();
  return db
    .prepare(
      `
      SELECT c.id, c.session_id, c.agent_id, c.author_agent_id, c.workspace_key, c.project_id,
             c.source_kind, c.visibility, c.summary, c.time_start, c.time_end, c.indexed_at,
             v.vec AS vec, v.dim AS dim
      FROM kb_chunks c
      LEFT JOIN kb_sessions s ON s.session_id = c.session_id
      LEFT JOIN kb_vectors v ON v.chunk_id = c.id AND v.provider = ?
      WHERE ${KB_VISIBLE_SQL}
        AND c.is_excluded = 0
        AND COALESCE(s.index_enabled, 1) = 1
        AND (${whereSql})
      ORDER BY c.session_id ASC, c.time_end ASC, c.id ASC
    `
    )
    .all(KB_VECTOR_PROVIDER_ID, ...whereParams) as unknown as GraphChunkRow[];
}

function aggregateRows(
  rows: readonly GraphChunkRow[],
  vectorsEnabled: boolean
): { sessions: Map<string, SessionAggregate>; chunkSession: Map<string, string> } {
  const sessions = new Map<string, SessionAggregate>();
  const chunkSession = new Map<string, string>();

  for (const row of rows) {
    chunkSession.set(row.id, row.session_id);
    let agg = sessions.get(row.session_id);
    if (!agg) {
      agg = {
        chunkCount: 0,
        timeStart: row.time_start,
        timeEnd: row.time_end,
        workspaceKey: row.workspace_key,
        projectId: row.project_id,
        agents: new Set<string>(),
        texts: [],
        vectors: [],
        sourceKind: row.source_kind === 'group' ? 'group' : 'direct',
      };
      sessions.set(row.session_id, agg);
    }
    agg.chunkCount += 1;
    if (row.time_start < agg.timeStart) agg.timeStart = row.time_start;
    if (row.time_end > agg.timeEnd) agg.timeEnd = row.time_end;
    if (row.workspace_key) agg.workspaceKey = row.workspace_key;
    if (row.project_id) agg.projectId = row.project_id;
    if (row.agent_id) agg.agents.add(row.agent_id);
    if (row.author_agent_id) agg.agents.add(row.author_agent_id);
    if (row.source_kind === 'group') agg.sourceKind = 'group';

    const summary = safeText(row.summary);
    if (summary && agg.texts.length < 12) agg.texts.push(summary);
    if (vectorsEnabled && row.vec && row.dim) {
      const vec = deserializeVector(row.vec, Number(row.dim));
      if (vec) agg.vectors.push(vec);
    }
  }
  return { sessions, chunkSession };
}

function toSessionSeeds(
  aggregates: ReadonlyMap<string, SessionAggregate>,
  vectorsEnabled: boolean
): GraphSessionSeed[] {
  const titleCache = new Map<string, string | undefined>();
  const seeds: GraphSessionSeed[] = [];
  for (const [sessionId, agg] of aggregates) {
    const title = safeSessionTitle(sessionId, titleCache) ?? '（未命名会话）';
    seeds.push({
      sessionId,
      title,
      kind: agg.sourceKind === 'group' ? 'group' : 'direct',
      agents: [...agg.agents],
      workspaceKey: agg.workspaceKey,
      projectId: agg.projectId,
      chunkCount: agg.chunkCount,
      timeStart: agg.timeStart,
      timeEnd: agg.timeEnd,
      centroid: vectorsEnabled ? centroidOf(agg.vectors) : null,
      texts: [title, ...agg.texts],
    });
  }
  return seeds;
}

/* ══════════════ kb_refs 引用事件 ══════════════ */

function citationsFromBlocks(sessionId: string, blocksJson: string): GraphCitationSeed[] {
  try {
    const parsed = JSON.parse(blocksJson) as unknown;
    if (!Array.isArray(parsed)) return [];
    const out: GraphCitationSeed[] = [];
    for (const block of parsed) {
      if (!block || typeof block !== 'object') continue;
      const candidate = block as { type?: unknown; citations?: unknown };
      if (candidate.type !== 'kb_refs' || !Array.isArray(candidate.citations)) continue;
      for (const citation of candidate.citations) {
        if (!citation || typeof citation !== 'object') continue;
        const item = citation as { citationId?: unknown; snippet?: unknown };
        if (typeof item.citationId !== 'string' || !item.citationId) continue;
        out.push({
          citingSessionId: sessionId,
          citationId: item.citationId,
          snippet: typeof item.snippet === 'string' ? safeText(item.snippet) : '',
        });
      }
    }
    return out;
  } catch {
    return [];
  }
}

function readCitationSeeds(): GraphCitationSeed[] {
  const rows = chatDb
    .getDb()
    .prepare(
      `SELECT session_id, blocks FROM messages
       WHERE blocks LIKE '%kb_refs%'
       ORDER BY created_at ASC, id ASC`
    )
    .all() as unknown as Array<{ session_id: string; blocks: string }>;
  const out: GraphCitationSeed[] = [];
  for (const row of rows) out.push(...citationsFromBlocks(row.session_id, row.blocks));
  return out;
}

/* ══════════════ 入口 ══════════════ */

/**
 * 生成关系图谱（只读投影）。
 *
 * 抛错与检索同口径：`KbSearchError('unknown_session')`（路由映射 404）、
 * `KbScopeDeniedError`（路由映射 403，code 沿用 `knowledge_base_scope_denied`）。
 */
export function getKnowledgeGraph(options: GraphQueryOptions): KbGraphResponse {
  const scope = options.scope ?? DEFAULT_SCOPE;
  const limit = clampGraphLimit(options.limit);
  const policy = getScopePolicy();
  const context = resolveScopeContext(options.sessionId);
  const where = buildScopeWhere(scope, context, policy);

  const cacheKey = [
    where.applied,
    options.sessionId,
    limit,
    context.workspaceKey ?? '',
    context.projectId ?? '',
    indexVersion(),
  ].join('|');
  const cached = cacheGet(cacheKey);
  if (cached) return cached;

  const vectorsEnabled = isVectorLayerEnabled() && countChunkVectors(KB_VECTOR_PROVIDER_ID) > 0;
  const rows = loadChunkRows(where.sql, where.params);
  const { sessions, chunkSession } = aggregateRows(rows, vectorsEnabled);
  const seeds = toSessionSeeds(sessions, vectorsEnabled);
  const citations = readCitationSeeds();
  const derivation = buildGraph({
    sessions: seeds,
    citations,
    chunkSession,
    options: { limit, vectorsEnabled },
  });

  const response: KbGraphResponse = {
    scopeApplied: where.applied,
    layoutKey: `${where.applied}|${indexVersion()}`,
    generatedAt: new Date().toISOString(),
    degraded: derivation.degraded,
    nodes: applyTopicNames(derivation.nodes, readTopicNames()),
    edges: derivation.edges,
    stats: derivation.stats,
    truncated: derivation.truncated,
  };
  cachePut(cacheKey, response);
  return response;
}

/**
 * 聚焦视图的切片时序链（P1）。
 *
 * 范围口径与图谱完全一致：复用 `buildScopeWhere`，target 只是范围内的二次过滤，
 * 不能把视图“指”到范围外的会话。摘要二次脱敏，命中脱敏的整条丢掉（fail closed）。
 */
export function getGraphChunks(options: GraphQueryOptions & { target?: string }): KbGraphChunksResponse {
  const scope = options.scope ?? DEFAULT_SCOPE;
  const limit = clampChunkLimit(options.limit);
  const policy = getScopePolicy();
  const context = resolveScopeContext(options.sessionId);
  const where = buildScopeWhere(scope, context, policy);
  const target = options.target?.trim() || options.sessionId;

  const rows = loadChunkRows(`${where.sql} AND c.session_id = ?`, [...where.params, target]);
  rows.sort((a, b) => a.time_end.localeCompare(b.time_end) || a.id.localeCompare(b.id));
  const chunks = rows
    .map(row => ({
      id: row.id,
      sessionId: row.session_id,
      summary: safeText(row.summary),
      timeStart: row.time_start,
      timeEnd: row.time_end,
    }))
    .filter(chunk => chunk.summary.length > 0);
  const kept = chunks.slice(0, limit);
  return {
    scopeApplied: where.applied,
    sessionId: target,
    chunks: kept,
    truncated: chunks.length > kept.length,
  };
}

/* ══════════════ 引用溯源（P1） ══════════════ */

function parseBlocks(raw: string | null): unknown[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function citationFromObject(item: unknown): TraceCitationSeed[] {
  if (!item || typeof item !== 'object') return [];
  const ref = item as {
    citationId?: unknown;
    sessionId?: unknown;
    sessionTitle?: unknown;
    snippet?: unknown;
    score?: unknown;
  };
  if (typeof ref.citationId !== 'string' || typeof ref.sessionId !== 'string') return [];
  return [{
    citationId: ref.citationId,
    sessionId: ref.sessionId,
    sessionTitle: typeof ref.sessionTitle === 'string' ? ref.sessionTitle : undefined,
    snippet: typeof ref.snippet === 'string' ? safeText(ref.snippet) : '',
    score: typeof ref.score === 'number' && Number.isFinite(ref.score) ? ref.score : undefined,
  }];
}

function citationsFromBlock(block: unknown): TraceCitationSeed[] {
  if (!block || typeof block !== 'object') return [];
  const candidate = block as { type?: unknown; citations?: unknown };
  if (candidate.type !== 'kb_refs' || !Array.isArray(candidate.citations)) return [];
  return candidate.citations.flatMap(citationFromObject);
}

function searchCallFromBlock(block: unknown): { query: string; citations: TraceCitationSeed[] } | null {
  if (!block || typeof block !== 'object') return null;
  const candidate = block as {
    type?: unknown;
    name?: unknown;
    input?: unknown;
    output?: unknown;
  };
  if (candidate.type !== 'tool' || typeof candidate.name !== 'string') return null;
  if (!(KB_MCP_ALLOWED_TOOL_IDS as readonly string[]).includes(candidate.name)) return null;
  const input = (candidate.input ?? {}) as { query?: unknown };
  const query = typeof input.query === 'string' ? safeText(input.query) : '';
  try {
    const output = JSON.parse(String(candidate.output ?? '')) as { hits?: unknown };
    if (!Array.isArray(output.hits)) return { query, citations: [] };
    return { query, citations: output.hits.flatMap(citationFromObject) };
  } catch {
    return { query, citations: [] };
  }
}

/**
 * 一轮对话的溯源链：优先取 Agent 主动调用的 kb.search 工具事件，
 * 没有则回落到首轮注入的 kb_refs 事件。两者都只是脱敏后的元数据。
 */
export function getGraphTrace(options: GraphQueryOptions): KbGraphTraceResponse {
  const scope = options.scope ?? DEFAULT_SCOPE;
  const policy = getScopePolicy();
  const context = resolveScopeContext(options.sessionId);
  const where = buildScopeWhere(scope, context, policy);

  const db = chatDb.getDb();
  const questionRow = db
    .prepare(
      `SELECT content FROM messages
       WHERE session_id = ? AND role = 'user'
       ORDER BY created_at DESC, id DESC LIMIT 1`
    )
    .get(options.sessionId) as { content: string } | undefined;
  const blockRows = db
    .prepare(
      `SELECT blocks FROM messages
       WHERE session_id = ? ORDER BY created_at ASC, id ASC`
    )
    .all(options.sessionId) as unknown as Array<{ blocks: string | null }>;
  const blocks = blockRows.flatMap(row => parseBlocks(row.blocks));
  const call = blocks.map(searchCallFromBlock).find(item => item !== null);
  const citations = call?.citations.length
    ? call.citations
    : blocks.flatMap(citationsFromBlock);
  const titleCache = new Map<string, string | undefined>();
  const withTitles = citations.map(citation => ({
    ...citation,
    sessionTitle: safeSessionTitle(citation.sessionId, titleCache) ?? citation.sessionTitle,
  }));

  return buildTrace(options.sessionId, {
    question: safeText(questionRow?.content ?? ''),
    query: call?.query ?? '',
    scopeApplied: where.applied,
    citations: withTitles,
  });
}
