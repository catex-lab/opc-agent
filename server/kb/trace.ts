/**
 * 知识库引用溯源（P1）：把一轮对话压成固定五拍的只读回放链。
 *
 * 纯函数层：不读数据库、不读环境变量；输入是已经脱敏/截断好的种子，输出
 * 固定长度的 steps。回放 UI 只按 `KB_GRAPH_TRACE_STEPS` 顺序逐拍显示，
 * 未到步的节点在界面上根本不渲染，避免提前泄漏来源信息。
 */

import {
  KB_GRAPH_TRACE_STEPS,
  type KbGraphTraceResponse,
  type KbTraceStep,
} from '../../shared/kb-graph.js';
import { clipChars } from './text.js';

export interface TraceCitationSeed {
  citationId: string;
  sessionId: string;
  sessionTitle?: string;
  snippet: string;
  score?: number;
}

export interface TraceSeed {
  question: string;
  query: string;
  scopeApplied: string;
  citations: TraceCitationSeed[];
}

/** 五拍缺数据时仍保留占位（detail 明说没记录），但 complete=false。 */
export function buildTrace(sessionId: string, seed: TraceSeed): KbGraphTraceResponse {
  const first = seed.citations[0];
  const score = typeof first?.score === 'number' && Number.isFinite(first.score)
    ? first.score
    : null;
  const byKind: Record<string, KbTraceStep> = {
    question: {
      kind: 'question',
      label: '本轮提问',
      detail: clipChars(seed.question, 120) || '未记录本轮提问',
    },
    search: {
      kind: 'search',
      label: '首轮注入 · kb.search',
      detail: `${seed.scopeApplied || '未知范围'} · ${seed.query || '未记录检索词'}`,
    },
    hit: {
      kind: 'hit',
      label: '命中片段',
      detail: clipChars(first?.snippet ?? '', 160) || '本轮没有可展示的片段',
      citationId: first?.citationId,
    },
    score: {
      kind: 'score',
      label: '命中相似度',
      detail: score === null ? '事件未携带相似度' : `余弦相似度 ${score.toFixed(3)}`,
      ...(score === null ? {} : { score }),
    },
    source: {
      kind: 'source',
      label: '来源会话',
      detail: first?.sessionTitle || first?.sessionId || '未记录来源会话',
      ...(first?.sessionId ? { nodeId: `s:${first.sessionId}` } : {}),
    },
  };
  return {
    sessionId,
    steps: KB_GRAPH_TRACE_STEPS.map(kind => byKind[kind]),
    complete: Boolean(first?.citationId && first.sessionId),
  };
}
