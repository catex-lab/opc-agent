/**
 * 知识库关系图谱（P0）验证。
 *
 * 覆盖三层：
 *   [A] 纯函数层（不碰数据库）：质心、语义边阈值/Top-K、主题聚类与命名、
 *       引用边聚合/丢弃、孤立判定、截断、降级、确定性、无 content 字段；
 *   [C] 前端纯函数：搜索 DSL（agent:/topic:/is:orphan、非法语法回退纯文本）、
 *       可见性筛选与统计派生、高亮邻接与透明度、主题色槽/半径/标签模型；
 *   [B] 真服务端 e2e（独立 OPC_DATA_DIR + 随机端口）：范围 403 与检索同码、
 *       400/404 参数校验、响应无 content 全文、标题脱敏、禁用会话即时消失
 *       （缓存失效）、limit 截断、引用边 ×N。
 *
 * 运行：npx tsx scripts/verify-kb-graph.ts
 */

import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import type { GraphSessionSeed } from '../server/kb/graph.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'opc-kb-graph-verify-'));
process.env.OPC_DATA_DIR = DATA_DIR;
console.log(`临时数据目录: ${DATA_DIR}`);

let checks = 0;
const failures: string[] = [];

function ok(name: string, condition: boolean, detail = ''): void {
  checks += 1;
  if (condition) {
    console.log(`  PASS  ${name}`);
  } else {
    console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
    failures.push(name);
  }
}

function section(title: string): void {
  console.log(`\n[${title}]`);
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode != null) return;
  try {
    child.kill();
  } catch {
    /* ignore */
  }
  await Promise.race([
    new Promise<void>(resolve => child.once('exit', () => resolve())),
    new Promise<void>(resolve => setTimeout(resolve, 3000)),
  ]);
}

/* ══════════════ [A] 纯函数层 ══════════════ */

function unitAt(deg: number): Float32Array {
  const rad = (deg * Math.PI) / 180;
  return new Float32Array([Math.cos(rad), Math.sin(rad)]);
}

async function runPureChecks(): Promise<void> {
  const graph = await import('../server/kb/graph.js');
  const embedding = await import('../server/kb/embedding.js');
  const trace = await import('../server/kb/trace.js');

  const seed = (
    id: string,
    deg: number | null,
    extra: Partial<GraphSessionSeed> = {}
  ): GraphSessionSeed => ({
    sessionId: id,
    title: id,
    kind: 'direct',
    agents: [],
    workspaceKey: 'ws',
    projectId: null,
    chunkCount: 1,
    timeStart: '2026-12-01T00:00:00.000Z',
    timeEnd: '2026-12-01T00:00:00.000Z',
    centroid: deg === null ? null : unitAt(deg),
    texts: [],
    ...extra,
  });

  /* ── 1. 质心 ── */
  section('A1 质心 centroidOf');
  ok('空输入返回 null', graph.centroidOf([]) === null);
  const same = graph.centroidOf([new Float32Array([3, 0]), new Float32Array([1, 0])]);
  ok(
    '同向向量取均值再归一化',
    same !== null && Math.abs(same[0]! - 1) < 1e-6 && Math.abs(same[1]!) < 1e-6,
    String(same)
  );
  ok(
    '互相抵消（模长 0）返回 null',
    graph.centroidOf([new Float32Array([1, 0]), new Float32Array([-1, 0])]) === null
  );
  ok(
    '维度不一致的向量被跳过',
    (() => {
      const c = graph.centroidOf([new Float32Array([1, 0]), new Float32Array([0, 1, 0])]);
      return c !== null && c.length === 2 && Math.abs(c[0]! - 1) < 1e-6;
    })()
  );

  /* ── 2. 语义边 ── */
  section('A2 语义相近边 deriveSemanticEdges');
  const threshold = embedding.KB_VECTOR_MIN_SIMILARITY;
  ok('默认阈值复用检索常量 0.3', threshold === 0.3 && graph.DEFAULT_GRAPH_OPTIONS.similarityThreshold === threshold);

  const tri = graph.deriveSemanticEdges(
    [seed('a', 0), seed('b', 60), seed('c', 75)],
    threshold,
    3
  );
  const triPairs = tri.map(e => `${e.source}->${e.target}`).sort();
  ok(
    '阈值边界：0.5 连、0.259 不连、0.966 连',
    JSON.stringify(triPairs) === JSON.stringify(['s:a->s:b', 's:b->s:c']),
    JSON.stringify(triPairs)
  );
  ok('边 weight 保留两位小数（0.5 / 0.97）', tri.every(e => Number.isInteger(e.weight * 100)));

  const boundary = graph.deriveSemanticEdges([seed('x', 0), seed('y', 72)], threshold, 3);
  ok('恰好 0.309 ≥ 0.3 连边', boundary.length === 1, JSON.stringify(boundary));
  const below = graph.deriveSemanticEdges([seed('x', 0), seed('y', 75)], threshold, 3);
  ok('0.259 < 0.3 不连边', below.length === 0, JSON.stringify(below));

  const rounded = graph.deriveSemanticEdges([seed('p', 0), seed('q', 45)], threshold, 3);
  ok('0.7071 四舍五入为 0.71', rounded.length === 1 && rounded[0]!.weight === 0.71, JSON.stringify(rounded));

  const many = Array.from({ length: 5 }, (_, i) => seed(`n${i + 1}`, 0));
  const trimmed = graph.deriveSemanticEdges(many, threshold, 2);
  const degree = new Map<string, number>();
  for (const edge of trimmed) {
    degree.set(edge.source, (degree.get(edge.source) ?? 0) + 1);
    degree.set(edge.target, (degree.get(edge.target) ?? 0) + 1);
  }
  ok(
    '贪心 + 度数上限：5 个全同节点每点度数 ≤2（留 4 条边）',
    trimmed.length === 4 && [...degree.values()].every(d => d <= 2) && degree.size === 5,
    JSON.stringify({ count: trimmed.length, ids: trimmed.map(e => e.id), degree: [...degree.entries()] })
  );
  ok(
    '无向量节点不参与语义边',
    graph.deriveSemanticEdges([seed('v1', 0), seed('v2', null)], threshold, 3).length === 0
  );
  ok(
    '边 id 与节点 id 形态固定',
    trimmed.every(e => e.id.startsWith('e:sem:') && e.source.startsWith('s:') && e.kind === 'semantic')
  );

  /* ── 3. 主题聚类与命名 ── */
  section('A3 主题聚类 clusterTopics');
  const twoGroups = [
    seed('a1', 0),
    seed('a2', 1),
    seed('a3', 2),
    seed('b1', 180),
    seed('b2', 181),
    seed('b3', 182),
  ];
  const clustered = graph.clusterTopics(twoGroups, { threshold, minSessions: 2, topicLimit: 30 });
  ok('两组各 3 个会话 → 2 个主题', clustered.clusters.length === 2, JSON.stringify(clustered.clusters));
  ok(
    '主题 id / colorIndex 稳定',
    clustered.clusters[0]!.id === 't:0' &&
      clustered.clusters[0]!.colorIndex === 0 &&
      clustered.clusters[1]!.id === 't:1' &&
      clustered.clusters[1]!.colorIndex === 1
  );
  ok(
    '空文本回退「主题 N」',
    clustered.clusters[0]!.name === '主题 1' && clustered.clusters[1]!.name === '主题 2',
    JSON.stringify(clustered.clusters.map(c => c.name))
  );
  ok(
    '每个成员都拿到主主题权重 1',
    twoGroups.every(s => clustered.assignments.get(s.sessionId)?.[0]?.weight === 1)
  );
  ok(
    '同一份输入两次输出完全一致（确定性）',
    JSON.stringify(graph.clusterTopics(twoGroups, { threshold, minSessions: 2, topicLimit: 30 })) ===
      JSON.stringify(clustered)
  );

  const withLone = [...twoGroups, seed('solo', 90)];
  const loneCluster = graph.clusterTopics(withLone, { threshold, minSessions: 2, topicLimit: 30 });
  ok(
    '单成员团不成主题、不分配',
    loneCluster.assignments.get('solo') === undefined && loneCluster.clusters.every(c => c.members.length >= 2)
  );

  const capped = graph.clusterTopics(twoGroups, { threshold, minSessions: 2, topicLimit: 1 });
  ok('topicLimit 截断主题数', capped.clusters.length === 1);
  ok(
    '聚类只用有质心的会话',
    graph.clusterTopics([seed('a', 0), seed('b', null)], { threshold, minSessions: 2, topicLimit: 30 })
      .clusters.length === 0
  );

  section('A4 主题命名 nameTopic');
  ok(
    '英文高频词按文档数/长度选出',
    graph.nameTopic(['streaming replay pipeline', 'streaming replay cache', 'streaming replay test']) === 'replay'
  );
  ok('停用词不参与命名', graph.nameTopic(['the and for', 'the and for']) === '');
  ok('空文本返回空串', graph.nameTopic([]) === '');
  const zhName = graph.nameTopic(['并发写冲突排查', '并发写冲突复盘', '并发写冲突修复']);
  ok(
    '中文 2-3 字高频词被选出',
    ['并发', '发写', '写冲', '冲突'].includes(zhName),
    zhName
  );

  /* ── 4. 引用边 ── */
  section('A5 引用溯源边 deriveCitationEdges');
  const chunkSession = new Map([
    ['c1', 'sessB'],
    ['c2', 'sessB'],
    ['c3', 'sessA'],
  ]);
  const citations = [
    { citingSessionId: 'sessA', citationId: 'c1', snippet: 'first' },
    { citingSessionId: 'sessA', citationId: 'c1', snippet: 'second' },
    { citingSessionId: 'sessA', citationId: 'c2', snippet: '' },
    { citingSessionId: 'sessA', citationId: 'c3', snippet: 'self' },
    { citingSessionId: 'sessA', citationId: 'missing', snippet: 'gone' },
    { citingSessionId: 'sessOut', citationId: 'c1', snippet: 'out' },
  ];
  const cited = graph.deriveCitationEdges(citations, chunkSession, new Set(['sessA', 'sessB']));
  ok('同一对会话聚合为一条边', cited.edges.length === 1, JSON.stringify(cited.edges));
  const citEdge = cited.edges[0]!;
  ok(
    'count 累计 3 次、weight=1、带箭头方向',
    citEdge.count === 3 && citEdge.weight === 1 && citEdge.source === 's:sessA' && citEdge.target === 's:sessB',
    JSON.stringify(citEdge)
  );
  ok('reason 取最新非空片段', citEdge.reason === 'second', citEdge.reason);
  ok('citedBy / citesOut 按次数累计', cited.citedBy.get('sessB') === 3 && cited.citesOut.get('sessA') === 3);
  ok('来源切片缺失的引用被丢弃并计数', cited.dropped === 1, String(cited.dropped));
  ok('自引用不成边', !cited.edges.some(e => e.source === e.target));

  /* ── 5. 组装 buildGraph ── */
  section('A6 组装 buildGraph');
  const seeds = [
    seed('s1', 0, { chunkCount: 5, timeEnd: '2026-12-05T00:00:00.000Z' }),
    seed('s2', 0, { chunkCount: 3, timeEnd: '2026-12-04T00:00:00.000Z' }),
    seed('s3', 180, { chunkCount: 2, timeEnd: '2026-12-03T00:00:00.000Z' }),
    seed('s4', null, { chunkCount: 1, timeEnd: '2026-12-02T00:00:00.000Z' }),
  ];
  const input = {
    sessions: seeds,
    citations: [{ citingSessionId: 's1', citationId: 'c9', snippet: '被引片段' }],
    chunkSession: new Map([['c9', 's3']]),
  };
  const full = graph.buildGraph(input);
  const fullSessions = full.nodes.filter(n => n.type === 'session');
  const fullTopics = full.nodes.filter(n => n.type === 'topic');
  ok('会话节点 4 + 主题节点 1', fullSessions.length === 4 && fullTopics.length === 1);
  ok(
    'stats 与节点/边一致',
    full.stats.sessions === 4 &&
      full.stats.topics === 1 &&
      full.stats.edges === full.edges.length &&
      full.stats.orphans === fullSessions.filter(n => n.orphan).length,
    JSON.stringify(full.stats)
  );
  ok('边：主题 2 + 语义 1 + 引用 1 = 4', full.edges.length === 4, JSON.stringify(full.edges.map(e => e.id)));
  ok(
    '孤立会话只算无语义边且无引用进出的（s4）',
    fullSessions.filter(n => n.orphan).map(n => n.sessionId).join(',') === 's4'
  );
  const s3Node = fullSessions.find(n => n.sessionId === 's3')!;
  ok('被引用会话 citedBy=1 且不算孤立', s3Node.citedBy === 1 && !s3Node.orphan);
  ok(
    '节点 id 唯一、边 id 唯一',
    new Set(full.nodes.map(n => n.id)).size === full.nodes.length &&
      new Set(full.edges.map(e => e.id)).size === full.edges.length
  );
  ok('输出不含 content 字段', !JSON.stringify(full).includes('"content"'));

  const limited = graph.buildGraph({ ...input, options: { limit: 2 } });
  ok(
    'limit 截断：只留切片最多的 s1/s2，truncated=true',
    limited.truncated === true &&
      limited.stats.sessions === 2 &&
      limited.nodes.filter(n => n.type === 'session').every(n => n.sessionId !== 's3' && n.sessionId !== 's4')
  );
  ok('截断后的引用边指向范围外会话 → 跳过且不计 dropped', limited.stats.droppedCitations === 0);

  const degraded = graph.buildGraph({ ...input, options: { vectorsEnabled: false } });
  ok(
    '向量不可用：degraded.vectors=true、无语义边与主题',
    degraded.degraded.vectors === true &&
      degraded.stats.topics === 0 &&
      !degraded.edges.some(e => e.kind === 'semantic' || e.kind === 'topic')
  );
  ok('降级后仅剩引用边，孤立判定按无引用口径', degraded.stats.orphans === 2, JSON.stringify(degraded.stats));

  const withDropped = graph.buildGraph({
    ...input,
    citations: [...input.citations, { citingSessionId: 's1', citationId: 'gone', snippet: '' }],
  });
  ok('缺失切片的引用计入 droppedCitations', withDropped.stats.droppedCitations === 1);

  /* ── A8 溯源五拍（P1） ── */
  section('A8 引用溯源固定链路');
  const traced = trace.buildTrace('s-alpha', {
    question: '图谱里哪些会话讲过语义边？',
    query: '语义边',
    scopeApplied: 'workspace',
    citations: [
      {
        citationId: 'c1',
        sessionId: 's-beta',
        sessionTitle: '图谱语义边与引用溯源',
        snippet: '按余弦阈值过滤语义边',
        score: 0.812345,
      },
    ],
  });
  ok(
    '固定五拍且顺序不漂',
    traced.steps.map(step => step.kind).join(',') ===
      'question,search,hit,score,source',
    traced.steps.map(step => step.kind).join(',')
  );
  ok(
    '提问 / 检索 / 命中 / 相似度 / 来源各拍都有可读 detail',
    traced.steps[0]!.detail.includes('语义边') &&
      traced.steps[1]!.detail.includes('workspace') &&
      traced.steps[2]!.detail.includes('余弦阈值') &&
      traced.steps[3]!.detail.includes('0.812') &&
      traced.steps[4]!.detail.includes('图谱语义边'),
    traced.steps.map(step => step.detail).join(' | ')
  );
  ok(
    '来源拍带可定位的 nodeId，完整链路标记 complete',
    traced.steps[4]!.nodeId === 's:s-beta' && traced.complete === true
  );
  ok(
    '相似度拍把分数原样带出（UI 不必再解析文案）',
    traced.steps[3]!.score === 0.812345
  );
  const emptyTrace = trace.buildTrace('s-alpha', {
    question: '',
    query: '',
    scopeApplied: 'session',
    citations: [],
  });
  ok(
    '没有引用事件时仍是五拍占位但 complete=false',
    emptyTrace.steps.length === 5 &&
      emptyTrace.complete === false &&
      emptyTrace.steps.every(step => step.detail.length > 0),
    JSON.stringify(emptyTrace.steps.map(step => step.detail))
  );
}

/* ══════════════ [C] 前端纯函数（筛选 / DSL / 高亮 / 模型） ══════════════ */

async function runFrontendPureChecks(): Promise<void> {
  const filterMod = await import('../src/components/kb/graph/graphFilter.js');
  const modelMod = await import('../src/components/kb/graph/graphModel.js');
  const layoutMod = await import('../src/components/kb/graph/graphLayout.js');
  const paletteMod = await import('../src/components/kb/graph/graphPalette.js');
  const focusMod = await import('../src/components/kb/graph/graphFocus.js');
  const timelineMod = await import('../src/components/kb/graph/graphTimeline.js');
  const layoutMemMod = await import('../src/components/kb/graph/graphLayoutMemory.js');

  const topicNode = (id: string, name: string, colorIndex: number, sessionCount: number) => ({
    id,
    type: 'topic' as const,
    name,
    colorIndex,
    sessionCount,
  });
  const sessionNode = (
    id: string,
    title: string,
    agents: string[],
    topics: Array<[string, number]>,
    orphan = false
  ) => ({
    id: `s:${id}`,
    type: 'session' as const,
    sessionId: id,
    title,
    kind: 'direct' as const,
    agents,
    workspaceKey: 'ws',
    projectId: null,
    chunkCount: 5,
    timeStart: '2026-12-20T00:00:00.000Z',
    timeEnd: '2026-12-20T01:00:00.000Z',
    topics: topics.map(([tid, weight]) => ({ id: tid, weight })),
    citedBy: 0,
    orphan,
  });
  const edge = (
    id: string,
    source: string,
    target: string,
    kind: 'topic' | 'semantic' | 'citation',
    weight: number,
    extra: Record<string, unknown> = {}
  ) => ({ id, source, target, kind, weight, ...extra });

  const t1 = topicNode('t:1', '流式与渲染', 0, 2);
  const t2 = topicNode('t:2', '打包与发布', 1, 1);
  const t3 = topicNode('t:3', '界面与设计', 2, 2);
  const s1 = sessionNode('s1', '流式 首字延迟', ['codex', 'claude'], [['t:1', 1]]);
  const s2 = sessionNode('s2', '打包三系统资产', ['claude'], [['t:2', 1]]);
  const s3 = sessionNode('s3', '孤立的小实验', ['qoder'], [['t:3', 1]], true);
  const s4 = sessionNode('s4', '跨主题界面流式', ['codex'], [
    ['t:3', 1],
    ['t:1', 0.6],
  ]);
  const nodes = [t1, t2, t3, s1, s2, s3, s4];
  const edges = [
    edge('e:topic:s:s1->t:1', 's:s1', 't:1', 'topic', 1),
    edge('e:topic:s:s2->t:2', 's:s2', 't:2', 'topic', 1),
    edge('e:topic:s:s3->t:3', 's:s3', 't:3', 'topic', 1),
    edge('e:topic:s:s4->t:3', 's:s4', 't:3', 'topic', 1),
    edge('e:topic:s:s4->t:1', 's:s4', 't:1', 'topic', 0.6),
    edge('e:sem:s:s1|s:s4', 's:s1', 's:s4', 'semantic', 0.5),
    edge('e:cit:s:s2->s:s1', 's:s2', 's:s1', 'citation', 1, { count: 2, reason: '片段' }),
  ];
  const graph = { nodes, edges };
  const agentNames = { codex: 'Codex', claude: 'Claude', qoder: 'Qoder' };
  const ids = (set: Set<string> | null) => (set ? [...set].sort() : null);

  /* ── C1 DSL 解析 ── */
  section('C1 搜索 DSL 解析');
  const pAgent = filterMod.parseGraphQuery('agent:codex');
  ok('agent:codex → agents=[codex]', pAgent.agents.join(',') === 'codex' && !pAgent.empty);
  const pTopic = filterMod.parseGraphQuery('topic:流式');
  ok('topic:流式 → topics=[流式]', pTopic.topics.join(',') === '流式');
  const pOrphan = filterMod.parseGraphQuery('is:orphan');
  ok('is:orphan → onlyOrphans=true', pOrphan.onlyOrphans && pOrphan.texts.length === 0);
  const pCombo = filterMod.parseGraphQuery('agent:codex topic:流式 is:orphan');
  ok(
    '组合条件全部解析',
    pCombo.agents.join(',') === 'codex' &&
      pCombo.topics.join(',') === '流式' &&
      pCombo.onlyOrphans === true &&
      pCombo.texts.length === 0
  );
  const pBadIs = filterMod.parseGraphQuery('is:bogus');
  ok(
    'is:bogus 非法 → 整词回退纯文本并记入 fallback',
    pBadIs.onlyOrphans === false &&
      pBadIs.texts.join(',') === 'is:bogus' &&
      pBadIs.fallback.join(',') === 'is:bogus'
  );
  const pBadAgent = filterMod.parseGraphQuery('agent:');
  ok(
    'agent: 缺值 → 回退纯文本',
    pBadAgent.agents.length === 0 &&
      pBadAgent.texts.join(',') === 'agent:' &&
      pBadAgent.fallback.join(',') === 'agent:'
  );
  const pUnknown = filterMod.parseGraphQuery('foo:bar');
  ok(
    '未知键 foo:bar → 纯文本且不记 fallback',
    pUnknown.texts.join(',') === 'foo:bar' && pUnknown.fallback.length === 0
  );
  const pQuoted = filterMod.parseGraphQuery('"流式 首字"');
  ok('双引号保留空格 → texts=[流式 首字]', pQuoted.texts.join(',') === '流式 首字');
  const pEmpty = filterMod.parseGraphQuery('   ');
  ok('空白查询 → empty=true', pEmpty.empty === true);
  const pUpper = filterMod.parseGraphQuery('AGENT:Codex');
  ok('大小写不敏感 → agents=[codex]', pUpper.agents.join(',') === 'codex');

  /* ── C2 搜索命中（只高亮不隐藏） ── */
  section('C2 搜索命中集合');
  const ctx = filterMod.buildQueryContext(nodes, agentNames);
  const matchIds = (q: string) =>
    ids(filterMod.computeSearchMatches(nodes, filterMod.parseGraphQuery(q), ctx));
  ok('agent:codex → s1/s4', JSON.stringify(matchIds('agent:codex')) === JSON.stringify(['s:s1', 's:s4']));
  ok(
    'agent:Codex（显示名）→ s1/s4',
    JSON.stringify(matchIds('agent:Codex')) === JSON.stringify(['s:s1', 's:s4'])
  );
  ok(
    'topic:流式 → t1 + 主/次主题命中的 s1/s4',
    JSON.stringify(matchIds('topic:流式')) === JSON.stringify(['s:s1', 's:s4', 't:1'])
  );
  ok('is:orphan → 仅 s3', JSON.stringify(matchIds('is:orphan')) === JSON.stringify(['s:s3']));
  ok(
    '组合 agent:codex topic:界面 → 仅 s4',
    JSON.stringify(matchIds('agent:codex topic:界面')) === JSON.stringify(['s:s4'])
  );
  ok('组合 agent:codex is:orphan → 无命中', JSON.stringify(matchIds('agent:codex is:orphan')) === '[]');
  ok(
    '纯文本 流式 → 标题/主题名命中 s1/s4/t1',
    JSON.stringify(matchIds('流式')) === JSON.stringify(['s:s1', 's:s4', 't:1'])
  );
  ok('引号纯文本 "流式 首字" → 仅 s1', JSON.stringify(matchIds('"流式 首字"')) === JSON.stringify(['s:s1']));
  ok('is:bogus 回退纯文本 → 无命中', JSON.stringify(matchIds('is:bogus')) === '[]');
  ok('空查询 → searchMatches=null', filterMod.computeSearchMatches(nodes, pEmpty, ctx) === null);

  /* ── C3 可见性筛选与统计派生 ── */
  section('C3 可见性筛选与 stats');
  const full = filterMod.filterGraph(graph, { agentNames });
  ok(
    '默认全景：4 会话 / 3 主题 / 7 边（5 主题+1 语义+1 引用）/ 1 孤立',
    full.stats.sessions === 4 &&
      full.stats.topics === 3 &&
      full.stats.edges === 7 &&
      full.stats.topicEdges === 5 &&
      full.stats.semanticEdges === 1 &&
      full.stats.citationEdges === 1 &&
      full.stats.orphans === 1,
    JSON.stringify(full.stats)
  );
  ok('默认全景无搜索 → matched=0、searchMatches=null', full.stats.matched === 0 && full.searchMatches === null);

  const noSem = filterMod.filterGraph(graph, { relations: { semantic: false }, agentNames });
  ok(
    '关语义关系：会话不变、语义边消失',
    noSem.stats.sessions === 4 &&
      noSem.stats.edges === 6 &&
      noSem.stats.semanticEdges === 0 &&
      !noSem.edges.some(e => e.kind === 'semantic')
  );
  const noTopic = filterMod.filterGraph(graph, { relations: { topic: false }, agentNames });
  ok(
    '关主题关系：主题节点与主题边一起隐藏，仅剩语义+引用',
    noTopic.stats.topics === 0 &&
      noTopic.stats.topicEdges === 0 &&
      noTopic.stats.edges === 2 &&
      !noTopic.nodes.some(n => n.type === 'topic')
  );
  const hideOrphan = filterMod.filterGraph(graph, { showOrphans: false, agentNames });
  const t3After = hideOrphan.nodeById.get('t:3');
  ok(
    '隐藏孤立会话：s3 消失、t3 仍在且 sessionCount 重算为 1',
    hideOrphan.stats.sessions === 3 &&
      hideOrphan.stats.orphans === 0 &&
      !hideOrphan.nodeById.has('s:s3') &&
      !!t3After &&
      t3After.type === 'topic' &&
      t3After.sessionCount === 1,
    JSON.stringify({ t3: t3After, stats: hideOrphan.stats })
  );
  ok('重算主题计数不修改输入节点（t3 原值仍为 2）', t3.sessionCount === 2);

  const claudeOnly = filterMod.filterGraph(graph, { agentId: 'claude', agentNames });
  const claudeTopics = claudeOnly.nodes
    .filter((n: any) => n.type === 'topic')
    .map((n: any) => `${n.id}:${n.sessionCount}`)
    .join(',');
  ok(
    '参与者 claude：s1/s2 可见，t1/t2 各 1，t3 隐藏，语义边被裁掉',
    claudeOnly.stats.sessions === 2 &&
      claudeTopics === 't:1:1,t:2:1' &&
      claudeOnly.stats.edges === 3 &&
      claudeOnly.stats.topicEdges === 2 &&
      claudeOnly.stats.citationEdges === 1 &&
      claudeOnly.stats.semanticEdges === 0,
    JSON.stringify({ claudeTopics, stats: claudeOnly.stats })
  );

  const topicOnly = filterMod.filterGraph(graph, { topicId: 't:1', agentNames });
  const topicOnlyTopics = topicOnly.nodes
    .filter((n: any) => n.type === 'topic')
    .map((n: any) => `${n.id}:${n.sessionCount}`)
    .join(',');
  ok(
    '主题 t:1：s1/s4 可见（含次主题），t3 随 s4 保留，t2 隐藏',
    topicOnly.stats.sessions === 2 &&
      topicOnlyTopics === 't:1:2,t:3:1' &&
      topicOnly.stats.edges === 4 &&
      topicOnly.stats.semanticEdges === 1 &&
      topicOnly.stats.citationEdges === 0,
    JSON.stringify({ topicOnlyTopics, stats: topicOnly.stats })
  );

  const comboFilter = filterMod.filterGraph(graph, {
    agentId: 'codex',
    showOrphans: false,
    query: 'topic:流式',
    agentNames,
  });
  ok(
    '组合筛选 + 搜索：可见 s1/s4，matched=3（s1/s4/t1）',
    comboFilter.stats.sessions === 2 &&
      comboFilter.stats.topics === 2 &&
      comboFilter.stats.matched === 3 &&
      JSON.stringify(ids(comboFilter.searchMatches)) === JSON.stringify(['s:s1', 's:s4', 't:1']),
    JSON.stringify({ stats: comboFilter.stats, matches: ids(comboFilter.searchMatches) })
  );

  /* ── C4 高亮邻接与透明度 ── */
  section('C4 高亮邻接与透明度');
  const hSel = filterMod.computeHighlight(full.nodes, full.edges, {
    activeId: 's:s1',
    strong: false,
    searchMatches: full.searchMatches,
  });
  ok(
    '选中 s1：邻居 = s1/t1/s4/s2（含引用入边），邻接边 3 条',
    JSON.stringify(ids(hSel.neighborNodes)) === JSON.stringify(['s:s1', 's:s2', 's:s4', 't:1']) &&
      hSel.neighborEdges?.size === 3,
    JSON.stringify({ nodes: ids(hSel.neighborNodes), edges: hSel.neighborEdges?.size })
  );
  ok(
    '选中态透明度：邻居 1 / 非邻居 0.42 / 邻接边保持 1 / 其他边 0.38',
    filterMod.nodeOpacity('s:s1', hSel) === 1 &&
      filterMod.nodeOpacity('s:s4', hSel) === 1 &&
      filterMod.nodeOpacity('t:2', hSel) === filterMod.SELECTED_DIM_ALPHA &&
      filterMod.edgeOpacity(edges[0]!, hSel) === 1 &&
      filterMod.edgeOpacity(edges[1]!, hSel) === filterMod.SELECTED_EDGE_DIM_ALPHA
  );
  const hHover = filterMod.computeHighlight(full.nodes, full.edges, {
    activeId: 's:s1',
    strong: true,
    searchMatches: null,
  });
  ok(
    '悬停态透明度：非邻居 0.16 / 非邻接边 0.14',
    filterMod.nodeOpacity('t:2', hHover) === filterMod.HOVER_DIM_ALPHA &&
      filterMod.edgeOpacity(edges[1]!, hHover) === filterMod.HOVER_EDGE_DIM_ALPHA
  );
  const hSearch = filterMod.computeHighlight(full.nodes, full.edges, {
    activeId: null,
    searchMatches: new Set(['s:s1']),
  });
  ok(
    '仅搜索：命中 1 / 未命中 0.16；边双端不中 0.14、单端命中 0.55',
    filterMod.nodeOpacity('s:s1', hSearch) === 1 &&
      filterMod.nodeOpacity('s:s2', hSearch) === filterMod.SEARCH_DIM_ALPHA &&
      filterMod.edgeOpacity(edges[5]!, hSearch) === filterMod.SEARCH_EDGE_ONE_ALPHA &&
      filterMod.edgeOpacity(edges[1]!, hSearch) === filterMod.SEARCH_EDGE_NONE_ALPHA
  );
  const hCombo = filterMod.computeHighlight(full.nodes, full.edges, {
    activeId: 's:s1',
    strong: false,
    searchMatches: new Set(['s:s1']),
  });
  ok(
    '搜索 + 选中叠加：邻接边取 max(0.55,0.96)=0.96；未命中邻居节点 0.16',
    filterMod.edgeOpacity(edges[0]!, hCombo) === filterMod.FOCUS_EDGE_ALPHA &&
      Math.abs(filterMod.nodeOpacity('s:s2', hCombo) - 0.16) < 1e-9
  );
  const hGhost = filterMod.computeHighlight(full.nodes, full.edges, { activeId: 's:nope' });
  ok(
    '不存在的 activeId 被忽略：无邻居集合',
    hGhost.activeId === null && hGhost.neighborNodes === null && hGhost.neighborEdges === null
  );

  /* ── C5 展示模型 ── */
  section('C5 展示模型（色槽 / 半径 / 标签）');
  ok(
    '主题色槽 6 档且只给 CSS 变量名',
    modelMod.TOPIC_COLOR_VARS.length === 6 &&
      modelMod.TOPIC_COLOR_VARS[0] === '--kb-graph-topic-0' &&
      modelMod.TOPIC_COLOR_VARS[5] === '--kb-graph-topic-5'
  );
  ok(
    'colorIndex 取模（含越界/负数/非法值）',
    modelMod.topicColorVar(0) === '--kb-graph-topic-0' &&
      modelMod.topicColorVar(5) === '--kb-graph-topic-5' &&
      modelMod.topicColorVar(6) === '--kb-graph-topic-0' &&
      modelMod.topicColorVar(-1) === '--kb-graph-topic-5' &&
      modelMod.topicColorVar(Number.NaN) === '--kb-graph-topic-0' &&
      modelMod.topicColorVar(2.9) === '--kb-graph-topic-2'
  );
  ok(
    '会话半径：切片越多越大、被引有加成、加成封顶（≥5 次同值）、总半径封顶 26、不低于 8',
    modelMod.sessionNodeRadius(12, 0) > modelMod.sessionNodeRadius(1, 0) &&
      modelMod.sessionNodeRadius(12, 2) > modelMod.sessionNodeRadius(12, 0) &&
      modelMod.sessionNodeRadius(12, 5) === modelMod.sessionNodeRadius(12, 100) &&
      modelMod.sessionNodeRadius(200, 100) === modelMod.SESSION_RADIUS_MAX &&
      modelMod.sessionNodeRadius(0, 0) === modelMod.SESSION_RADIUS_MIN
  );
  ok(
    '主题胶囊宽度：44 + 名称宽 + 计数宽（向上取整）',
    modelMod.topicPillWidth(60, 12) === 116 &&
      modelMod.topicPillWidth(0, 0) === 44 &&
      modelMod.topicPillWidth(-10, Number.NaN) === 44
  );
  const measure = (value: string) => Array.from(value).length * 10;
  ok(
    '标签截断：放得下原样、超宽补省略号且不超宽、空串返回空',
    modelMod.truncateLabel('abcdef', 60, measure) === 'abcdef' &&
      modelMod.truncateLabel('abcdef', 40, measure) === 'abc…' &&
      modelMod.truncateLabel('abcdef', 5, measure) === '…' &&
      modelMod.truncateLabel('', 60, measure) === ''
  );
  ok(
    '节点标签：空标题回退占位文案',
    modelMod.nodeLabel({ ...s1, title: '' }) === modelMod.UNNAMED_SESSION_LABEL &&
      modelMod.nodeLabel({ ...t1, name: '' }) === modelMod.UNNAMED_TOPIC_LABEL &&
      modelMod.nodeLabel(s1) === '流式 首字延迟'
  );
  ok(
    '引用徽标只在 >1 时显示 ×N',
    modelMod.citationCountBadge(2) === '×2' &&
      modelMod.citationCountBadge(1) === '' &&
      modelMod.citationCountBadge(undefined) === ''
  );
  const facets = filterMod.collectAgentFacets([s1, s2, s3, s4], agentNames);
  ok(
    '参与者清单按显示名排序并计数',
    JSON.stringify(facets) ===
      JSON.stringify([
        { id: 'claude', count: 2 },
        { id: 'codex', count: 2 },
        { id: 'qoder', count: 1 },
      ]),
    JSON.stringify(facets)
  );

  /* ── C6 布局 / 视图 / 命中 ── */
  section('C6 布局 / 视图 / 命中');
  const seeds = [
    { id: 't:1', type: 'topic' as const, r: 50, w: 100, h: 26, cr: 52 },
    { id: 't:2', type: 'topic' as const, r: 40, w: 80, h: 26, cr: 42 },
    { id: 's:a', type: 'session' as const, r: 10, cr: 31, primaryTopicId: 't:1' },
    { id: 's:b', type: 'session' as const, r: 10, cr: 31, primaryTopicId: 't:1' },
    { id: 's:c', type: 'session' as const, r: 10, cr: 31, primaryTopicId: null },
  ];
  const seeded = layoutMod.seedLayout(seeds);
  const seededAgain = layoutMod.seedLayout(seeds);
  ok(
    'seedLayout 确定性（同输入两次同坐标）',
    JSON.stringify(seeded.map(n => [n.x, n.y])) === JSON.stringify(seededAgain.map(n => [n.x, n.y]))
  );
  const seededById = new Map(seeded.map(n => [n.id, n]));
  const seedT1 = seededById.get('t:1')!;
  const seedT2 = seededById.get('t:2')!;
  const seedA = seededById.get('s:a')!;
  ok(
    '主题沿椭圆环均布（t:1 正上、t:2 正下）',
    Math.abs(seedT1.x) < 1e-6 && seedT1.y < -150 && Math.abs(seedT2.x) < 1e-6 && seedT2.y > 150,
    JSON.stringify({ t1: [seedT1.x, seedT1.y], t2: [seedT2.x, seedT2.y] })
  );
  const distToTopic = Math.hypot(seedA.x - seedT1.x, seedA.y - seedT1.y);
  ok(
    '会话围绕主主题播种（半径 66–111）',
    distToTopic >= 66 && distToTopic <= 111,
    String(distToTopic)
  );
  const cachedSeeds = layoutMod.seedLayout(
    seeds,
    new Map([
      ['t:1', { x: 12, y: 34 }],
      ['s:a', { x: -5, y: 6 }],
    ])
  );
  const cachedById = new Map(cachedSeeds.map(n => [n.id, n]));
  ok(
    '位置缓存复用旧坐标',
    cachedById.get('t:1')!.x === 12 &&
      cachedById.get('t:1')!.y === 34 &&
      cachedById.get('s:a')!.x === -5 &&
      cachedById.get('s:a')!.y === 6
  );

  const layoutEdges = [
    { id: 'e1', source: 's:a', target: 't:1', kind: 'topic' as const, weight: 1 },
    { id: 'e2', source: 's:b', target: 't:1', kind: 'topic' as const, weight: 0.6 },
    { id: 'e3', source: 's:a', target: 's:b', kind: 'semantic' as const, weight: 0.5 },
    { id: 'e4', source: 's:a', target: 's:c', kind: 'citation' as const, weight: 1, count: 2 },
    { id: 'e5', source: 's:a', target: 'missing', kind: 'semantic' as const, weight: 0.9 },
  ];
  const seedNodeMap = new Map(seeded.map(n => [n.id, n]));
  const layoutLinks = layoutMod.buildLayoutLinks(layoutEdges, seedNodeMap);
  ok(
    '连线参数：主题主/次 106/88、语义 70+(1-w)*58、引用 128；缺端点跳过',
    layoutLinks.length === 4 &&
      layoutLinks[0]!.dist === 106 &&
      layoutLinks[1]!.dist === 88 &&
      Math.abs(layoutLinks[2]!.dist - (70 + 0.5 * 58)) < 1e-9 &&
      layoutLinks[3]!.dist === 128 &&
      layoutLinks[3]!.count === 2
  );
  const farLinks = layoutMod.buildLayoutLinks(layoutEdges, seedNodeMap, {
    repel: 140,
    linkDist: 164,
  });
  ok('linkDist 按 82 基准缩放（164 → 2 倍）', Math.abs(farLinks[0]!.dist - 212) < 1e-9);

  const forceNodes = layoutMod.seedLayout([
    { id: 's:x', type: 'session', r: 10, cr: 20, primaryTopicId: null },
    { id: 's:y', type: 'session', r: 10, cr: 20, primaryTopicId: null },
  ]);
  forceNodes[0]!.x = 0;
  forceNodes[0]!.y = 0;
  forceNodes[1]!.x = 30;
  forceNodes[1]!.y = 0;
  layoutMod.stepForce(forceNodes, [], 1, layoutMod.DEFAULT_LAYOUT_PARAMS);
  const forcedDistance = Math.hypot(
    forceNodes[1]!.x - forceNodes[0]!.x,
    forceNodes[1]!.y - forceNodes[0]!.y
  );
  ok('斥力+碰撞把过近节点推开（30 → 更大）', forcedDistance > 30, String(forcedDistance));
  forceNodes[0]!.pinned = true;
  const pinnedX = forceNodes[0]!.x;
  const pinnedY = forceNodes[0]!.y;
  layoutMod.stepForce(forceNodes, [], 1, layoutMod.DEFAULT_LAYOUT_PARAMS);
  ok(
    'pinned 节点不动（速度归零）',
    forceNodes[0]!.x === pinnedX && forceNodes[0]!.y === pinnedY && forceNodes[0]!.vx === 0
  );
  ok(
    'nextAlpha 衰减并在阈值归零（衰减后 <0.004）',
    layoutMod.nextAlpha(1) < 1 && layoutMod.nextAlpha(0.004) === 0 && layoutMod.nextAlpha(0) === 0
  );
  const settleNodes = layoutMod.seedLayout(seeds);
  const settleLinks = layoutMod.buildLayoutLinks(
    layoutEdges.slice(0, 4),
    new Map(settleNodes.map(n => [n.id, n]))
  );
  const settleSteps = layoutMod.settleLayout(settleNodes, settleLinks);
  ok(
    'settleLayout 收敛（步数在 10–260 且坐标有限）',
    settleSteps > 10 &&
      settleSteps <= 260 &&
      settleNodes.every(n => Number.isFinite(n.x) && Number.isFinite(n.y))
  );

  const fitNodes = layoutMod.seedLayout([
    { id: 's:1', type: 'session', r: 10, cr: 31 },
    { id: 's:2', type: 'session', r: 10, cr: 31 },
  ]);
  fitNodes[0]!.x = -300;
  fitNodes[0]!.y = -200;
  fitNodes[1]!.x = 300;
  fitNodes[1]!.y = 200;
  const fitted = layoutMod.fitView(fitNodes, 800, 600);
  const screen1 = layoutMod.worldToScreen(fitted, 800, 600, -300, -200);
  const screen2 = layoutMod.worldToScreen(fitted, 800, 600, 300, 200);
  ok(
    'fitView：缩放 0.42–1.35 且节点落在安全边距内',
    fitted.k >= 0.42 &&
      fitted.k <= 1.35 &&
      screen1.x >= 63 &&
      screen1.x <= 736 &&
      screen2.x >= 64 &&
      screen2.x <= 737 &&
      screen1.y >= 77 &&
      screen2.y <= 547,
    JSON.stringify({ fitted, screen1, screen2 })
  );
  const singleFit = layoutMod.fitView(
    layoutMod.seedLayout([{ id: 's:only', type: 'session', r: 10, cr: 31 }]),
    800,
    600
  );
  ok('fitView 单节点封顶 1.35', singleFit.k === 1.35);

  const hitNodes = layoutMod.seedLayout([
    { id: 't:1', type: 'topic', r: 50, w: 100, h: 26, cr: 52 },
    { id: 's:a', type: 'session', r: 12, cr: 31 },
  ]);
  hitNodes[0]!.x = 0;
  hitNodes[0]!.y = 0;
  hitNodes[1]!.x = 20;
  hitNodes[1]!.y = 0;
  ok(
    'hitTest：会话优先于主题；空白返回 null',
    layoutMod.hitTest(hitNodes, 20, 0)?.id === 's:a' &&
      layoutMod.hitTest(hitNodes, -40, 8)?.id === 't:1' &&
      layoutMod.hitTest(hitNodes, -200, 0) === null
  );

  const baseView = { k: 1, px: 0, py: 0 };
  const anchorWorld = layoutMod.screenToWorld(baseView, 800, 600, 200, 150);
  const zoomed = layoutMod.zoomAt(baseView, 800, 600, 200, 150, 2);
  const anchorAfter = layoutMod.screenToWorld(zoomed, 800, 600, 200, 150);
  ok(
    'zoomAt：锚点世界坐标不变',
    Math.abs(anchorWorld.x - anchorAfter.x) < 1e-9 &&
      Math.abs(anchorWorld.y - anchorAfter.y) < 1e-9 &&
      zoomed.k === 2
  );
  ok(
    '缩放夹在 0.35–2.8',
    layoutMod.zoomAt(baseView, 800, 600, 0, 0, 100).k === 2.8 &&
      layoutMod.zoomAt(baseView, 800, 600, 0, 0, 0.001).k === 0.35
  );
  const panned = layoutMod.panView(baseView, 15, -20);
  const screenPoint = layoutMod.worldToScreen(panned, 800, 600, 12, -34);
  const backToWorld = layoutMod.screenToWorld(
    panned,
    800,
    600,
    screenPoint.x,
    screenPoint.y
  );
  ok(
    'panView 平移与屏幕/世界坐标互逆',
    panned.px === 15 &&
      panned.py === -20 &&
      Math.abs(backToWorld.x - 12) < 1e-9 &&
      Math.abs(backToWorld.y + 34) < 1e-9
  );

  /* ── C7 颜色解析（Canvas 取令牌） ── */
  section('C7 颜色解析（Canvas 取令牌）');
  const hexColor = paletteMod.parseCssColor('#5b8a72');
  ok(
    '解析 #rrggbb 与 #rgb',
    hexColor !== null &&
      hexColor.r === 91 &&
      hexColor.g === 138 &&
      hexColor.b === 114 &&
      hexColor.a === 1 &&
      JSON.stringify(paletteMod.parseCssColor('#abc')) ===
        JSON.stringify({ r: 170, g: 187, b: 204, a: 1 })
  );
  const slashColor = paletteMod.parseCssColor('rgb(255 255 255 / 0.878)');
  ok(
    '解析 rgb(r g b / a) 与 rgba(...)',
    slashColor !== null &&
      slashColor.a > 0.87 &&
      slashColor.a < 0.88 &&
      paletteMod.parseCssColor('rgba(15, 17, 21, 0.5)')?.a === 0.5
  );
  ok(
    'rgba 叠加透明度并保留原 alpha；解析失败原样返回',
    paletteMod.rgba('#5b8a72', 0.5) === 'rgba(91, 138, 114, 0.5)' &&
      paletteMod.rgba('rgb(0 0 0 / 0.5)', 0.5) === 'rgba(0, 0, 0, 0.25)' &&
      paletteMod.rgba('CanvasText', 0.5) === 'CanvasText'
  );
  ok(
    '非法颜色返回 null',
    paletteMod.parseCssColor('') === null &&
      paletteMod.parseCssColor('not-a-color') === null &&
      paletteMod.parseCssColor('#12') === null
  );

  /* ── C8 聚焦 BFS（P1） ── */
  section('C8 聚焦 BFS 深度与重定中心');
  ok(
    '深度夹在 1–3 且非法值回落到 1',
    focusMod.clampFocusDepth(0) === 1 &&
      focusMod.clampFocusDepth(2.9) === 2 &&
      focusMod.clampFocusDepth(99) === 3 &&
      focusMod.clampFocusDepth(Number.NaN) === 1
  );
  const baseFiltered = filterMod.filterGraph(graph, { agentNames });
  const focus1 = focusMod.buildFocus(baseFiltered, 's:s1', 1);
  const focus1Ids = focus1.nodes.map(node => node.id).sort();
  ok(
    '1 跳只含中心与一跳邻居（4 节点）',
    focus1.active &&
      JSON.stringify(focus1Ids) ===
        JSON.stringify(['s:s1', 's:s2', 's:s4', 't:1'].sort()),
    focus1Ids.join(',')
  );
  ok(
    '两端都可见的边才保留（4 条）',
    focus1.edges.length === 4 &&
      focus1.edges.every(edge => focus1.nodeById.has(edge.source) && focus1.nodeById.has(edge.target)),
    focus1.edges.map(edge => edge.id).join(',')
  );
  ok(
    '聚焦统计按可见节点重算（3 会话 / 1 主题）',
    focus1.stats.sessions === 3 && focus1.stats.topics === 1 && focus1.stats.edges === 4,
    JSON.stringify(focus1.stats)
  );
  const focus2 = focusMod.buildFocus(baseFiltered, 's:s1', 2);
  ok('2 跳再扩一层（6 节点，s3 尚在 3 跳）', focus2.active && focus2.nodes.length === 6, `${focus2.nodes.length} 节点`);
  const focus3 = focusMod.buildFocus(baseFiltered, 's:s1', 3);
  ok(
    '3 跳覆盖全图（7 节点）',
    focus3.nodes.length === 7 && focus3.nodes.length > focus2.nodes.length,
    `${focus3.nodes.length} 节点`
  );
  const refocused = focusMod.buildFocus(baseFiltered, 's:s2', 1);
  ok(
    '重定中心后邻居集合随中心变化',
    refocused.active &&
      JSON.stringify(refocused.nodes.map(node => node.id).sort()) ===
        JSON.stringify(['s:s1', 's:s2', 't:2'].sort()),
    refocused.nodes.map(node => node.id).join(',')
  );
  const missingCenter = focusMod.buildFocus(baseFiltered, 's:missing', 2);
  ok(
    '中心不在图上时回退全图并标记 inactive',
    !missingCenter.active && missingCenter.nodes.length === 7,
    `${missingCenter.nodes.length} 节点`
  );
  const searched = filterMod.filterGraph(graph, { agentNames, query: '流式' });
  const focusSearched = focusMod.buildFocus(searched, 's:s1', 2);
  ok(
    '搜索命中集合在聚焦后保留（只重算计数）',
    focusSearched.searchMatches === searched.searchMatches &&
      focusSearched.stats.matched <= searched.stats.matched,
    `${focusSearched.stats.matched}/${searched.stats.matched}`
  );

  /* ── C9 时间轴切片 ── */
  section('C9 时间轴回放切片');
  const timeBySession: Record<string, string> = {
    's:s1': '2026-12-20T01:00:00.000Z',
    's:s2': '2026-12-20T02:00:00.000Z',
    's:s3': '2026-12-20T03:00:00.000Z',
    's:s4': '2026-12-20T04:00:00.000Z',
  };
  const timedNodes = nodes.map(node =>
    node.type === 'session' ? { ...node, timeEnd: timeBySession[node.id] ?? node.timeEnd } : node
  );
  const timedFiltered = filterMod.filterGraph({ nodes: timedNodes, edges }, { agentNames });
  const stops = timelineMod.buildTimelineStops(timedFiltered);
  ok(
    '按 time_end 生成 4 个切片，累计会话数递增',
    stops.length === 4 &&
      stops.map(stop => stop.sessionCount).join(',') === '1,2,3,4' &&
      stops.every((stop, index) => index === 0 || stop.timeEnd > stops[index - 1]!.timeEnd),
    stops.map(stop => `${stop.label}/${stop.sessionCount}`).join(' ')
  );
  const frame0 = timelineMod.buildTimelineGraph(timedFiltered, stops, 0);
  ok(
    '首帧只含最早会话与仍有成员的主题（2 节点 / 1 边）',
    frame0.active &&
      frame0.nodes.map(node => node.id).sort().join(',') === 's:s1,t:1' &&
      frame0.edges.length === 1 &&
      frame0.stats.sessions === 1 &&
      frame0.stats.topics === 1,
    `${frame0.nodes.map(node => node.id).join(',')} stats=${JSON.stringify(frame0.stats)}`
  );
  const frame1 = timelineMod.buildTimelineGraph(timedFiltered, stops, 1);
  ok(
    '第二帧加入 s2 与引用边（两端都可见才保留）',
    frame1.stats.sessions === 2 &&
      frame1.stats.topics === 2 &&
      frame1.stats.edges === 3 &&
      frame1.stats.citationEdges === 1,
    JSON.stringify(frame1.stats)
  );
  const frameLast = timelineMod.buildTimelineGraph(timedFiltered, stops, stops.length - 1);
  ok(
    '末帧回到全图且统计与未切片一致',
    frameLast.nodes.length === timedFiltered.nodes.length &&
      frameLast.edges.length === timedFiltered.edges.length &&
      JSON.stringify(frameLast.stats) === JSON.stringify(timedFiltered.stats)
  );
  const frameOut = timelineMod.buildTimelineGraph(timedFiltered, stops, 99);
  ok(
    'cursor 越界回退原图并标记 inactive',
    !frameOut.active && frameOut.nodes.length === timedFiltered.nodes.length
  );
  const searchedTimeline = filterMod.filterGraph({ nodes: timedNodes, edges }, { agentNames, query: '流式' });
  const searchedStops = timelineMod.buildTimelineStops(searchedTimeline);
  const searchedFrame = timelineMod.buildTimelineGraph(
    searchedTimeline,
    searchedStops,
    searchedStops.length - 1
  );
  ok(
    '搜索态切片保留命中集合并重算命中数',
    searchedFrame.searchMatches === searchedTimeline.searchMatches &&
      searchedFrame.stats.matched === searchedTimeline.stats.matched,
    `${searchedFrame.stats.matched}/${searchedTimeline.stats.matched}`
  );
  const manyNodes = Array.from({ length: 12 }, (_, index) => ({
    ...sessionNode(`m${index}`, `会话 ${index}`, [], []),
    id: `s:m${index}`,
    timeEnd: `2026-12-20T${String(index + 1).padStart(2, '0')}:00:00.000Z`,
  }));
  const manyFiltered = filterMod.filterGraph({ nodes: manyNodes, edges: [] }, {});
  const manyStops = timelineMod.buildTimelineStops(manyFiltered);
  ok(
    '超过 8 个时刻等距抽样且保留首末',
    manyStops.length === timelineMod.TIMELINE_MAX_STOPS &&
      manyStops[0]!.timeEnd === manyNodes[0]!.timeEnd &&
      manyStops[manyStops.length - 1]!.timeEnd === manyNodes[manyNodes.length - 1]!.timeEnd,
    manyStops.map(stop => stop.timeEnd).join(' → ')
  );

  /* ── C10 布局记忆 ── */
  section('C10 布局记忆（范围 + 索引版本）');
  const map = new Map<string, string>();
  const fakeStorage = {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => void map.set(key, String(value)),
    removeItem: (key: string) => void map.delete(key),
  } as unknown as Storage;
  const emptyMemory = layoutMemMod.readLayoutMemory('session|v1', fakeStorage);
  ok('没有缓存时返回空记忆', Object.keys(emptyMemory.positions).length === 0 && emptyMemory.pinned.length === 0);
  layoutMemMod.writeLayoutMemory(
    'session|v1',
    { positions: { 's:a': { x: 12, y: -8 }, 's:b': { x: 0, y: 0 } }, pinned: ['s:a', 'ghost'] },
    fakeStorage
  );
  const loaded = layoutMemMod.readLayoutMemory('session|v1', fakeStorage);
  ok(
    '读写往返保留位置与固定节点，丢弃不存在的固定项',
    loaded.positions['s:a']?.x === 12 &&
      loaded.positions['s:b']?.y === 0 &&
      loaded.pinned.join(',') === 's:a',
    JSON.stringify(loaded)
  );
  ok(
    '不同版本键互不干扰',
    Object.keys(layoutMemMod.readLayoutMemory('session|v2', fakeStorage).positions).length === 0
  );
  map.set('session|v3', '{bad json');
  ok(
    '损坏缓存回退空记忆而不是抛错',
    Object.keys(layoutMemMod.readLayoutMemory('session|v3', fakeStorage).positions).length === 0
  );
  layoutMemMod.clearLayoutMemory('session|v1', fakeStorage);
  ok('清理后回到空记忆', Object.keys(layoutMemMod.readLayoutMemory('session|v1', fakeStorage).positions).length === 0);
}

/* ══════════════ [B] 真服务端 e2e ══════════════ */

async function runE2e(): Promise<void> {
  const chat = await import('../server/db.js');
  const kb = await import('../server/kb/indexer.js');
  const store = await import('../server/kb/store.js');

  const nowIso = new Date().toISOString();
  const minutesAgo = (m: number) => new Date(Date.now() - m * 60000).toISOString();
  const FAKE_SECRET = 'sk-proj-ABCDEF1234567890'; // secret-scan:ignore

  const projA = chat.getOrCreateProject('E:/tmp/opc-kb-graph-ws-a')!;
  const projB = chat.getOrCreateProject('E:/tmp/opc-kb-graph-ws-b')!;

  function makeSession(opts: {
    id: string;
    title: string;
    cwd: string;
    kind?: 'direct' | 'group';
    agentId?: string | null;
    projectId?: string | null;
  }) {
    return chat.createSession({
      id: opts.id,
      title: opts.title,
      model: 'test-model',
      agent_id: opts.agentId === undefined ? 'claude' : opts.agentId,
      sdk_session_id: null,
      kind: opts.kind ?? 'direct',
      agent_ids: opts.kind === 'group' ? JSON.stringify(['claude', 'qoder']) : null,
      orchestration: opts.kind === 'group' ? 'broadcast' : null,
      cwd: opts.cwd,
      reasoning_effort: null,
      scenario_id: null,
      system_prompt: null,
      permission_mode: null,
      project_id: opts.projectId ?? null,
      created_at: nowIso,
      updated_at: nowIso,
    });
  }

  const msg = (
    id: string,
    sessionId: string,
    role: 'user' | 'assistant',
    content: string,
    extra: { createdAt?: string; authorAgentId?: string; blocks?: string } = {}
  ) =>
    chat.createMessage({
      id,
      session_id: sessionId,
      role,
      content,
      model: 'test-model',
      author_agent_id: extra.authorAgentId ?? null,
      created_at: extra.createdAt ?? nowIso,
      tool_calls: null,
      blocks: extra.blocks ?? null,
    });

  const sAlpha = makeSession({ id: 's-alpha', title: '图谱全景与语义边', cwd: 'E:/tmp/opc-kb-graph-ws-a', projectId: projA.id });
  const sBeta = makeSession({ id: 's-beta', title: '图谱语义边与引用溯源', cwd: 'E:/tmp/opc-kb-graph-ws-a', projectId: projA.id });
  const sGroup = makeSession({
    id: 's-group',
    title: '发布流程群聊',
    cwd: 'E:/tmp/opc-kb-graph-ws-a',
    kind: 'group',
    agentId: null,
    projectId: projA.id,
  });
  const sLone = makeSession({ id: 's-lone', title: '孤立会话', cwd: 'E:/tmp/opc-kb-graph-ws-a', projectId: projA.id });
  const sGamma = makeSession({ id: 's-gamma', title: '数据库备份归档', cwd: 'E:/tmp/opc-kb-graph-ws-b', projectId: projB.id });
  const sSecret = makeSession({
    id: 's-secret',
    title: `排查发布 ${FAKE_SECRET}`,
    cwd: 'E:/tmp/opc-kb-graph-ws-r',
    projectId: null,
  });

  // alpha 的第一条消息刻意超过 120 字：标记只出现在 content 末尾，summary 里没有。
  const alphaLong =
    '全景视图里会话节点按切片数量加权，主题用胶囊锚点表示。语义相近的边按余弦阈值过滤，每个会话最多保留三条。' +
    '补充说明。'.repeat(28) +
    ' CONTENT_ONLY_MARKER_END';
  msg('a-u1', sAlpha.id, 'user', alphaLong, { createdAt: minutesAgo(40) });
  msg('a-a1', sAlpha.id, 'assistant', '全景视图先画会话与主题，语义相近的边按余弦阈值过滤，每个会话最多保留三条。', {
    createdAt: minutesAgo(39),
  });
  msg('b-u1', sBeta.id, 'user', '全景视图里会话节点按切片数加权，主题用胶囊锚点表示，语义边按余弦阈值过滤。', {
    createdAt: minutesAgo(38),
  });
  msg('b-a1', sBeta.id, 'assistant', '每个会话最多保留三条语义相近的边，引用溯源用琥珀色箭头曲线画出来。', {
    createdAt: minutesAgo(37),
  });
  msg('g-u1', sGroup.id, 'user', '群里讨论发布流程：版本号递增、构建安装包、上传资产。', {
    createdAt: minutesAgo(30),
    authorAgentId: 'claude',
  });
  msg('g-a1', sGroup.id, 'assistant', '发布前跑完整条回归链，确认没有红灯再打标签。', {
    createdAt: minutesAgo(29),
    authorAgentId: 'qoder',
  });
  msg('gm-u1', sGamma.id, 'user', '数据库备份脚本把归档文件压缩后写入外部磁盘，清理旧日志并检查磁盘剩余空间。', {
    createdAt: minutesAgo(20),
  });
  msg('gm-a1', sGamma.id, 'assistant', '备份前先停掉正在运行的服务，压缩归档完成后再校验文件完整性。', {
    createdAt: minutesAgo(19),
  });
  // 纯标点 → 向量全 0 → 无质心 → 无语义边、无主题；无引用 → 孤立会话。
  msg('l-1', sLone.id, 'user', '。', { createdAt: minutesAgo(15) });
  msg('sec-1', sSecret.id, 'user', '标题脱敏测试会话，内容与图谱无关。', { createdAt: minutesAgo(10) });

  kb.bootKnowledgeBase({ backfill: false });
  for (const id of [sAlpha.id, sBeta.id, sGroup.id, sLone.id, sGamma.id, sSecret.id]) {
    kb.indexSession(id, { force: true });
  }

  const betaChunk = store
    .getKbDb()
    .prepare('SELECT id FROM kb_chunks WHERE session_id = ? ORDER BY time_end ASC, id ASC LIMIT 1')
    .get(sBeta.id) as { id: string } | undefined;
  if (!betaChunk) throw new Error('夹具失败：s-beta 没有切片');

  // 给 alpha 追加一条带 kb_refs 引用的回答（引用 beta 的切片两次 → ×2）
  const citationRef = {
    citationId: betaChunk.id,
    sessionId: sBeta.id,
    sessionTitle: '图谱语义边与引用溯源',
    sourceType: 'direct',
    role: 'mixed',
    timeEnd: minutesAgo(37),
    snippet: '引用片段：全景视图里会话节点按切片数加权。',
    messageIds: ['b-u1'],
  };
  msg('a-cite', sAlpha.id, 'assistant', '本轮回答引用了历史会话中的图谱设计。', {
    createdAt: minutesAgo(35),
    blocks: JSON.stringify([
      { type: 'text', text: '本轮回答引用了历史会话中的图谱设计。' },
      { type: 'kb_refs', count: 2, citations: [citationRef, citationRef] },
    ]),
  });
  // Agent 主动检索工具事件：输出里的命中带 score，供 P1 溯源回放展示。
  msg('a-tool', sAlpha.id, 'assistant', '本轮主动检索了知识库。', {
    createdAt: minutesAgo(34),
    blocks: JSON.stringify([
      {
        type: 'tool',
        id: 'tool-kb-1',
        toolId: 'call-kb-1',
        name: 'mcp__kb__kb.search',
        input: { query: '语义边', scope: 'workspace', topK: 4 },
        output: JSON.stringify({
          count: 1,
          hits: [{ ...citationRef, score: 0.9123 }],
        }),
        status: 'success',
        startedAt: Date.now(),
        endedAt: Date.now(),
      },
    ]),
  });
  kb.indexSession(sAlpha.id);
  store.closeKbDb();

  /* ── 起真服务端 ── */
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const tsxCli = path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  const child = spawn(process.execPath, [tsxCli, 'server/index.ts'], {
    cwd: ROOT,
    windowsHide: true,
    env: { ...process.env, PORT: String(port), OPC_DATA_DIR: DATA_DIR, NODE_OPTIONS: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serverLog = '';
  child.stdout?.on('data', d => (serverLog += String(d)));
  child.stderr?.on('data', d => (serverLog += String(d)));

  const getJson = async (url: string): Promise<{ status: number; body: any }> => {
    const res = await fetch(base + url);
    const body = await res.json().catch(() => null);
    return { status: res.status, body };
  };
  const sendJson = async (
    method: string,
    url: string,
    payload: unknown
  ): Promise<{ status: number; body: any }> => {
    const res = await fetch(base + url, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const body = await res.json().catch(() => null);
    return { status: res.status, body };
  };

  try {
    const deadline = Date.now() + 45000;
    let ready = false;
    while (Date.now() < deadline) {
      if (child.exitCode != null) break;
      try {
        const res = await fetch(`${base}/api/sessions`);
        if (res.ok) {
          ready = true;
          break;
        }
      } catch {
        /* 还没起来 */
      }
      await new Promise(r => setTimeout(r, 400));
    }
    section('B0 服务端启动');
    ok('服务端启动并就绪', ready, ready ? '' : serverLog.slice(-500));
    if (!ready) return;

    const sessionIdsOf = (body: any): string[] =>
      (body.nodes as Array<{ type: string; sessionId?: string }>)
        .filter(n => n.type === 'session')
        .map(n => n.sessionId as string)
        .sort();
    const nodeOf = (body: any, sessionId: string) =>
      (body.nodes as Array<{ type: string; sessionId?: string }>).find(
        n => n.type === 'session' && n.sessionId === sessionId
      ) as any;

    /* ── 1. workspace 全景 ── */
    section('B1 workspace 全景');
    const ws = await getJson('/api/kb/graph?sessionId=s-alpha&scope=workspace');
    ok('200', ws.status === 200, JSON.stringify(ws.body));
    ok('scopeApplied=workspace', ws.body.scopeApplied === 'workspace');
    const wsIds = sessionIdsOf(ws.body);
    ok(
      '含本工作区 alpha/beta/group/lone，不含 gamma/secret',
      JSON.stringify(wsIds) === JSON.stringify(['s-alpha', 's-beta', 's-group', 's-lone']),
      JSON.stringify(wsIds)
    );
    const topics = (ws.body.nodes as any[]).filter(n => n.type === 'topic');
    ok(
      '至少 1 个主题节点，字段合法（name/colorIndex/sessionCount）',
      topics.length >= 1 &&
        topics.every(
          t =>
            typeof t.name === 'string' &&
            t.name.length > 0 &&
            t.colorIndex >= 0 &&
            t.colorIndex <= 5 &&
            t.sessionCount >= 2
        ),
      JSON.stringify(topics)
    );
    ok(
      '主题边都指向存在的主题节点',
      (ws.body.edges as any[])
        .filter(e => e.kind === 'topic')
        .every(e => topics.some(t => t.id === e.target))
    );
    const cit = (ws.body.edges as any[]).find(
      e => e.kind === 'citation' && e.source === 's:s-alpha' && e.target === 's:s-beta'
    );
    ok(
      '引用边 alpha→beta：count=2、带脱敏片段 reason',
      !!cit && cit.count === 2 && String(cit.reason).includes('引用片段'),
      JSON.stringify(cit)
    );
    // P1-4：逐条对账。夹具里 alpha 发了 2 条 kb_refs（同一 beta 切片两次），
    // 要么聚合进引用边的 count，要么明确计入 droppedCitations，不许静默丢。
    const citationEdgesAll = (ws.body.edges as any[]).filter(e => e.kind === 'citation');
    const citationTotal = citationEdgesAll.reduce((sum, e) => sum + (e.count || 0), 0);
    ok(
      '引用逐条对账：2 条 kb_refs 全部成边、droppedCitations=0',
      citationTotal === 2 && ws.body.stats.droppedCitations === 0,
      `边计数合计=${citationTotal} dropped=${ws.body.stats.droppedCitations}`
    );
    ok('beta.citedBy=2、非孤立', nodeOf(ws.body, 's-beta').citedBy === 2 && nodeOf(ws.body, 's-beta').orphan === false);
    ok('lone 为孤立会话（无质心、无引用）', nodeOf(ws.body, 's-lone').orphan === true);
    ok('alpha 有语义边 → 非孤立', nodeOf(ws.body, 's-alpha').orphan === false);
    ok(
      'stats 与节点/边自洽',
      ws.body.stats.sessions === wsIds.length &&
        ws.body.stats.topics === topics.length &&
        ws.body.stats.edges === ws.body.edges.length &&
        ws.body.stats.orphans ===
          (ws.body.nodes as any[]).filter(n => n.type === 'session' && n.orphan).length,
      JSON.stringify(ws.body.stats)
    );
    const wsJson = JSON.stringify(ws.body);
    ok('响应不含 "content" 字段', !wsJson.includes('"content"'));
    ok('content 末尾标记不出现在响应里（只给脱敏 summary/snippet）', !wsJson.includes('CONTENT_ONLY_MARKER_END'));
    ok('degraded.vectors=false（向量层可用）', ws.body.degraded?.vectors === false);
    ok('truncated=false', ws.body.truncated === false);

    /* ── 2. session 范围 ── */
    section('B2 session 范围');
    const only = await getJson('/api/kb/graph?sessionId=s-alpha&scope=session');
    ok('200 且只剩本会话', only.status === 200 && JSON.stringify(sessionIdsOf(only.body)) === JSON.stringify(['s-alpha']));
    ok(
      '单会话不成主题、引用边指向范围外被跳过',
      only.body.stats.topics === 0 && only.body.stats.edges === 0,
      JSON.stringify(only.body.stats)
    );

    /* ── 3. 403 与检索同码 ── */
    section('B3 范围越权 403（与检索同码）');
    const projDenied = await getJson('/api/kb/graph?sessionId=s-alpha&scope=project');
    const allDenied = await getJson('/api/kb/graph?sessionId=s-alpha&scope=all');
    const searchDenied = await sendJson('POST', '/api/kb/search', {
      query: '图谱',
      sessionId: 's-alpha',
      scope: 'all',
    });
    ok('project 未开启 → 403', projDenied.status === 403 && projDenied.body.code === 'knowledge_base_scope_denied');
    ok('all 未开启 → 403', allDenied.status === 403 && allDenied.body.code === 'knowledge_base_scope_denied');
    ok(
      '与 /api/kb/search 同错误码',
      searchDenied.status === 403 && searchDenied.body.code === allDenied.body.code,
      JSON.stringify({ search: searchDenied.body, graph: allDenied.body })
    );

    /* ── 4. 400 / 404 ── */
    section('B4 参数校验 400 / 404');
    const bad = async (label: string, url: string, expectedCode: string) => {
      const res = await getJson(url);
      ok(label, res.status === 400 && res.body?.code === expectedCode, JSON.stringify({ s: res.status, b: res.body }));
    };
    await bad('缺 sessionId → 400 kb_graph_bad_param', '/api/kb/graph', 'kb_graph_bad_param');
    await bad('scope 非法 → 400', '/api/kb/graph?sessionId=s-alpha&scope=bogus', 'kb_graph_bad_param');
    await bad('limit=0 → 400', '/api/kb/graph?sessionId=s-alpha&limit=0', 'kb_graph_bad_param');
    await bad('limit=201 → 400', '/api/kb/graph?sessionId=s-alpha&limit=201', 'kb_graph_bad_param');
    await bad('limit=abc → 400', '/api/kb/graph?sessionId=s-alpha&limit=abc', 'kb_graph_bad_param');
    const missing = await getJson('/api/kb/graph?sessionId=no-such-session&scope=session');
    ok(
      '会话不存在 → 404 kb_graph_session_not_found',
      missing.status === 404 && missing.body?.code === 'kb_graph_session_not_found',
      JSON.stringify({ s: missing.status, b: missing.body })
    );

    /* ── 4b. 聚焦切片时序链（P1） ── */
    section('B4b 切片时序链 GET /api/kb/graph/chunks');
    const chunksBase = '/api/kb/graph/chunks?sessionId=s-alpha&scope=workspace';
    const chunk2 = await getJson(`${chunksBase}&target=s-alpha&limit=2`);
    ok('200 且最多取 limit 条', chunk2.status === 200 && chunk2.body.chunks.length === 2);
    const chunkTimes = chunk2.body.chunks.map((c: any) => c.timeEnd);
    ok(
      '按 time_end 升序（时序链）',
      JSON.stringify(chunkTimes) === JSON.stringify([...chunkTimes].sort()),
      JSON.stringify(chunkTimes)
    );
    ok(
      '字段契约固定且无 content 全文',
      chunk2.body.chunks.every(
        (c: any) =>
          typeof c.id === 'string' &&
          c.sessionId === 's-alpha' &&
          typeof c.summary === 'string' &&
          typeof c.timeStart === 'string' &&
          typeof c.timeEnd === 'string' &&
          !('content' in c)
      ) && !JSON.stringify(chunk2.body).includes('CONTENT_ONLY_MARKER_END'),
      JSON.stringify(chunk2.body.chunks[0])
    );
    ok('limit=2 时 truncated=true', chunk2.body.truncated === true);
    const chunksAll = await getJson(chunksBase);
    const chunksExplicit = await getJson(`${chunksBase}&target=s-alpha`);
    ok(
      '缺省 target 就是本会话，缺省 limit 为 40',
      chunksAll.body.sessionId === 's-alpha' &&
        chunksAll.body.chunks.length <= 40 &&
        JSON.stringify(chunksAll.body.chunks) === JSON.stringify(chunksExplicit.body.chunks),
      `${chunksAll.body.chunks.length} 条`
    );
    const chunksBeta = await getJson(`${chunksBase}&target=s-beta`);
    ok(
      'target 只取目标会话的切片',
      chunksBeta.body.chunks.length > 0 &&
        chunksBeta.body.chunks.every((c: any) => c.sessionId === 's-beta'),
      `${chunksBeta.body.chunks.length} 条`
    );
    const chunksGamma = await getJson(`${chunksBase}&target=s-gamma`);
    ok(
      '范围外 target 返回空列表（不越权）',
      chunksGamma.body.chunks.length === 0 && chunksGamma.body.truncated === false,
      JSON.stringify(chunksGamma.body)
    );
    const chunkDenied = await getJson('/api/kb/graph/chunks?sessionId=s-alpha&scope=project');
    ok(
      '未开启 project → 403 且与图谱同码',
      chunkDenied.status === 403 && chunkDenied.body.code === 'knowledge_base_scope_denied',
      JSON.stringify(chunkDenied.body)
    );
    await bad('chunks 缺 sessionId → 400', '/api/kb/graph/chunks', 'kb_graph_bad_param');
    await bad('chunks scope 非法 → 400', '/api/kb/graph/chunks?sessionId=s-alpha&scope=bogus', 'kb_graph_bad_param');
    await bad('chunks limit=0 → 400', '/api/kb/graph/chunks?sessionId=s-alpha&limit=0', 'kb_graph_bad_param');
    await bad('chunks limit=41 → 400', '/api/kb/graph/chunks?sessionId=s-alpha&limit=41', 'kb_graph_bad_param');
    await bad('chunks target 空白 → 400', '/api/kb/graph/chunks?sessionId=s-alpha&target=%20', 'kb_graph_bad_param');
    const chunkMissing = await getJson('/api/kb/graph/chunks?sessionId=no-such-session&scope=session');
    ok(
      'chunks 会话不存在 → 404',
      chunkMissing.status === 404 && chunkMissing.body?.code === 'kb_graph_session_not_found',
      JSON.stringify({ s: chunkMissing.status, b: chunkMissing.body })
    );

    /* ── 4c. 引用溯源回放（P1） ── */
    section('B4c 溯源链 GET /api/kb/graph/trace');
    const traceRes = await getJson('/api/kb/graph/trace?sessionId=s-alpha&scope=workspace');
    ok(
      '200 且固定五拍',
      traceRes.status === 200 &&
        traceRes.body.steps.map((step: any) => step.kind).join(',') ===
          'question,search,hit,score,source',
      JSON.stringify(traceRes.body.steps?.map((step: any) => step.kind))
    );
    ok(
      '提问来自本轮用户消息',
      traceRes.body.steps[0].detail.includes('全景视图里会话节点按切片数量加权'),
      traceRes.body.steps[0].detail
    );
    ok(
      '检索拍读到 kb.search 工具事件',
      traceRes.body.steps[1].detail.includes('语义边') &&
        traceRes.body.steps[1].detail.includes('workspace'),
      traceRes.body.steps[1].detail
    );
    ok(
      '命中片段拍带脱敏摘要，相似度拍带分数',
      traceRes.body.steps[2].detail.includes('引用片段') &&
        traceRes.body.steps[3].score === 0.9123,
      JSON.stringify({ hit: traceRes.body.steps[2].detail, score: traceRes.body.steps[3].score })
    );
    ok(
      '来源拍指向可定位的会话节点，complete=true',
      traceRes.body.steps[4].nodeId === 's:s-beta' && traceRes.body.complete === true,
      JSON.stringify(traceRes.body.steps[4])
    );
    ok(
      '溯源响应不含 content 全文标记',
      !JSON.stringify(traceRes.body).includes('CONTENT_ONLY_MARKER_END')
    );
    const traceDenied = await getJson('/api/kb/graph/trace?sessionId=s-alpha&scope=project');
    ok(
      '未开启 project → 403 同码',
      traceDenied.status === 403 && traceDenied.body.code === 'knowledge_base_scope_denied',
      JSON.stringify(traceDenied.body)
    );
    await bad('trace 缺 sessionId → 400', '/api/kb/graph/trace', 'kb_graph_bad_param');
    await bad('trace scope 非法 → 400', '/api/kb/graph/trace?sessionId=s-alpha&scope=bogus', 'kb_graph_bad_param');
    const traceMissing = await getJson('/api/kb/graph/trace?sessionId=no-such-session&scope=session');
    ok(
      'trace 会话不存在 → 404',
      traceMissing.status === 404 && traceMissing.body?.code === 'kb_graph_session_not_found',
      JSON.stringify({ s: traceMissing.status, b: traceMissing.body })
    );

    /* ── 4d. 主题重命名与布局键（P2） ── */
    section('B4d 主题重命名 kb_meta 与布局键');
    const autoTopic = (ws.body.nodes as any[]).find(node => node.type === 'topic');
    const autoName = autoTopic?.name as string;
    ok('图谱响应带 layoutKey（范围 + 索引版本）', typeof ws.body.layoutKey === 'string' && ws.body.layoutKey.startsWith('workspace|'), String(ws.body.layoutKey));
    const namesBefore = await getJson('/api/kb/graph/topic-names');
    ok('GET topic-names 200', namesBefore.status === 200 && typeof namesBefore.body.names === 'object');
    const renamed = await sendJson('PUT', '/api/kb/graph/topic-names', { name: autoName, value: '自定义主题' });
    ok('PUT 主题重命名 200', renamed.status === 200 && renamed.body.names[autoName] === '自定义主题', JSON.stringify(renamed.body));
    const renamedGraph = await getJson('/api/kb/graph?sessionId=s-alpha&scope=workspace');
    const renamedTopic = (renamedGraph.body.nodes as any[]).find(node => node.type === 'topic');
    ok(
      '图谱里主题改名且保留 sourceName',
      renamedTopic?.name === '自定义主题' && renamedTopic?.sourceName === autoName,
      JSON.stringify(renamedTopic)
    );
    const restored = await sendJson('PUT', '/api/kb/graph/topic-names', { name: autoName, value: '' });
    ok('空值恢复单项默认名', restored.status === 200 && !restored.body.names[autoName]);
    const restoredGraph = await getJson('/api/kb/graph?sessionId=s-alpha&scope=workspace');
    const restoredTopic = (restoredGraph.body.nodes as any[]).find(node => node.type === 'topic');
    ok('清空映射后图谱回到自动名', restoredTopic?.name === autoName, JSON.stringify(restoredTopic));
    const badName = await sendJson('PUT', '/api/kb/graph/topic-names', { name: '', value: 'x' });
    ok('空自动名 → 400', badName.status === 400 && badName.body.code === 'kb_graph_bad_param');
    const resetNames = await sendJson('POST', '/api/kb/graph/topic-names/reset', {});
    ok('POST reset 200 且映射清空', resetNames.status === 200 && Object.keys(resetNames.body.names).length === 0);

    /* ── 5. 开启 project / all 后的范围 ── */
    section('B5 开启范围后的 project / all');
    const patchProject = await sendJson('PATCH', '/api/kb/policy', { allowProject: true });
    ok('开启 project 成功', patchProject.status === 200 && patchProject.body.allowProject === true);
    const proj = await getJson('/api/kb/graph?sessionId=s-alpha&scope=project');
    ok(
      'project 范围 200 且仍不含 gamma/secret',
      proj.status === 200 &&
        proj.body.scopeApplied === 'project' &&
        !sessionIdsOf(proj.body).includes('s-gamma') &&
        !sessionIdsOf(proj.body).includes('s-secret'),
      JSON.stringify(sessionIdsOf(proj.body))
    );
    const allStillDenied = await getJson('/api/kb/graph?sessionId=s-alpha&scope=all');
    ok('只开 project 时 all 仍 403', allStillDenied.status === 403);

    await sendJson('PATCH', '/api/kb/policy', { allowAll: true });
    const all = await getJson('/api/kb/graph?sessionId=s-alpha&scope=all');
    ok('all 范围 200', all.status === 200 && all.body.scopeApplied === 'all', JSON.stringify(all.body?.stats));
    const allIds = sessionIdsOf(all.body);
    ok(
      'all 范围含 gamma 与 secret 会话',
      allIds.includes('s-gamma') && allIds.includes('s-secret'),
      JSON.stringify(allIds)
    );
    const secretNode = nodeOf(all.body, 's-secret');
    ok('敏感标题已脱敏为「（标题已脱敏）」', secretNode.title === '（标题已脱敏）', secretNode.title);
    ok('响应任何位置都不含原始密钥', !JSON.stringify(all.body).includes(FAKE_SECRET));

    /* ── 6. limit 截断 ── */
    section('B6 limit 截断');
    const lim = await getJson('/api/kb/graph?sessionId=s-alpha&scope=workspace&limit=1');
    ok(
      'limit=1：1 个会话、truncated=true、无主题',
      lim.status === 200 &&
        lim.body.stats.sessions === 1 &&
        lim.body.truncated === true &&
        lim.body.stats.topics === 0,
      JSON.stringify(lim.body?.stats)
    );
    const lim2 = await getJson('/api/kb/graph?sessionId=s-alpha&scope=workspace&limit=2');
    ok('limit=2：2 个会话、truncated=true', lim2.body.stats.sessions === 2 && lim2.body.truncated === true);

    /* ── 7. 缓存失效（禁用/恢复会话即时生效） ── */
    section('B7 禁用/恢复会话与缓存失效');
    const disable = await sendJson('PATCH', '/api/kb/sessions/s-beta', { indexed: false });
    ok('禁用 beta 成功', disable.status === 200 && disable.body.state?.index_enabled === 0);
    const afterDisable = await getJson('/api/kb/graph?sessionId=s-alpha&scope=workspace');
    ok(
      '禁用后图谱立即不含 beta（缓存已失效）',
      afterDisable.status === 200 && !sessionIdsOf(afterDisable.body).includes('s-beta'),
      JSON.stringify(sessionIdsOf(afterDisable.body))
    );
    const enable = await sendJson('PATCH', '/api/kb/sessions/s-beta', { indexed: true });
    ok('恢复 beta 成功', enable.status === 200 && enable.body.state?.index_enabled === 1);
    const afterEnable = await getJson('/api/kb/graph?sessionId=s-alpha&scope=workspace');
    ok(
      '恢复后 beta 重新出现',
      afterEnable.status === 200 && sessionIdsOf(afterEnable.body).includes('s-beta'),
      JSON.stringify(sessionIdsOf(afterEnable.body))
    );
    ok(
      '重建切片后 citationId 仍可解析（chunk id 内容寻址，不误报 dropped）',
      (() => {
        const citAfter = (afterEnable.body.edges as any[]).find(
          e => e.kind === 'citation' && e.source === 's:s-alpha' && e.target === 's:s-beta'
        );
        return !!citAfter && citAfter.count === 2 && afterEnable.body.stats.droppedCitations === 0;
      })(),
      JSON.stringify({ edges: afterEnable.body.edges.filter((e: any) => e.kind === 'citation'), stats: afterEnable.body.stats })
    );

    /* ── 8. 幂等/确定性 ── */
    section('B8 同参数两次调用一致');
    const first = await getJson('/api/kb/graph?sessionId=s-alpha&scope=all');
    const second = await getJson('/api/kb/graph?sessionId=s-alpha&scope=all');
    const strip = (b: any) => JSON.stringify({ ...b, generatedAt: '' });
    ok('除 generatedAt 外完全一致', strip(first.body) === strip(second.body));
  } finally {
    await stopChild(child);
  }
}

async function main(): Promise<void> {
  await runPureChecks();
  await runFrontendPureChecks();
  await runE2e();
  console.log(`\n──────── 结果 ────────`);
  console.log(`检查项: ${checks}  失败: ${failures.length}`);
  if (failures.length > 0) {
    console.log(`失败项:\n${failures.map(name => `  - ${name}`).join('\n')}`);
    process.exitCode = 1;
  } else {
    console.log('全部通过。');
  }
  try {
    fs.rmSync(DATA_DIR, { recursive: true, force: true });
  } catch {
    /* Windows 上连接未释放时忽略，临时目录留在系统 temp */
  }
}

main().catch(err => {
  console.error('\n验证脚本异常退出:', err);
  process.exitCode = 1;
});
