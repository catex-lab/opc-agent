/**
 * 知识库关系图谱（P0）验证。
 *
 * 覆盖两层：
 *   [A] 纯函数层（不碰数据库）：质心、语义边阈值/Top-K、主题聚类与命名、
 *       引用边聚合/丢弃、孤立判定、截断、降级、确定性、无 content 字段；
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
