/**
 * 知识库关系图谱 —— 数据请求与错误映射。
 *
 * 复用 `kbApi.ts` 的请求封装（统一解析 `{ error, code }` 错误体并抛
 * `KbApiError`），这里只负责拼查询参数、把错误码翻成用户能看懂的话。
 */

import type {
  KbGraphChunksResponse,
  KbGraphResponse,
  KbGraphScope,
  KbGraphTraceResponse,
  KbTopicNamesResponse,
} from '../../../../shared/kb-graph';
import { KB_GRAPH_ERROR_CODES } from '../../../../shared/kb-graph';
import { KbApiError, request } from '../kbApi';

export interface FetchKbGraphOptions {
  sessionId: string;
  scope: KbGraphScope;
  /** 1–200 的整数；缺省由服务端取默认值 200 */
  limit?: number;
  signal?: AbortSignal;
}

/** 错误码 → 文案；`knowledge_base_scope_denied` 与检索同码（不另造）。 */
export const GRAPH_ERROR_COPY: Record<string, string> = {
  knowledge_base_scope_denied: '当前范围未开启，请先在知识库设置中开启对应范围',
  [KB_GRAPH_ERROR_CODES.badParam]: '图谱请求参数不合法',
  [KB_GRAPH_ERROR_CODES.sessionNotFound]: '当前会话不存在或已被删除',
  [KB_GRAPH_ERROR_CODES.failed]: '图谱生成失败，请稍后重试',
};

export const GRAPH_FALLBACK_ERROR_COPY = '图谱加载失败，请稍后重试';

export function fetchKbGraph(options: FetchKbGraphOptions): Promise<KbGraphResponse> {
  const params = new URLSearchParams();
  params.set('sessionId', options.sessionId);
  params.set('scope', options.scope);
  if (typeof options.limit === 'number' && Number.isFinite(options.limit)) {
    params.set('limit', String(Math.trunc(options.limit)));
  }
  return request<KbGraphResponse>(`/api/kb/graph?${params.toString()}`, {
    signal: options.signal,
  });
}

/** 主题重命名：key 是自动名，value 为空表示恢复该主题默认名。 */
export function fetchTopicNames(signal?: AbortSignal): Promise<KbTopicNamesResponse> {
  return request<KbTopicNamesResponse>('/api/kb/graph/topic-names', { signal });
}

export function putTopicName(name: string, value: string): Promise<KbTopicNamesResponse> {
  return request<KbTopicNamesResponse>('/api/kb/graph/topic-names', {
    method: 'PUT',
    body: JSON.stringify({ name, value }),
  });
}

export function resetKbTopicNames(): Promise<KbTopicNamesResponse> {
  return request<KbTopicNamesResponse>('/api/kb/graph/topic-names/reset', { method: 'POST' });
}

/** 聚焦视图的切片时序链；target 缺省为本会话，范围口径与图谱一致。 */
export function fetchKbGraphChunks(options: {
  sessionId: string;
  scope: KbGraphScope;
  target?: string;
  limit?: number;
  signal?: AbortSignal;
}): Promise<KbGraphChunksResponse> {
  const params = new URLSearchParams();
  params.set('sessionId', options.sessionId);
  params.set('scope', options.scope);
  if (options.target) params.set('target', options.target);
  if (typeof options.limit === 'number' && Number.isFinite(options.limit)) {
    params.set('limit', String(Math.trunc(options.limit)));
  }
  return request<KbGraphChunksResponse>(`/api/kb/graph/chunks?${params.toString()}`, {
    signal: options.signal,
  });
}

/** 引用溯源回放的固定五拍链。 */
export function fetchKbGraphTrace(options: {
  sessionId: string;
  scope: KbGraphScope;
  signal?: AbortSignal;
}): Promise<KbGraphTraceResponse> {
  const params = new URLSearchParams();
  params.set('sessionId', options.sessionId);
  params.set('scope', options.scope);
  return request<KbGraphTraceResponse>(`/api/kb/graph/trace?${params.toString()}`, {
    signal: options.signal,
  });
}

export function isAbortError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    (error as { name?: unknown }).name === 'AbortError'
  );
}

/**
 * 把请求异常翻成界面文案：
 *   - 已知错误码 → 固定中文文案；
 *   - 其他 KbApiError → 服务端 `error` 字段（或 HTTP 状态兜底）；
 *   - 非 KbApiError（断网、解析失败等）→ 通用兜底。
 */
export function describeGraphError(error: unknown): string {
  if (error instanceof KbApiError) {
    const mapped = error.code ? GRAPH_ERROR_COPY[error.code] : undefined;
    if (mapped) return mapped;
    return error.message || GRAPH_FALLBACK_ERROR_COPY;
  }
  if (error instanceof Error && error.message) return error.message;
  return GRAPH_FALLBACK_ERROR_COPY;
}
