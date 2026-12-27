/**
 * 知识库关系图谱（P0 + P1）浏览器闸门。
 *
 * 不依赖 dist/：用 esbuild 把真实组件（KnowledgeBasePanel + GraphCanvas +
 * GraphSidebar + 令牌样式）打成临时夹具页，Playwright 拦住 /api/** 喂固定数据，
 * 全部交互走真实鼠标坐标（节点位置由组件输出的零尺寸标记取得，点击前用
 * elementFromPoint 自证点到的确实是画布）。
 *
 * 覆盖：
 *   [1] 三视图 tab：默认检索；切图谱/索引时页面尺寸恒定（页面化后不再跳变）
 *   [2] 图谱取数：scope=session、节点渲染数、stats、无溢出、画布真的画出了像素
 *   [3] 单击选中（真实鼠标）：右栏检查器字段、引用 ×N、证据摘要、语义项、主题 chip
 *   [4] 悬停 tooltip / 移开消失
 *   [5] 以它为中心：节点回到画布中心
 *   [6] 搜索 DSL：agent:/topic:/is:orphan/非法回退/清空（只高亮不隐藏）
 *   [7] 关系开关 / 主题筛选 / 参与者筛选 / 左栏孤立会话 / 设置浮层 4 旋钮与恢复默认
 *   [8] 范围确认弹窗：锁 → 提示 → 开启并切换 → 写策略 → 重新取数
 *   [9] 切回检索 / 索引管理：页面尺寸始终恒定，再进图谱也不变
 *  [10] 打开会话 / 双击会话：切路由并关闭面板；重新打开回到检索视图
 *  [11] 聚焦深度 1/2/3、单击重定中心、片段时序链、溯源五拍回放与定位（P1）
 *  [12] 检索命中卡 → 图谱定位 → 返回原视图（P1）
 *  [13] 时间轴回放：按 time_end 切片、播放/暂停、reduce-motion、关闭（P2）
 *  [14] 主题重命名（保存/取消/恢复默认）与布局记忆（P2）
 *  [15] 低缩放 LOD 只画主题与高分会话（P2）
 *  [16] 500 会话压测：首次收敛 ≤2.5s、帧率 ≥30fps、无内存增长（P2）
 *  [17] 降级提示（向量关闭）、错误态与重试、空态、截断提示
 *  [18] 浅 / 深主题换肤（Canvas 像素随令牌变化）与截图
 *  [19] 窄屏 <1120：右栏浮层、关闭按钮、无横向溢出
 *  [20] 全程无 pageerror / console.error
 *
 * 运行：node scripts/verify-kb-graph-ui.mjs
 */
import { createServer } from 'node:http';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import postcss from 'postcss';
import tailwindcss from 'tailwindcss';
import { resolveChromePath } from './lib/chrome.mjs';

const ROOT = process.cwd();
const OUT = join(ROOT, '.render-check', 'kb-graph');
const FIXTURE_DIR = join(tmpdir(), 'opc-kb-graph-ui-fixture');
const CHROME = resolveChromePath();

const failures = [];
const checks = { total: 0 };
function ok(condition, label, detail) {
  checks.total++;
  if (condition) console.log(`  ✓ ${label}${detail ? ` — ${detail}` : ''}`);
  else {
    console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`);
    failures.push(label);
  }
}
function section(title) {
  console.log(`\n${title}`);
}

/** 去掉 Tailwind 指令与 @layer utilities 块，只保留主题令牌与全局样式。 */
function themeTokensFromIndexCss(css) {
  let next = css
    .replace(/@tailwind\s+[a-z]+;/g, '')
    .replace(/@import\s+'\.\/[^']+\.css';/g, '');
  const marker = '@layer utilities {';
  const start = next.indexOf(marker);
  if (start >= 0) {
    let depth = 0;
    let end = -1;
    for (let i = next.indexOf('{', start); i < next.length; i++) {
      if (next[i] === '{') depth++;
      else if (next[i] === '}') {
        depth--;
        if (depth === 0) {
          end = i;
          break;
        }
      }
    }
    if (end >= 0) next = next.slice(0, start) + next.slice(end + 1);
  }
  return next;
}

const FIXTURE_ENTRY = String.raw`
import React, { useCallback, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { KnowledgeBasePanel, readSavedKbScope } from '../../../src/components/kb/KnowledgeBasePanel';
import './tokens.css';
import '../../../src/kb-ui.css';
import '../../../src/kb-graph.css';

const params = new URLSearchParams(window.location.search);
const scenario = params.get('state') || 'ready';

let allowProject = false;
let allowAll = false;
let graphFailOnce = scenario === 'error';

const calls = [];
const graphCalls = [];
const chunkCalls = [];
const traceCalls = [];
const topicNames = {};
window.__kbCalls = calls;
window.__graphCalls = graphCalls;
window.__chunkCalls = chunkCalls;
window.__traceCalls = traceCalls;
window.__topicNames = topicNames;
window.__kbOpened = null;
window.__kbPath = null;

const AGENTS = [
  { id: 'claude', name: 'Claude Code' },
  { id: 'workbuddy', name: 'WorkBuddy' },
  { id: 'codex', name: 'Codex CLI' },
];

const SESSIONS = [
  {
    id: 's:s1', type: 'session', sessionId: 's1', title: '重构权限中间件', kind: 'direct',
    agents: ['claude'], workspaceKey: '/work/opc', projectId: 'p1', chunkCount: 42,
    timeStart: '2026-11-02T09:00:00.000Z', timeEnd: '2026-11-02T10:20:00.000Z',
    topics: [{ id: 't:0', weight: 1 }], citedBy: 4, orphan: false,
  },
  {
    id: 's:s2', type: 'session', sessionId: 's2', title: '回填范围确认', kind: 'group',
    agents: ['workbuddy'], workspaceKey: '/work/opc', projectId: 'p1', chunkCount: 30,
    timeStart: '2026-11-01T07:00:00.000Z', timeEnd: '2026-11-01T08:05:00.000Z',
    topics: [{ id: 't:0', weight: 1 }, { id: 't:1', weight: 0.62 }], citedBy: 0, orphan: false,
  },
  {
    id: 's:s3', type: 'session', sessionId: 's3', title: '知识库索引设计', kind: 'direct',
    agents: ['codex'], workspaceKey: '/work/opc', projectId: 'p1', chunkCount: 18,
    timeStart: '2026-10-30T03:00:00.000Z', timeEnd: '2026-10-30T04:10:00.000Z',
    topics: [{ id: 't:1', weight: 1 }], citedBy: 0, orphan: false,
  },
  {
    id: 's:s4', type: 'session', sessionId: 's4', title: '旧版权限排查', kind: 'direct',
    agents: ['claude'], workspaceKey: '/work/legacy', projectId: 'p2', chunkCount: 9,
    timeStart: '2026-10-28T02:00:00.000Z', timeEnd: '2026-10-28T02:30:00.000Z',
    topics: [{ id: 't:1', weight: 0.75 }], citedBy: 0, orphan: false,
  },
  {
    id: 's:s5', type: 'session', sessionId: 's5', title: '闲聊：周末计划', kind: 'direct',
    agents: ['codex'], workspaceKey: '/work/opc', projectId: 'p1', chunkCount: 3,
    timeStart: '2026-10-27T11:00:00.000Z', timeEnd: '2026-10-27T11:10:00.000Z',
    topics: [], citedBy: 0, orphan: true,
  },
];

const TOPICS = [
  { id: 't:0', type: 'topic', name: '权限中间件', colorIndex: 0, sessionCount: 2 },
  { id: 't:1', type: 'topic', name: '知识库索引', colorIndex: 1, sessionCount: 3 },
];

const EDGES = [
  { id: 'e:t:0:s1', source: 't:0', target: 's:s1', kind: 'topic', weight: 1 },
  { id: 'e:t:0:s2', source: 't:0', target: 's:s2', kind: 'topic', weight: 1 },
  { id: 'e:t:1:s2', source: 't:1', target: 's:s2', kind: 'topic', weight: 0.62 },
  { id: 'e:t:1:s3', source: 't:1', target: 's:s3', kind: 'topic', weight: 1 },
  { id: 'e:t:1:s4', source: 't:1', target: 's:s4', kind: 'topic', weight: 0.75 },
  { id: 'e:sem:s1:s2', source: 's:s1', target: 's:s2', kind: 'semantic', weight: 0.72 },
  { id: 'e:sem:s2:s3', source: 's:s2', target: 's:s3', kind: 'semantic', weight: 0.51 },
  {
    id: 'e:cite:s3:s1', source: 's:s3', target: 's:s1', kind: 'citation', weight: 1, count: 3,
    reason: '把 token 注入逻辑收回到权限中间件，统一 fail closed。',
  },
  {
    id: 'e:cite:s2:s1', source: 's:s2', target: 's:s1', kind: 'citation', weight: 1, count: 1,
    reason: '权限中间件的失败路径沿用 fail closed。',
  },
];

function graphPayload() {
  const namedTopics = TOPICS.map(topic =>
    topicNames[topic.name]
      ? { ...topic, name: topicNames[topic.name], sourceName: topic.name }
      : topic
  );
  if (scenario === 'empty') {
    return {
      scopeApplied: 'session', layoutKey: 'session|test-v1', generatedAt: '2026-12-20T10:00:00.000Z',
      degraded: { vectors: false }, nodes: [], edges: [],
      stats: { sessions: 0, topics: 0, edges: 0, orphans: 0, droppedCitations: 0 },
      truncated: false,
    };
  }
  if (scenario === 'degraded') {
    const nodes = [SESSIONS[0], SESSIONS[2], SESSIONS[4]].map(item => ({ ...item, topics: [] }));
    const edges = [EDGES[7]];
    return {
      scopeApplied: 'session', layoutKey: 'session|test-v1', generatedAt: '2026-12-20T10:00:00.000Z',
      degraded: { vectors: true }, nodes: nodes, edges: edges,
      stats: { sessions: 3, topics: 0, edges: 1, orphans: 1, droppedCitations: 0 },
      truncated: false,
    };
  }
  if (scenario === 'stress') {
    const nodes = Array.from({ length: 500 }, (_, index) => ({
      id: 's:stress-' + index,
      type: 'session',
      sessionId: 'stress-' + index,
      title: '压测会话 ' + (index + 1),
      kind: index % 3 === 0 ? 'group' : 'direct',
      agents: index % 2 === 0 ? ['codex'] : ['claude'],
      workspaceKey: 'ws',
      projectId: null,
      chunkCount: 5,
      timeStart: '2026-10-01T00:00:00.000Z',
      timeEnd: '2026-10-0' + (1 + (index % 9)) + 'T0' + (index % 10) + ':00:00.000Z',
      topics: [],
      citedBy: 0,
      orphan: true,
    }));
    return {
      scopeApplied: 'session', layoutKey: 'stress|test-v1', generatedAt: '2026-12-20T10:00:00.000Z',
      degraded: { vectors: false },
      nodes: nodes,
      edges: [],
      stats: { sessions: 500, topics: 0, edges: 0, orphans: 500, droppedCitations: 0 },
      truncated: false,
    };
  }
  return {
    scopeApplied: 'session', layoutKey: 'session|test-v1', generatedAt: '2026-12-20T10:00:00.000Z',
    degraded: { vectors: false },
    nodes: [...SESSIONS, ...namedTopics],
    edges: EDGES,
    stats: { sessions: 5, topics: 2, edges: 9, orphans: 1, droppedCitations: 1 },
    truncated: scenario === 'truncated',
  };
}

function statusPayload() {
  return {
    initialized: true,
    chunkCount: 386,
    sessionCount: 5,
    sizeBytes: 1887436,
    lastBackfillAt: '2026-11-03T02:18:00.000Z',
    scopePolicy: { allowProject: allowProject, allowAll: allowAll },
    policy: { allowProject: allowProject, allowAll: allowAll },
    optedOut: 0,
    disabledSessionCount: 0,
    disabledByReason: { user: 0, autoFailure: 0 },
    disabledSessions: [],
  };
}

const CHUNKS = [
  {
    id: 'chunk-1', sessionId: 's1', summary: '把 token 注入逻辑收回到权限中间件',
    timeStart: '2026-11-02T09:12:00.000Z', timeEnd: '2026-11-02T09:13:00.000Z',
  },
  {
    id: 'chunk-2', sessionId: 's1', summary: '权限中间件的失败路径统一 fail closed',
    timeStart: '2026-11-02T09:31:00.000Z', timeEnd: '2026-11-02T09:32:00.000Z',
  },
  {
    id: 'chunk-4', sessionId: 's4', summary: '旧版权限排查的临时绕过方案',
    timeStart: '2026-10-28T02:12:00.000Z', timeEnd: '2026-10-28T02:13:00.000Z',
  },
];

const TRACE_STEPS = [
  { kind: 'question', label: '本轮提问', detail: '图谱里哪些会话讲过引用溯源？' },
  { kind: 'search', label: '首轮注入 · kb.search', detail: 'workspace · 引用溯源' },
  {
    kind: 'hit', label: '命中片段', detail: '把 token 注入逻辑收回到权限中间件',
    citationId: 'chunk-1',
  },
  { kind: 'score', label: '命中相似度', detail: '余弦相似度 0.912', score: 0.912 },
  { kind: 'source', label: '来源会话', detail: '回填范围确认', nodeId: 's:s2' },
];

function json(data, statusCode) {
  return new Response(JSON.stringify(data), {
    status: statusCode || 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

window.fetch = async function (input, init) {
  const url = String(input);
  const method = ((init && init.method) || 'GET').toUpperCase();
  let body = null;
  if (init && init.body) {
    try { body = JSON.parse(init.body); } catch { body = null; }
  }
  calls.push({ method: method, url: url, body: body });

  // 子路径必须先于通用 /api/kb/graph 分支，否则会被当成主图谱请求吞掉。
  if (url.indexOf('/api/kb/graph/topic-names/reset') >= 0 && method === 'POST') {
    Object.keys(topicNames).forEach(key => delete topicNames[key]);
    return json({ names: topicNames });
  }
  if (url.indexOf('/api/kb/graph/topic-names') >= 0) {
    if (method === 'PUT') {
      const name = body && typeof body.name === 'string' ? body.name : '';
      const value = body && typeof body.value === 'string' ? body.value.trim() : '';
      if (!name) return json({ error: '主题名不合法', code: 'kb_graph_bad_param' }, 400);
      if (value) topicNames[name] = value;
      else delete topicNames[name];
    }
    return json({ names: topicNames });
  }
  if (url.indexOf('/api/kb/graph/chunks') >= 0) {
    const query = new URL(url, window.location.href).searchParams;
    const target = query.get('target') || '';
    chunkCalls.push({
      url: url,
      scope: query.get('scope'),
      sessionId: query.get('sessionId'),
      target: target,
      limit: query.get('limit'),
    });
    return json({
      scopeApplied: query.get('scope') || 'session',
      sessionId: target,
      chunks: CHUNKS.filter(item => !target || item.sessionId === target),
      truncated: false,
    });
  }
  if (url.indexOf('/api/kb/graph/trace') >= 0) {
    const query = new URL(url, window.location.href).searchParams;
    traceCalls.push({ url: url, scope: query.get('scope'), sessionId: query.get('sessionId') });
    return json({ sessionId: query.get('sessionId') || 's1', steps: TRACE_STEPS, complete: true });
  }
  if (url.indexOf('/api/kb/graph') >= 0) {
    const query = new URL(url, window.location.href).searchParams;
    const scope = query.get('scope');
    graphCalls.push({ url: url, scope: scope, sessionId: query.get('sessionId') });
    if (graphFailOnce) {
      graphFailOnce = false;
      return json({ error: '图谱生成失败', code: 'kb_graph_failed' }, 500);
    }
    if (scope === 'project' && !allowProject) {
      return json({ error: '当前范围未开启', code: 'knowledge_base_scope_denied' }, 403);
    }
    if (scope === 'all' && !allowAll) {
      return json({ error: '当前范围未开启', code: 'knowledge_base_scope_denied' }, 403);
    }
    return json(graphPayload());
  }
  if (url.indexOf('/api/kb/policy') >= 0 && method === 'PATCH') {
    if (body && body.allowProject) allowProject = true;
    if (body && body.allowAll) allowAll = true;
    return json({ allowProject: allowProject, allowAll: allowAll });
  }
  if (url.indexOf('/api/kb/status') >= 0) return json(statusPayload());
  if (url.indexOf('/api/kb/tool-policy') >= 0) {
    return json({
      maxPerTurn: 2,
      agents: [
        { id: 'claude', name: 'Claude Code', supported: true, enabled: true },
        { id: 'workbuddy', name: 'WorkBuddy', supported: true, enabled: false },
      ],
    });
  }
  if (url.indexOf('/api/kb/search') >= 0 && method === 'POST') {
    return json({
      query: body ? body.query : '', scope: body ? body.scope : 'session', mode: 'fts',
      scopeApplied: body ? body.scope : 'session',
      hits: [{
        citationId: 'chunk-1', sessionId: 's3', agentId: 'codex', authorAgentId: 'codex',
        workspaceKey: '/work/opc', projectId: 'p1', role: 'assistant', sourceType: 'direct',
        visibility: 'normal', summary: '知识库索引的分片策略',
        snippet: '按会话分片，切片内容脱敏后入库。', content: '脱敏正文',
        messageIds: ['m1'], tokenCount: 12,
        timeStart: '2026-10-30T03:10:00.000Z', timeEnd: '2026-10-30T03:11:00.000Z',
        score: 0.91, redactedCount: 0,
      }],
      tokensUsed: 12, filteredOut: 0, topK: 4, maxTokens: 900,
    });
  }
  if (url.indexOf('/api/kb/backfill') >= 0 || url.indexOf('/api/kb/rebuild') >= 0) {
    return json({ sessions: 5, indexedSessions: 5, skippedSessions: 0, messages: 40, chunks: 120, errors: 0, since: null });
  }
  if (url.indexOf('/api/sessions') >= 0) {
    return json({ sessions: [
      { id: 's1', title: '重构权限中间件', kind: 'direct', created_at: '2026-11-02T09:00:00.000Z' },
      { id: 's2', title: '回填范围确认', kind: 'group', created_at: '2026-11-01T07:00:00.000Z' },
      { id: 's3', title: '知识库索引设计', kind: 'direct', created_at: '2026-10-30T03:00:00.000Z' },
    ] });
  }
  if (url.indexOf('/api/agents') >= 0) return json({ agents: AGENTS });
  return json({});
};

function LocationProbe({ onLeaveKnowledge }) {
  const location = useLocation();
  useEffect(() => {
    window.__kbPath = location.pathname;
    /* 真实 App 里 navigate 到 /chat/:id 就离开 /knowledge 路由、面板随之卸载；
       夹具没有整页路由，用「路径不再是初始锚点」模拟这一卸载，
       否则 [10] 的打开会话/双击断言会看到面板仍开着。 */
    if (location.pathname !== '/chat/s1') onLeaveKnowledge();
  }, [location.pathname, onLeaveKnowledge]);
  return null;
}

function Fixture() {
  const [scope, setScope] = useState(() => readSavedKbScope('s1'));
  const [open, setOpen] = useState(true);
  const leaveKnowledge = useCallback(function () { setOpen(false); }, []);
  return (
    <MemoryRouter initialEntries={['/chat/s1']}>
      <LocationProbe onLeaveKnowledge={leaveKnowledge} />
      {/* 2026-12-21 页面化：.kb-page 现在是 flex:1 的整页组件，需要外层
          flex 容器模拟真实 App「占满导航条右侧」；夹具里直接用视口当容器。 */}
      <div style={{ display: 'flex', width: '100vw', height: '100vh' }}>
        <KnowledgeBasePanel
          open={open}
          sessionId="s1"
          sessionTitle="重构权限中间件"
          scope={scope}
          onScopeChange={setScope}
          onClose={() => setOpen(false)}
          onOpenConversation={function (sessionId, messageId) {
            window.__kbOpened = { sessionId: sessionId, messageId: messageId };
          }}
        />
      </div>
      {!open ? (
        <button type="button" data-reopen onClick={() => setOpen(true)}>重新打开知识库</button>
      ) : null}
    </MemoryRouter>
  );
}

createRoot(document.getElementById('root')).render(<Fixture />);
`;

const SRC_ROOT = join(ROOT, 'src').replace(/\\/g, '/');
const FIXTURE_SOURCE = FIXTURE_ENTRY.replace(/'\.\.\/\.\.\/\.\.\/src\//g, `'${SRC_ROOT}/`);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
};

const server = createServer(async (req, res) => {
  try {
    let path = decodeURIComponent(req.url.split('?')[0]);
    if (path === '/') path = '/index.html';
    const file = join(FIXTURE_DIR, path);
    const body = await readFile(file);
    res.writeHead(200, { 'Content-Type': MIME[extname(file)] || 'application/octet-stream' });
    res.end(body);
  } catch (error) {
    res.writeHead(404).end(String(error));
  }
});

await mkdir(OUT, { recursive: true });
await mkdir(FIXTURE_DIR, { recursive: true });

const indexCss = [
  await readFile(join(ROOT, 'src', 'styles', 'tokens.css'), 'utf8'),
  await readFile(join(ROOT, 'src', 'index.css'), 'utf8'),
].join('\n');
await writeFile(join(FIXTURE_DIR, 'tokens.css'), themeTokensFromIndexCss(indexCss), 'utf8');
await writeFile(join(FIXTURE_DIR, 'entry.tsx'), FIXTURE_SOURCE, 'utf8');
await writeFile(
  join(FIXTURE_DIR, 'index.html'),
  '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">' +
    '<link rel="icon" href="data:,">' +
    '<link rel="stylesheet" href="./entry.css">' +
    '<link rel="stylesheet" href="./utilities.css"></head>' +
    '<body style="margin:0;background:var(--td-bg-color-page)"><div id="root"></div>' +
    '<script src="./entry.js"></script></body></html>',
  'utf8'
);

const utilities = await postcss([
  tailwindcss({
    config: join(ROOT, 'tailwind.config.js'),
    content: [`${join(ROOT, 'src').replace(/\\/g, '/')}/**/*.{tsx,ts}`],
    corePlugins: { preflight: false },
  }),
]).process('@tailwind utilities;', { from: undefined });
await writeFile(join(FIXTURE_DIR, 'utilities.css'), utilities.css, 'utf8');

await build({
  entryPoints: [join(FIXTURE_DIR, 'entry.tsx')],
  outdir: FIXTURE_DIR,
  entryNames: 'entry',
  bundle: true,
  format: 'iife',
  platform: 'browser',
  jsx: 'automatic',
  define: { 'process.env.NODE_ENV': '"production"' },
  nodePaths: [join(ROOT, 'node_modules')],
  loader: { '.svg': 'dataurl', '.png': 'dataurl', '.webp': 'dataurl' },
  logLevel: 'silent',
});

for (const name of ['entry.tsx', 'tokens.css']) {
  await unlink(join(FIXTURE_DIR, name)).catch(() => {});
}

await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;

const browser = await chromium.launch({ executablePath: CHROME, headless: true });
const context = await browser.newContext({
  viewport: { width: 1440, height: 960 },
  deviceScaleFactor: 1,
});

const tracked = [];

/** 打开夹具页；默认 reduce-motion（布局同步收敛，位置确定），动画路径单独用一页验。 */
async function openPage(scenario, options = {}) {
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(`pageerror: ${error.message}`));
  page.on('console', message => {
    if (message.type() === 'error') errors.push(`console: ${message.text()}`);
  });
  if (options.reduced !== false) await page.emulateMedia({ reducedMotion: 'reduce' });
  if (options.viewport) await page.setViewportSize(options.viewport);
  await page.goto(`${base}/index.html?state=${scenario}`, { waitUntil: 'load' });
  await page.addStyleTag({
    content: '*, *::before, *::after { transition: none !important; }',
  });
  await page.waitForSelector('[data-kb-panel]');
  await page.waitForSelector('[data-kb-view-tab="graph"]');
  tracked.push({ page, errors });
  return page;
}

async function frames(page, count = 2) {
  await page.evaluate(
    n => new Promise(resolve => {
      let left = n;
      const tick = () => {
        left -= 1;
        if (left <= 0) resolve();
        else requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    }),
    count
  );
}

async function graphCallCount(page) {
  return page.evaluate(() => window.__graphCalls.length);
}

async function enterGraph(page) {
  const before = await graphCallCount(page);
  await page.locator('[data-kb-view-tab="graph"]').click();
  await page.waitForSelector('[data-kb-graph-view]');
  await page.waitForFunction(count => window.__graphCalls.length >= count, before + 1, { timeout: 10000 });
  await page.waitForSelector('[data-kb-graph-canvas][data-kb-graph-settled="1"]', { timeout: 15000 });
  await frames(page, 2);
}

async function markerIds(page) {
  return page.evaluate(() =>
    Array.from(document.querySelectorAll('[data-kb-graph-node]')).map(el =>
      el.getAttribute('data-kb-graph-node')
    )
  );
}

async function markerCount(page) {
  return page.evaluate(() => document.querySelectorAll('[data-kb-graph-node]').length);
}

/** 读取节点在视口中的真实坐标，并自证该点最上层元素就是画布（不是浮层/按钮）。 */
async function nodePoint(page, id) {
  return page.evaluate(nodeId => {
    const el = document.querySelector(`[data-kb-graph-node="${nodeId}"]`);
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    const x = rect.left;
    const y = rect.top;
    const top = document.elementFromPoint(x, y);
    return {
      x,
      y,
      topTag: top ? top.tagName : '',
      isCanvas: !!top && top.hasAttribute('data-kb-graph-canvas-el'),
    };
  }, id);
}

/** 取节点中心像素的 alpha，用来证明聚焦态选中没有把远处节点压暗。 */
async function nodeAlpha(page, id) {
  return page.evaluate(nodeId => {
    const canvas = document.querySelector('[data-kb-graph-canvas-el]');
    const marker = document.querySelector(`[data-kb-graph-node="${nodeId}"]`);
    if (!canvas || !marker) return -1;
    const cr = canvas.getBoundingClientRect();
    const mr = marker.getBoundingClientRect();
    const dpr = canvas.width / cr.width;
    const x = Math.round((mr.left - cr.left) * dpr);
    const y = Math.round((mr.top - cr.top) * dpr);
    return canvas.getContext('2d').getImageData(x, y, 1, 1).data[3];
  }, id);
}

async function waitMarkerIds(page, expected) {
  await page.waitForFunction(
    ids => {
      const actual = Array.from(document.querySelectorAll('[data-kb-graph-node]'))
        .map(el => el.getAttribute('data-kb-graph-node'))
        .sort();
      return actual.join(',') === ids.slice().sort().join(',');
    },
    expected,
    { timeout: 5000 }
  );
}

/** 找一个离所有节点都远、且最上层就是画布的空白点。 */
async function blankCanvasPoint(page) {
  return page.evaluate(() => {
    const canvas = document.querySelector('[data-kb-graph-canvas-el]');
    const rect = canvas.getBoundingClientRect();
    const markers = Array.from(document.querySelectorAll('[data-kb-graph-node]')).map(el => {
      const r = el.getBoundingClientRect();
      return { x: r.left, y: r.top };
    });
    for (let gy = 1; gy <= 9; gy++) {
      for (let gx = 1; gx <= 9; gx++) {
        const x = rect.left + (rect.width * gx) / 10;
        const y = rect.top + (rect.height * gy) / 10;
        const top = document.elementFromPoint(x, y);
        if (!top || !top.hasAttribute('data-kb-graph-canvas-el')) continue;
        if (markers.every(m => Math.hypot(m.x - x, m.y - y) > 40)) return { x, y };
      }
    }
    return null;
  });
}

async function clickNode(page, id) {
  const point = await nodePoint(page, id);
  if (!point) return { ok: false, reason: '节点标记不存在' };
  if (!point.isCanvas) {
    return { ok: false, reason: `(${point.x.toFixed(1)}, ${point.y.toFixed(1)}) 最上层是 ${point.topTag}` };
  }
  await page.mouse.move(point.x, point.y);
  await page.mouse.click(point.x, point.y);
  await frames(page, 2);
  return { ok: true, ...point };
}

async function statsText(page) {
  return (await page.locator('[data-kb-graph-stats]').innerText()).trim();
}

async function waitStats(page, fragment) {
  await page.waitForFunction(
    text => {
      const el = document.querySelector('[data-kb-graph-stats]');
      return !!el && el.innerText.includes(text);
    },
    fragment,
    { timeout: 5000 }
  );
}

async function panelWidth(page) {
  return page.evaluate(() => Math.round(document.querySelector('[data-kb-panel]').getBoundingClientRect().width));
}

/** 等路由路径变化落地（navigate 与 onClose 同批提交，LocationProbe 的 effect 晚一拍）。 */
async function waitPath(page, expected) {
  try {
    await page.waitForFunction(path => window.__kbPath === path, expected, { timeout: 3000 });
    return true;
  } catch {
    return false;
  }
}

async function panelHeight(page) {
  return page.evaluate(() => Math.round(document.querySelector('[data-kb-panel]').getBoundingClientRect().height));
}

/**
 * 2026-12-21 页面化：三视图共用同一外框，尺寸必须恒定。
 * 以检索态为基准记录宽高，后续切图谱/索引/重开都用同一个基准比对 ——
 * 这正是本次改造要守住的「切 tab 不跳尺寸」不变量。
 */
let pageBaseline = null;

try {
  /* ══════════════ [1] 三视图 tab 与面板尺寸 ══════════════ */
  section('[1] 三视图 tab 与面板尺寸');
  const main = await openPage('ready');
  const tabInfo = await main.evaluate(() => ({
    view: document.querySelector('[data-kb-panel]').getAttribute('data-kb-view'),
    tabs: Array.from(document.querySelectorAll('[data-kb-view-tab]')).map(el => ({
      id: el.getAttribute('data-kb-view-tab'),
      text: el.innerText.trim(),
      selected: el.getAttribute('aria-selected'),
      role: el.getAttribute('role'),
    })),
    graphCalls: window.__graphCalls.length,
  }));
  ok(tabInfo.view === 'search', '默认视图是检索');
  ok(tabInfo.tabs.length === 3, '头部有 3 个视图 tab', `${tabInfo.tabs.length} 个`);
  ok(
    tabInfo.tabs.map(tab => tab.text).join('|') === '检索|关系图谱|索引管理',
    'tab 文案依次是检索 / 关系图谱 / 索引管理',
    tabInfo.tabs.map(tab => tab.text).join('|')
  );
  ok(tabInfo.tabs.every(tab => tab.role === 'tab'), 'tab 带 role=tab');
  ok(tabInfo.tabs.find(tab => tab.id === 'search')?.selected === 'true', '检索 tab aria-selected=true');
  ok(tabInfo.graphCalls === 0, '未进图谱视图时不请求 /api/kb/graph');
  pageBaseline = { w: await panelWidth(main), h: await panelHeight(main) };
  ok(
    pageBaseline.w > 900 && pageBaseline.h > 600,
    '检索态占满整页（撑满视口）',
    `${pageBaseline.w}×${pageBaseline.h}`
  );
  ok(
    await main.evaluate(() => document.querySelector('[data-kb-panel]').classList.contains('kb-page')),
    '面板是原生页面 .kb-page（不再是覆盖弹层）'
  );
  ok((await main.locator('[data-kb-search-section]').count()) === 1, '检索区可见');

  /* ══════════════ [2] 进入图谱视图 ══════════════ */
  section('[2] 进入图谱视图：尺寸、取数、节点渲染');
  await enterGraph(main);
  const graphInfo = await main.evaluate(() => {
    const panel = document.querySelector('[data-kb-panel]');
    const canvas = document.querySelector('[data-kb-graph-canvas-el]');
    const wrap = document.querySelector('[data-kb-graph-canvas]');
    const rect = canvas.getBoundingClientRect();
    const markers = Array.from(document.querySelectorAll('[data-kb-graph-node]'));
    return {
      view: panel.getAttribute('data-kb-view'),
      panelScrollW: panel.scrollWidth,
      panelClientW: panel.clientWidth,
      docScrollW: document.documentElement.scrollWidth,
      innerW: window.innerWidth,
      canvasW: Math.round(rect.width),
      canvasH: Math.round(rect.height),
      canvasPixelsW: canvas.width,
      canvasPixelsH: canvas.height,
      settled: wrap.getAttribute('data-kb-graph-settled'),
      markerCount: markers.length,
      sessionMarkers: markers.filter(el => el.getAttribute('data-kb-graph-node-type') === 'session').length,
      topicMarkers: markers.filter(el => el.getAttribute('data-kb-graph-node-type') === 'topic').length,
      lastCall: window.__graphCalls[window.__graphCalls.length - 1],
    };
  });
  ok(graphInfo.view === 'graph', 'data-kb-view=graph');
  ok(
    (await panelWidth(main)) === pageBaseline.w && (await panelHeight(main)) === pageBaseline.h,
    '切到图谱页面尺寸不变（消除 680↔1320 跳变）',
    `${await panelWidth(main)}×${await panelHeight(main)}（基准 ${pageBaseline.w}×${pageBaseline.h}）`
  );
  ok(graphInfo.lastCall.scope === 'session' && graphInfo.lastCall.sessionId === 's1', '取数带 sessionId=s1&scope=session', JSON.stringify(graphInfo.lastCall));
  ok(graphInfo.canvasW > 300 && graphInfo.canvasH > 300, '画布有实际尺寸', `${graphInfo.canvasW}×${graphInfo.canvasH}`);
  ok(graphInfo.canvasPixelsW >= graphInfo.canvasW && graphInfo.canvasPixelsH >= graphInfo.canvasH, '画布按 DPR 分配像素', `${graphInfo.canvasPixelsW}×${graphInfo.canvasPixelsH}`);
  ok(graphInfo.markerCount === 7 && graphInfo.sessionMarkers === 5 && graphInfo.topicMarkers === 2, '渲染 5 个会话 + 2 个主题节点', JSON.stringify({ total: graphInfo.markerCount, session: graphInfo.sessionMarkers, topic: graphInfo.topicMarkers }));
  ok(graphInfo.settled === '1', '力导向已收敛（settled=1）');
  ok(graphInfo.panelScrollW <= graphInfo.panelClientW + 1, '面板无横向溢出', `${graphInfo.panelScrollW}/${graphInfo.panelClientW}`);
  ok(graphInfo.docScrollW <= graphInfo.innerW + 1, '页面无横向溢出', `${graphInfo.docScrollW}/${graphInfo.innerW}`);
  const stats0 = await statsText(main);
  ok(
    stats0.includes('5 个会话') && stats0.includes('2 个主题') && stats0.includes('9 条关系'),
    '画布统计显示会话 / 主题 / 关系数',
    stats0
  );
  const sidebarInfo = await main.evaluate(() => ({
    picker: document.querySelector('[data-kb-scope-picker]')?.innerText || '',
    relations: Array.from(document.querySelectorAll('[data-kb-graph-relation]')).map(el => ({
      kind: el.getAttribute('data-kb-graph-relation'),
      checked: el.checked,
    })),
    topics: Array.from(document.querySelectorAll('[data-kb-graph-topic]')).map(el => el.getAttribute('data-kb-graph-topic')),
    agents: Array.from(document.querySelectorAll('[data-kb-graph-agent]')).map(el => el.getAttribute('data-kb-graph-agent')),
    overview: !!document.querySelector('[data-kb-graph-inspector-overview]'),
  }));
  ok(sidebarInfo.picker.includes('本会话'), '策略未开启「全部」时页头范围回落到本会话', sidebarInfo.picker);
  ok((await main.locator('[data-kb-graph-scope]').count()) === 0, '左栏不再重复范围按钮组');
  await main.locator('[data-kb-scope-picker]').click();
  await main.waitForSelector('[data-kb-scope-menu]');
  const scopeOpts = await main.evaluate(() => Array.from(document.querySelectorAll('[data-kb-scope-option]')).map(el => ({
    id: el.getAttribute('data-kb-scope-option'),
    selected: el.getAttribute('aria-selected'),
    locked: el.getAttribute('data-kb-scope-locked'),
  })));
  ok(scopeOpts.find(item => item.id === 'session')?.selected === 'true', '策略未开启「全部」时范围下拉回落到本会话');
  ok(scopeOpts.find(item => item.id === 'project')?.locked === 'true', '「本项目」默认上锁');
  await main.locator('[data-kb-scope-picker]').click();
  await main.waitForSelector('[data-kb-scope-menu]', { state: 'detached' });
  ok(sidebarInfo.relations.length === 3 && sidebarInfo.relations.every(item => item.checked), '三种关系默认全开');
  ok(sidebarInfo.topics.join(',') === 't:0,t:1', '左栏列出两个主题', sidebarInfo.topics.join(','));
  ok(sidebarInfo.agents.length === 3, '左栏列出三个参与者', sidebarInfo.agents.join(','));
  ok(sidebarInfo.overview, '未选中时右栏显示图谱概览');
  // 右栏默认折叠：临时展开读取真实可见的概览文案（innerText 对隐藏容器为空），随后恢复折叠，
  // 保证 [3] 段仍从折叠态出发验证「选中不自动展开」
  await main.locator('[data-kb-graph-detail-toggle]').click();
  const droppedText = await main.locator('[data-kb-graph-dropped]').innerText();
  ok(droppedText.includes('1 条引用'), '概览提示丢弃的引用条数', droppedText);
  await main.locator('[data-kb-graph-detail-toggle]').click();
  await main.waitForTimeout(320); // 等右栏 0.22s 折叠过渡结束，避免 [3] 段在中间态取节点坐标

  /* ══════════════ [3] 单击选中 → 右栏检查器 ══════════════ */
  section('[3] 单击选中（真实鼠标坐标）与右栏检查器');
  const clickS1 = await clickNode(main, 's:s1');
  ok(clickS1.ok, '真实鼠标点到会话节点 s1（elementFromPoint 自证是画布）', clickS1.ok ? `(${clickS1.x.toFixed(1)}, ${clickS1.y.toFixed(1)})` : clickS1.reason);
  if (clickS1.ok) {
    // 右栏默认折叠且选中不自动展开：先点「详情」展开，再断言检查器可见内容
    if ((await main.locator('[data-kb-graph-view]').getAttribute('data-right-collapsed')) === 'true') {
      await main.locator('[data-kb-graph-detail-toggle]').click();
      await frames(main, 2);
    }
    const insp = await main.evaluate(() => {
      const root = document.querySelector('[data-kb-graph-inspector]');
      return {
        node: root.getAttribute('data-inspector-node'),
        text: root.innerText,
        incoming: root.querySelectorAll('[data-kb-graph-citation="incoming"] [data-kb-graph-citation-item]').length,
        outgoing: root.querySelectorAll('[data-kb-graph-citation="outgoing"] [data-kb-graph-citation-item]').length,
        evidence: root.querySelectorAll('[data-kb-graph-evidence]').length,
        evidenceText: Array.from(root.querySelectorAll('[data-kb-graph-evidence]')).map(el => el.innerText).join('\n'),
        semantic: root.querySelectorAll('[data-kb-graph-rel-item="semantic"]').length,
        badge: root.querySelector('.kb-graph-cite-badge')?.innerText || '',
        topicChips: Array.from(root.querySelectorAll('[data-kb-graph-topic-chip]')).map(el => el.getAttribute('data-kb-graph-topic-chip')),
        openBtn: !!root.querySelector('[data-kb-graph-open-session]'),
        centerBtn: !!root.querySelector('[data-kb-graph-center-node]'),
      };
    });
    ok(insp.node === 's:s1', '检查器切到选中的节点 s:s1', insp.node);
    ok(insp.text.includes('重构权限中间件'), '检查器显示会话标题');
    ok(/切片数\s*42/.test(insp.text) && /被引用\s*4/.test(insp.text), '检查器显示切片数 42 与被引用 4');
    ok(insp.topicChips.join(',') === 't:0', '检查器显示主题归属 chip', insp.topicChips.join(','));
    ok(insp.semantic === 1, '语义相近列出 1 条', `${insp.semantic} 条`);
    ok(insp.incoming === 2 && insp.outgoing === 0, '引用关系分组：被引用 2 / 引用出 0', `${insp.incoming}/${insp.outgoing}`);
    ok(insp.badge === '×3', '重复引用显示 ×3 徽标', insp.badge);
    ok(insp.evidence === 2 && insp.evidenceText.includes('fail closed'), '证据摘要 2 条且含片段摘要');
    ok(insp.openBtn && insp.centerBtn, '检查器有「打开会话」与「以它为中心」');
    ok(
      (await main.locator('[data-kb-graph-view]').getAttribute('data-inspector-open')) === 'true',
      'data-inspector-open=true'
    );
  }

  /* ══════════════ [4] 悬停 tooltip ══════════════ */
  section('[4] 悬停 tooltip 与移开消失');
  const s2Point = await nodePoint(main, 's:s2');
  ok(!!s2Point && s2Point.isCanvas, 's2 节点可被真实鼠标命中', s2Point ? `(${s2Point.x.toFixed(1)}, ${s2Point.y.toFixed(1)}) top=${s2Point.topTag}` : 'missing');
  if (s2Point && s2Point.isCanvas) {
    await main.mouse.move(s2Point.x, s2Point.y);
    await main.waitForSelector('[data-kb-graph-tooltip]', { timeout: 3000 });
    const tip = await main.evaluate(() => {
      const el = document.querySelector('[data-kb-graph-tooltip]');
      const style = getComputedStyle(el);
      return { text: el.innerText, pointerEvents: style.pointerEvents };
    });
    ok(tip.text.includes('回填范围确认'), 'tooltip 显示会话标题', tip.text.replace(/\n/g, ' | ').slice(0, 80));
    ok(tip.text.includes('权限中间件') && tip.text.includes('知识库索引'), 'tooltip 显示主题名');
    ok(tip.pointerEvents === 'none', 'tooltip 不挡鼠标（pointer-events:none）', tip.pointerEvents);
    // 找一个离所有节点都远的空白点，把鼠标移过去，tooltip 必须消失。
    const blank = await main.evaluate(() => {
      const canvas = document.querySelector('[data-kb-graph-canvas-el]');
      const rect = canvas.getBoundingClientRect();
      const markers = Array.from(document.querySelectorAll('[data-kb-graph-node]')).map(el => {
        const r = el.getBoundingClientRect();
        return { x: r.left, y: r.top };
      });
      for (let gy = 1; gy <= 9; gy++) {
        for (let gx = 1; gx <= 9; gx++) {
          const x = rect.left + (rect.width * gx) / 10;
          const y = rect.top + (rect.height * gy) / 10;
          const top = document.elementFromPoint(x, y);
          if (!top || !top.hasAttribute('data-kb-graph-canvas-el')) continue;
          if (markers.every(m => Math.hypot(m.x - x, m.y - y) > 40)) return { x, y };
        }
      }
      return null;
    });
    ok(!!blank, '画布上存在空白点用于移开鼠标', blank ? `(${blank.x.toFixed(0)}, ${blank.y.toFixed(0)})` : 'none');
    if (blank) {
      await main.mouse.move(blank.x, blank.y);
      await main.waitForSelector('[data-kb-graph-tooltip]', { state: 'detached', timeout: 3000 });
      ok((await main.locator('[data-kb-graph-tooltip]').count()) === 0, '移开后 tooltip 消失');
    }
  }

  /* ══════════════ [5] 以它为中心 ══════════════ */
  section('[5] 以它为中心：节点回到画布中心');
  if (clickS1.ok) {
    await main.locator('[data-kb-graph-center-node]').click();
    await frames(main, 3);
    const centerInfo = await main.evaluate(() => {
      const canvas = document.querySelector('[data-kb-graph-canvas-el]');
      const marker = document.querySelector('[data-kb-graph-node="s:s1"]');
      const cr = canvas.getBoundingClientRect();
      const mr = marker.getBoundingClientRect();
      return {
        dx: mr.left - (cr.left + cr.width / 2),
        dy: mr.top - (cr.top + cr.height / 2),
      };
    });
    ok(Math.abs(centerInfo.dx) <= 1.5 && Math.abs(centerInfo.dy) <= 1.5, '点击后节点落在画布中心（±1.5px）', `dx=${centerInfo.dx.toFixed(2)} dy=${centerInfo.dy.toFixed(2)}`);
  }

  /* ══════════════ [6] 搜索 DSL ══════════════ */
  section('[6] 搜索 DSL：只高亮不隐藏');
  const searchInput = main.locator('[data-kb-graph-search-input]');
  const matchText = async () => (await main.locator('[data-kb-graph-match-count]').innerText()).trim();
  await searchInput.fill('agent:codex');
  await main.waitForFunction(() => document.querySelector('[data-kb-graph-match-count]').innerText.includes('2 个命中'), null, { timeout: 3000 });
  ok((await matchText()) === '2 个命中', 'agent:codex 命中 2 个会话', await matchText());
  ok((await markerCount(main)) === 7, '搜索不隐藏节点（仍 7 个标记）', `${await markerCount(main)} 个`);
  await searchInput.fill('topic:权限');
  await main.waitForFunction(() => document.querySelector('[data-kb-graph-match-count]').innerText.includes('3 个命中'), null, { timeout: 3000 });
  ok((await matchText()) === '3 个命中', 'topic:权限 命中 2 个会话 + 1 个主题', await matchText());
  await searchInput.fill('is:orphan');
  await main.waitForFunction(() => document.querySelector('[data-kb-graph-match-count]').innerText.includes('1 个命中'), null, { timeout: 3000 });
  ok((await matchText()) === '1 个命中', 'is:orphan 命中 1 个孤立会话', await matchText());
  await searchInput.fill('agent:');
  await main.waitForSelector('[data-kb-graph-search-fallback]', { timeout: 3000 });
  const fallbackText = await main.locator('[data-kb-graph-search-fallback]').innerText();
  ok(fallbackText.includes('agent:') && fallbackText.includes('已按纯文本搜索'), '非法语法整词回退纯文本并提示', fallbackText);
  ok((await matchText()) === '0 个命中', '回退后按纯文本搜索（无命中）', await matchText());
  await main.locator('[data-kb-graph-search-clear]').click();
  ok((await searchInput.inputValue()) === '', '清空按钮清空搜索框');
  ok((await matchText()) === '', '清空后不显示命中计数', JSON.stringify(await matchText()));
  ok((await main.locator('[data-kb-graph-search-fallback]').count()) === 0, '清空后回退提示消失');

  /* ══════════════ [7] 关系开关 / 主题 / 参与者 / 设置 ══════════════ */
  section('[7] 关系开关、主题与参与者筛选、设置面板');
  // 先关掉选中，避免高亮干扰（点击画布空白处会清空选中）。
  const blankForDeselect = await main.evaluate(() => {
    const canvas = document.querySelector('[data-kb-graph-canvas-el]');
    const rect = canvas.getBoundingClientRect();
    const markers = Array.from(document.querySelectorAll('[data-kb-graph-node]')).map(el => {
      const r = el.getBoundingClientRect();
      return { x: r.left, y: r.top };
    });
    for (let gy = 1; gy <= 9; gy++) {
      for (let gx = 1; gx <= 9; gx++) {
        const x = rect.left + (rect.width * gx) / 10;
        const y = rect.top + (rect.height * gy) / 10;
        const top = document.elementFromPoint(x, y);
        if (!top || !top.hasAttribute('data-kb-graph-canvas-el')) continue;
        if (markers.every(m => Math.hypot(m.x - x, m.y - y) > 40)) return { x, y };
      }
    }
    return null;
  });
  if (blankForDeselect) {
    await main.mouse.click(blankForDeselect.x, blankForDeselect.y);
    await frames(main, 2);
    ok((await main.locator('[data-kb-graph-view]').getAttribute('data-inspector-open')) === 'false', '点击画布空白清空选中');
  }
  await main.locator('[data-kb-graph-relation="semantic"]').click();
  await waitStats(main, '7 条关系');
  ok((await statsText(main)).includes('7 条关系'), '关闭语义关系后剩 7 条关系', await statsText(main));
  await main.locator('[data-kb-graph-relation="semantic"]').click();
  await waitStats(main, '9 条关系');
  ok((await statsText(main)).includes('9 条关系'), '重新打开语义关系恢复 9 条');
  await main.locator('[data-kb-graph-relation="topic"]').click();
  await waitStats(main, '4 条关系');
  ok((await markerCount(main)) === 5, '关闭主题关系后主题节点一并隐藏（剩 5 个会话）', `${await markerCount(main)} 个`);
  ok((await statsText(main)).includes('0 个主题'), '关闭主题关系后主题数为 0');
  await main.locator('[data-kb-graph-relation="topic"]').click();
  await waitStats(main, '9 条关系');
  ok((await markerCount(main)) === 7, '恢复主题关系后回到 7 个节点');

  await main.locator('[data-kb-graph-topic="t:0"]').click();
  await waitStats(main, '2 个会话');
  const topicFilterIds = (await markerIds(main)).sort();
  ok(
    topicFilterIds.join(',') === ['s:s1', 's:s2', 't:0', 't:1'].sort().join(','),
    '主题筛选只保留 t:0 的成员会话与相关主题',
    topicFilterIds.join(',')
  );
  await main.locator('[data-kb-graph-topic-reset]').click();
  await waitStats(main, '5 个会话');
  ok((await markerCount(main)) === 7, '「显示全部主题」恢复全部节点');

  await main.locator('[data-kb-graph-agent="codex"]').click();
  await waitStats(main, '2 个会话');
  const agentFilterIds = (await markerIds(main)).sort();
  ok(
    agentFilterIds.join(',') === ['s:s3', 's:s5', 't:1'].join(','),
    '参与者筛选只保留 Codex 的会话与相关主题',
    agentFilterIds.join(',')
  );
  await main.locator('[data-kb-graph-agent="codex"]').click();
  await waitStats(main, '5 个会话');
  ok((await markerCount(main)) === 7, '再点参与者取消筛选');

  await main.locator('[data-kb-graph-cluster-settings]').click();
  await main.waitForSelector('[data-kb-graph-settings]');
  const knobs = await main.evaluate(() =>
    Array.from(document.querySelectorAll('[data-kb-graph-settings] [data-kb-graph-knob]')).map(el =>
      el.getAttribute('data-kb-graph-knob')
    )
  );
  ok(knobs.length === 4, '设置浮层有 4 个外观旋钮（孤立会话已移左栏）', knobs.join(','));
  await main.locator('[data-kb-graph-knob="orphans"]').click();
  await waitStats(main, '4 个会话');
  ok(!(await markerIds(main)).includes('s:s5'), '关闭「显示孤立会话」后 s5 消失');
  ok((await statsText(main)).includes('4 个会话'), '统计同步为 4 个会话');
  await main.locator('[data-kb-graph-knob="orphans"]').click();
  await waitStats(main, '5 个会话');
  // 拖动斥力滑块（键盘右方向键走真实交互，每档 +5）
  const repel = main.locator('[data-kb-graph-knob="repel"]');
  await repel.focus();
  for (let i = 0; i < 8; i++) await main.keyboard.press('ArrowRight');
  const repelValue = await repel.inputValue();
  ok(Number(repelValue) === 180, '节点斥力滑块可从 140 调到 180', repelValue);
  await main.locator('[data-kb-graph-knob="arrows"]').click();
  ok(!(await main.locator('[data-kb-graph-knob="arrows"]').isChecked()), '引用箭头开关可关闭');
  await main.locator('[data-kb-graph-settings-reset]').click();
  const afterReset = await main.evaluate(() => ({
    repel: document.querySelector('[data-kb-graph-knob="repel"]').value,
    orphans: document.querySelector('[data-kb-graph-knob="orphans"]').checked,
    arrows: document.querySelector('[data-kb-graph-knob="arrows"]').checked,
  }));
  ok(afterReset.repel === '140' && afterReset.orphans && afterReset.arrows, '恢复默认把旋钮还原', JSON.stringify(afterReset));
  await main.locator('[data-kb-graph-pop-backdrop]').click();
  ok((await main.locator('[data-kb-graph-settings]').count()) === 0, '点击浮层外收起设置面板');

  /* ══════════════ [8] 范围确认弹窗 ══════════════ */
  section('[8] 范围确认：锁 → 提示 → 开启并切换 → 写策略 → 重新取数');
  const callsBeforeScope = await graphCallCount(main);
  const patchesBefore = await main.evaluate(() =>
    window.__kbCalls.filter(call => call.url.indexOf('/api/kb/policy') >= 0 && call.method === 'PATCH').length
  );
  await main.locator('[data-kb-scope-picker]').click();
  await main.waitForSelector('[data-kb-scope-menu]');
  await main.locator('[data-kb-scope-option="project"]').click();
  await main.waitForSelector('[data-kb-scope-notice]');
  const noticeText = await main.locator('[data-kb-scope-notice]').innerText();
  ok(noticeText.includes('其他会话内容可被检索与展示'), '范围提示写明其他会话内容可被检索与展示', noticeText.replace(/\n/g, ' ').slice(0, 60));
  const patchesAfterClick = await main.evaluate(() =>
    window.__kbCalls.filter(call => call.url.indexOf('/api/kb/policy') >= 0 && call.method === 'PATCH').length
  );
  ok(patchesAfterClick === patchesBefore, '点锁定的范围本身不会静默写策略');
  ok((await graphCallCount(main)) === callsBeforeScope, '确认前不会按新范围取数');
  await main.getByRole('button', { name: '开启并切换' }).click();
  await main.waitForFunction(() =>
    (document.querySelector('[data-kb-scope-picker]')?.innerText || '').includes('本项目')
  );
  const scopeState = await main.evaluate(() => ({
    picker: document.querySelector('[data-kb-scope-picker]')?.innerText || '',
    notice: document.querySelectorAll('[data-kb-scope-notice]').length,
    patch: window.__kbCalls.find(call => call.url.indexOf('/api/kb/policy') >= 0 && call.method === 'PATCH'),
    lastCall: window.__graphCalls[window.__graphCalls.length - 1],
    graphCalls: window.__graphCalls.length,
  }));
  ok(!!scopeState.patch && scopeState.patch.body && scopeState.patch.body.allowProject === true, '确认后 PATCH allowProject=true', JSON.stringify(scopeState.patch?.body));
  ok(scopeState.picker.includes('本项目'), '开启后页头范围切到本项目', scopeState.picker);
  ok(scopeState.notice === 0, '确认后提示收起');
  ok(scopeState.graphCalls === callsBeforeScope + 1 && scopeState.lastCall.scope === 'project', '切到本项目后按 scope=project 重新取数', JSON.stringify(scopeState.lastCall));
  await main.waitForSelector('[data-kb-graph-canvas][data-kb-graph-settled="1"]', { timeout: 10000 });
  await main.locator('[data-kb-scope-picker]').click();
  await main.waitForSelector('[data-kb-scope-menu]');
  const projectLocked = await main.locator('[data-kb-scope-option="project"]').getAttribute('data-kb-scope-locked');
  ok(projectLocked === 'false', '开启后本项目不再上锁', String(projectLocked));
  await main.locator('[data-kb-scope-option="session"]').click();
  await main.waitForFunction(
    count => window.__graphCalls.length > count && window.__graphCalls[window.__graphCalls.length - 1].scope === 'session',
    scopeState.graphCalls,
    { timeout: 5000 }
  );
  await main.waitForSelector('[data-kb-graph-canvas][data-kb-graph-settled="1"]', { timeout: 10000 });
  ok(true, '切回本会话按 scope=session 重新取数');

  /* ══════════════ [9] 视图切换与尺寸恒定 ══════════════ */
  section('[9] 切回检索 / 索引管理：页面尺寸始终恒定，再进图谱也不变');
  await main.locator('[data-kb-view-tab="search"]').click();
  await main.waitForSelector('[data-kb-search-section]');
  ok((await main.locator('[data-kb-panel]').getAttribute('data-kb-view')) === 'search', '切回检索视图');
  ok((await panelWidth(main)) === pageBaseline.w, '退出图谱尺寸不变', `${await panelWidth(main)}px`);
  ok((await main.locator('[data-kb-graph-view]').count()) === 0, '检索视图不渲染图谱容器');
  await main.locator('[data-kb-view-tab="index"]').click();
  await main.waitForSelector('[data-kb-index-view]');
  const indexInfo = await main.evaluate(() => ({
    stats: !!document.querySelector('[data-kb-index-stats]'),
    maintenance: !!document.querySelector('[data-kb-index-maintenance]'),
    session: !!document.querySelector('[data-kb-index-session]'),
    text: document.querySelector('[data-kb-index-view]').innerText,
  }));
  ok(indexInfo.stats && indexInfo.maintenance && indexInfo.session, '索引管理视图包含概览 / 维护 / 当前会话三块');
  ok(indexInfo.text.includes('386'), '索引概览显示切片数 386');
  ok((await panelWidth(main)) === pageBaseline.w, '索引管理视图尺寸不变', `${await panelWidth(main)}px`);
  await enterGraph(main);
  ok((await panelWidth(main)) === pageBaseline.w && (await panelHeight(main)) === pageBaseline.h, '再次进入图谱尺寸仍不变', `${await panelWidth(main)}×${await panelHeight(main)}`);

  /* ══════════════ [10] 打开会话 / 双击 / 重开重置 ══════════════ */
  section('[10] 打开会话、双击打开与重开重置视图');
  const openS3 = await clickNode(main, 's:s3');
  ok(openS3.ok, '点到会话节点 s3', openS3.ok ? `(${openS3.x.toFixed(1)}, ${openS3.y.toFixed(1)})` : openS3.reason);
  if (openS3.ok) {
    await main.locator('[data-kb-graph-open-session]').click();
    await main.locator('[data-kb-panel]').waitFor({ state: 'detached', timeout: 3000 });
    const pathChanged = await waitPath(main, '/chat/s3');
    const opened = await main.evaluate(() => ({ path: window.__kbPath, panel: !!document.querySelector('[data-kb-panel]') }));
    ok(pathChanged && opened.path === '/chat/s3' && !opened.panel, '「打开会话」切到 /chat/s3 并关闭面板', JSON.stringify(opened));
    await main.locator('[data-reopen]').click();
    await main.waitForSelector('[data-kb-panel]');
    await main.waitForSelector('[data-kb-search-section]');
    ok((await main.locator('[data-kb-panel]').getAttribute('data-kb-view')) === 'search', '重新打开回到检索视图');
    ok((await panelWidth(main)) === pageBaseline.w, '重新打开尺寸不变', `${await panelWidth(main)}px`);
    await enterGraph(main);
    const dbl = await nodePoint(main, 's:s2');
    ok(!!dbl && dbl.isCanvas, 's2 可被双击命中', dbl ? `(${dbl.x.toFixed(1)}, ${dbl.y.toFixed(1)})` : 'missing');
    if (dbl && dbl.isCanvas) {
      await main.mouse.dblclick(dbl.x, dbl.y);
      await main.locator('[data-kb-panel]').waitFor({ state: 'detached', timeout: 3000 });
      const pathChanged = await waitPath(main, '/chat/s2');
      const pathAfterDbl = await main.evaluate(() => window.__kbPath);
      ok(pathChanged && pathAfterDbl === '/chat/s2', '双击会话节点打开 /chat/s2', String(pathAfterDbl));
    }
  }

  /* ══════════════ [11] 聚焦视图与引用溯源回放（P1） ══════════════ */
  section('[11] 聚焦深度、单击重定中心、片段时序链与溯源五拍回放');
  const focusPage = await openPage('ready');
  await enterGraph(focusPage);
  const focusInitial = await focusPage.evaluate(() => ({
    block: !!document.querySelector('[data-kb-graph-focus-block]'),
    toggle: document.querySelector('[data-kb-graph-focus-toggle]').checked,
    depths: Array.from(document.querySelectorAll('[data-kb-graph-focus-depth]')).map(el => ({
      depth: el.getAttribute('data-kb-graph-focus-depth'),
      disabled: el.disabled,
    })),
    viewDepth: document.querySelector('[data-kb-graph-view]').getAttribute('data-focus-depth'),
    traceCalls: window.__traceCalls.length,
  }));
  ok(focusInitial.block, '左栏有聚焦区块');
  ok(focusInitial.toggle === false, '默认不开启聚焦');
  ok(
    focusInitial.depths.length === 3 && focusInitial.depths.every(item => item.disabled),
    '未聚焦时 1/2/3 跳按钮全部禁用',
    JSON.stringify(focusInitial.depths)
  );
  ok(focusInitial.viewDepth === '0', '未聚焦时 data-focus-depth=0', focusInitial.viewDepth);
  ok(focusInitial.traceCalls === 0, '未打开溯源时不请求 /api/kb/graph/trace');

  await focusPage.locator('[data-kb-graph-focus-toggle]').click();
  await focusPage.waitForFunction(
    () => document.querySelector('[data-kb-graph-view]').getAttribute('data-focus-depth') === '1'
  );
  await waitMarkerIds(focusPage, ['s:s1', 's:s2', 's:s3', 't:0']);
  await focusPage.waitForSelector('[data-kb-graph-canvas][data-kb-graph-settled="1"]');
  await frames(focusPage, 2);
  const focusOn = await focusPage.evaluate(() => ({
    center: document.querySelector('[data-kb-graph-view]').getAttribute('data-focus-center'),
    depth: document.querySelector('[data-kb-graph-view]').getAttribute('data-focus-depth'),
    toggle: document.querySelector('[data-kb-graph-focus-toggle]').checked,
    depth1Checked: document.querySelector('[data-kb-graph-focus-depth="1"]').getAttribute('aria-checked'),
    disabled: Array.from(document.querySelectorAll('[data-kb-graph-focus-depth]')).some(el => el.disabled),
  }));
  ok(focusOn.toggle && !focusOn.disabled, '开启聚焦后深度按钮可用');
  ok(
    focusOn.center === 's:s1' && focusOn.depth === '1',
    '默认中心是本会话 s1、深度 1 跳',
    `${focusOn.center}/${focusOn.depth}`
  );
  ok(focusOn.depth1Checked === 'true', '深度 1 跳处于选中态');
  ok(
    (await markerIds(focusPage)).sort().join(',') === ['s:s1', 's:s2', 's:s3', 't:0'].sort().join(','),
    '1 跳只保留中心与一跳邻居（4 节点）',
    (await markerIds(focusPage)).join(',')
  );

  await focusPage.locator('[data-kb-graph-focus-depth="2"]').click();
  await waitMarkerIds(focusPage, ['s:s1', 's:s2', 's:s3', 't:0', 't:1']);
  ok(
    (await markerIds(focusPage)).length === 5,
    '切到 2 跳扩到 5 节点',
    (await markerIds(focusPage)).join(',')
  );
  ok(
    (await focusPage.locator('[data-kb-graph-view]').getAttribute('data-focus-depth')) === '2',
    'data-focus-depth 同步为 2'
  );
  await focusPage.locator('[data-kb-graph-focus-depth="3"]').click();
  await waitMarkerIds(focusPage, ['s:s1', 's:s2', 's:s3', 's:s4', 't:0', 't:1']);
  ok(
    (await markerIds(focusPage)).length === 6 && !(await markerIds(focusPage)).includes('s:s5'),
    '切到 3 跳扩到 6 节点，孤立 s5 仍不在图',
    (await markerIds(focusPage)).join(',')
  );

  const s4Click = await clickNode(focusPage, 's:s4');
  ok(s4Click.ok, '聚焦态可真实点到 3 跳节点 s4', s4Click.ok ? `(${s4Click.x.toFixed(1)}, ${s4Click.y.toFixed(1)})` : s4Click.reason);
  if (s4Click.ok) {
    await focusPage.waitForFunction(
      () => document.querySelector('[data-kb-graph-view]').getAttribute('data-focus-center') === 's:s4'
    );
    ok(true, '单击 s4 即以 s4 重定中心（而非仅选中）');
  }
  const s1Click = await clickNode(focusPage, 's:s1');
  ok(s1Click.ok, '可再把中心改回 s1', s1Click.ok ? `(${s1Click.x.toFixed(1)}, ${s1Click.y.toFixed(1)})` : s1Click.reason);
  await focusPage.waitForFunction(() => window.__chunkCalls.length >= 2, null, { timeout: 5000 });
  await focusPage.waitForFunction(
    () => document.querySelectorAll('[data-kb-graph-chunk]').length === 2,
    null,
    { timeout: 5000 }
  );
  const chunkInfo = await focusPage.evaluate(() => ({
    calls: window.__chunkCalls,
    items: Array.from(document.querySelectorAll('[data-kb-graph-chunk]')).map(el => ({
      id: el.getAttribute('data-kb-graph-chunk'),
      time: el.querySelector('.kb-graph-chunk-time').innerText.trim(),
      summary: el.querySelector('.kb-graph-chunk-summary').innerText.trim(),
    })),
    label: document.querySelector('[data-kb-graph-chunks-section]').innerText,
  }));
  ok(
    chunkInfo.calls.every(call => call.scope === 'session' && call.sessionId === 's1'),
    '片段链沿用图谱的 scope/sessionId 口径',
    JSON.stringify(chunkInfo.calls)
  );
  ok(
    chunkInfo.calls.some(call => call.target === 's4') && chunkInfo.calls.some(call => call.target === 's1'),
    '片段链按选中的会话做二次过滤（target 变化会重取）',
    chunkInfo.calls.map(call => call.target).join('→')
  );
  ok(
    chunkInfo.items.length === 2 && chunkInfo.items.map(item => item.id).join(',') === 'chunk-1,chunk-2',
    '右栏按时间列出选中会话的 2 个片段',
    chunkInfo.items.map(item => item.id).join(',')
  );
  ok(
    chunkInfo.items[0].summary.includes('token 注入') && !!chunkInfo.items[0].time,
    '片段卡显示摘要与短时间',
    `${chunkInfo.items[0].time} ${chunkInfo.items[0].summary}`
  );
  ok(chunkInfo.label.includes('片段时序'), '片段时序区块标题可见');

  // 聚焦态选中不能把 BFS 远处节点压暗：与普通态选中做像素差分。
  await focusPage.waitForSelector('[data-kb-graph-canvas][data-kb-graph-settled="1"]');
  const blankForFocus = await blankCanvasPoint(focusPage);
  if (blankForFocus) await focusPage.mouse.move(blankForFocus.x, blankForFocus.y);
  await frames(focusPage, 2);
  const focusAlpha = await nodeAlpha(focusPage, 's:s4');
  const dimPage = await openPage('ready');
  await enterGraph(dimPage);
  const dimClick = await clickNode(dimPage, 's:s1');
  ok(dimClick.ok, '普通态点到 s1 用于对比淡化', dimClick.ok ? 'ok' : dimClick.reason);
  const blankForDim = await blankCanvasPoint(dimPage);
  if (blankForDim) await dimPage.mouse.move(blankForDim.x, blankForDim.y);
  await frames(dimPage, 2);
  const dimAlpha = await nodeAlpha(dimPage, 's:s4');
  ok(focusAlpha > 200, '聚焦态选中 s1 后，3 跳节点 s4 未被压暗', `alpha=${focusAlpha}`);
  ok(dimAlpha < 200, '普通态选中 s1 会压暗非邻居 s4（反向探针）', `alpha=${dimAlpha}`);
  ok(focusAlpha - dimAlpha > 40, '聚焦态与普通态的淡化行为可区分', `${dimAlpha} → ${focusAlpha}`);

  await focusPage.locator('[data-kb-graph-trace-open]').click();
  await focusPage.waitForSelector('[data-kb-graph-trace]');
  await focusPage.waitForFunction(() => window.__traceCalls.length === 1, null, { timeout: 5000 });
  const traceCall = await focusPage.evaluate(() => window.__traceCalls[0]);
  ok(
    traceCall.scope === 'session' && traceCall.sessionId === 's1',
    '溯源请求带 sessionId=s1&scope=session',
    JSON.stringify(traceCall)
  );
  await focusPage.waitForSelector('[data-kb-graph-trace-step="question"]', { timeout: 5000 });
  await focusPage.locator('[data-kb-graph-trace-reset]').click();
  await frames(focusPage, 2);
  ok(
    (await focusPage.locator('[data-kb-graph-trace-step]').count()) === 0,
    '重播后未到步的节点一个都不渲染（不提前泄漏来源）'
  );
  const footTop0 = await focusPage.evaluate(
    () => document.querySelector('.kb-graph-trace-foot').getBoundingClientRect().top
  );
  const traceKinds = ['question', 'search', 'hit', 'score', 'source'];
  for (let index = 0; index < traceKinds.length; index++) {
    await focusPage.locator('[data-kb-graph-trace-next]').click();
    const rendered = await focusPage.evaluate(() =>
      Array.from(document.querySelectorAll('[data-kb-graph-trace-step]')).map(el =>
        el.getAttribute('data-kb-graph-trace-step')
      )
    );
    ok(
      rendered.length === index + 1 && rendered.join(',') === traceKinds.slice(0, index + 1).join(','),
      `点第 ${index + 1} 次「下一步」只多渲染第 ${index + 1} 拍`,
      rendered.join(',')
    );
  }
  const sourceStep = await focusPage.evaluate(() => {
    const el = document.querySelector('[data-kb-graph-trace-step="source"]');
    return {
      index: el.getAttribute('data-trace-step-index'),
      text: el.innerText,
      locate: !!el.querySelector('[data-kb-graph-trace-locate]'),
    };
  });
  ok(
    sourceStep.index === '4' && sourceStep.text.includes('回填范围确认') && sourceStep.locate,
    '末拍是来源会话并提供「在图谱中定位」',
    sourceStep.text.replace(/\n/g, ' ').slice(0, 80)
  );
  await focusPage.screenshot({ path: join(OUT, 'graph-focus-trace.png') });
  const footTop5 = await focusPage.evaluate(
    () => document.querySelector('.kb-graph-trace-foot').getBoundingClientRect().top
  );
  ok(
    Math.abs(footTop5 - footTop0) <= 1,
    '回放五拍过程中底部控制栏不位移',
    `${footTop0.toFixed(1)} → ${footTop5.toFixed(1)}`
  );

  await focusPage.locator('[data-kb-graph-trace-reset]').click();
  await focusPage.waitForFunction(
    () => document.querySelectorAll('[data-kb-graph-trace-step]').length === 0
  );
  await focusPage.locator('[data-kb-graph-trace-play]').click();
  await focusPage.waitForFunction(
    () => document.querySelectorAll('[data-kb-graph-trace-step]').length >= 1,
    null,
    { timeout: 3000 }
  );
  ok(true, '播放会在一个拍间隔内推进第一拍');
  await focusPage.locator('[data-kb-graph-trace-play]').click();
  await focusPage.waitForFunction(() =>
    document.querySelector('[data-kb-graph-trace-play]').innerText.includes('播放')
  );
  const pausedCount = await focusPage.locator('[data-kb-graph-trace-step]').count();
  ok(pausedCount >= 1 && pausedCount < traceKinds.length, '播放中可暂停在末拍之前', `${pausedCount} 拍`);
  await new Promise(resolve => setTimeout(resolve, 1100));
  ok(
    (await focusPage.locator('[data-kb-graph-trace-step]').count()) === pausedCount,
    '暂停后不再继续推进',
    `${pausedCount} 拍保持`
  );
  for (let index = pausedCount; index < traceKinds.length; index++) {
    await focusPage.locator('[data-kb-graph-trace-next]').click();
  }
  await focusPage.locator('[data-kb-graph-trace-locate]').click();
  await focusPage.waitForSelector('[data-kb-graph-trace]', { state: 'detached', timeout: 3000 });
  const located = await focusPage.evaluate(() => ({
    center: document.querySelector('[data-kb-graph-view]').getAttribute('data-focus-center'),
    inspector: document.querySelector('[data-kb-graph-inspector]').getAttribute('data-inspector-node'),
  }));
  ok(
    located.center === 's:s2' && located.inspector === 's:s2',
    '来源步「在图谱中定位」把 s2 设为聚焦中心并选中',
    JSON.stringify(located)
  );

  /* ══════════════ [12] 检索命中卡 → 图谱定位 → 返回原视图（P1-3） ══════════════ */
  section('[12] 检索命中卡跳转图谱、定位节点与返回原视图');
  const jumpPage = await openPage('ready');
  await enterGraph(jumpPage);
  await jumpPage.locator('[data-kb-view-tab="search"]').click();
  await jumpPage.waitForSelector('[data-kb-search-section]');
  await jumpPage.locator('[data-kb-search-input]').fill('索引');
  await jumpPage.locator('[data-kb-search-action]').click();
  await jumpPage.waitForSelector('[data-kb-hit-graph]', { timeout: 5000 });
  ok(
    (await jumpPage.locator('[data-kb-hit-graph]').innerText()).trim() === '在图谱中查看',
    '检索命中卡提供「在图谱中查看」入口'
  );
  const graphCallsBeforeJump = await graphCallCount(jumpPage);
  await jumpPage.locator('[data-kb-hit-graph]').click();
  await jumpPage.waitForFunction(
    () => document.querySelector('[data-kb-panel]').getAttribute('data-kb-view') === 'graph'
  );
  await jumpPage.waitForSelector('[data-kb-graph-canvas][data-kb-graph-settled="1"]', { timeout: 10000 });
  await frames(jumpPage, 3);
  const jumped = await jumpPage.evaluate(() => {
    const canvas = document.querySelector('[data-kb-graph-canvas-el]');
    const marker = document.querySelector('[data-kb-graph-node="s:s3"]');
    const cr = canvas.getBoundingClientRect();
    const mr = marker.getBoundingClientRect();
    return {
      view: document.querySelector('[data-kb-panel]').getAttribute('data-kb-view'),
      inspector: document.querySelector('[data-kb-graph-inspector]').getAttribute('data-inspector-node'),
      dx: mr.left - (cr.left + cr.width / 2),
      dy: mr.top - (cr.top + cr.height / 2),
      backText: document.querySelector('[data-kb-graph-back]')?.innerText.trim() || '',
      graphCalls: window.__graphCalls.length,
    };
  });
  ok(jumped.view === 'graph', '点击命中卡后切到图谱视图');
  ok(jumped.graphCalls === graphCallsBeforeJump + 1, '跳转后按当前 scope 取图谱数据', `${graphCallsBeforeJump} → ${jumped.graphCalls}`);
  ok(jumped.inspector === 's:s3', '命中卡对应会话 s3 被选中', jumped.inspector);
  ok(
    Math.abs(jumped.dx) <= 2 && Math.abs(jumped.dy) <= 2,
    '目标节点落在画布中心（±2px）',
    `dx=${jumped.dx.toFixed(2)} dy=${jumped.dy.toFixed(2)}`
  );
  ok(jumped.backText === '返回检索', '图谱态显示「返回检索」', jumped.backText);
  await jumpPage.locator('[data-kb-graph-back]').click();
  await jumpPage.waitForSelector('[data-kb-search-section]');
  ok(
    (await jumpPage.locator('[data-kb-panel]').getAttribute('data-kb-view')) === 'search',
    '返回后回到原视图（检索）'
  );
  ok((await jumpPage.locator('[data-kb-graph-back]').count()) === 0, '返回后「返回检索」按钮消失');
  ok((await panelWidth(jumpPage)) === pageBaseline.w, '返回检索尺寸不变', `${await panelWidth(jumpPage)}px`);

  /* ══════════════ [13] 时间轴回放（P2） ══════════════ */
  section('[13] 时间轴切片、播放/暂停、reduce-motion 与关闭');
  const timelinePage = await openPage('ready', { reduced: false });
  await enterGraph(timelinePage);
  ok((await timelinePage.locator('[data-kb-graph-timeline-toggle]').count()) === 1, '左栏有时间轴开关');
  ok((await timelinePage.locator('[data-kb-graph-timeline]').count()) === 0, '默认不显示时间轴');
  await timelinePage.locator('[data-kb-graph-timeline-toggle]').click();
  await timelinePage.waitForSelector('[data-kb-graph-timeline]');
  await timelinePage.waitForFunction(
    () => document.querySelector('[data-kb-graph-timeline-range]').value === '0'
  );
  await waitMarkerIds(timelinePage, ['s:s5']);
  const timelineInitial = await timelinePage.evaluate(() => ({
    count: document.querySelector('[data-kb-graph-timeline-count]').innerText,
    stats: document.querySelector('[data-kb-graph-stats]').innerText,
    stops: document.querySelectorAll('[data-kb-graph-timeline-stop]').length,
    playDisabled: document.querySelector('[data-kb-graph-timeline-play]').disabled,
  }));
  ok(timelineInitial.count.includes('第 1/5 帧') && timelineInitial.count.includes('累计 1 个会话'), '首帧文案含帧号与累计会话数', timelineInitial.count);
  ok(timelineInitial.stops === 5, '按 5 个 time_end 生成时间轴刻度', `${timelineInitial.stops} 个`);
  ok(timelineInitial.stats.includes('1 个会话') && timelineInitial.stats.includes('0 条关系'), '首帧统计按可见节点重算', timelineInitial.stats);
  ok(!timelineInitial.playDisabled, '非 reduce-motion 下播放按钮可用');
  await timelinePage.locator('[data-kb-graph-timeline-play]').click();
  await timelinePage.waitForFunction(() =>
    document.querySelector('[data-kb-graph-timeline-play]').innerText.includes('播放')
  );
  await timelinePage.locator('[data-kb-graph-timeline-stop="4"]').click();
  await waitMarkerIds(timelinePage, ['s:s1', 's:s2', 's:s3', 's:s4', 's:s5', 't:0', 't:1']);
  ok((await timelinePage.locator('[data-kb-graph-timeline-range]').inputValue()) === '4', '点末刻度跳到末帧');
  ok(
    (await statsText(timelinePage)).includes('5 个会话') &&
      (await statsText(timelinePage)).includes('9 条关系'),
    '末帧恢复全图统计',
    await statsText(timelinePage)
  );
  await timelinePage.locator('[data-kb-graph-timeline-reset]').click();
  await waitMarkerIds(timelinePage, ['s:s5']);
  await timelinePage.locator('[data-kb-graph-timeline-play]').click();
  await timelinePage.waitForFunction(
    () => document.querySelector('[data-kb-graph-timeline-range]').value === '1',
    null,
    { timeout: 3000 }
  );
  ok(true, '播放会按固定间隔推进到下一帧');
  await timelinePage.locator('[data-kb-graph-timeline-play]').click();
  const pausedFrame = await timelinePage.locator('[data-kb-graph-timeline-range]').inputValue();
  await new Promise(resolve => setTimeout(resolve, 1100));
  ok(
    (await timelinePage.locator('[data-kb-graph-timeline-range]').inputValue()) === pausedFrame,
    '暂停后不再推进',
    `停在第 ${Number(pausedFrame) + 1} 帧`
  );
  await timelinePage.locator('[data-kb-graph-timeline-close]').click();
  await timelinePage.waitForSelector('[data-kb-graph-timeline]', { state: 'detached' });
  ok((await markerIds(timelinePage)).length === 7, '关闭时间轴后恢复全图');

  const reducedPage = await openPage('ready');
  await enterGraph(reducedPage);
  await reducedPage.locator('[data-kb-graph-timeline-toggle]').click();
  await reducedPage.waitForSelector('[data-kb-graph-timeline]');
  ok(
    await reducedPage.locator('[data-kb-graph-timeline-play]').isDisabled(),
    'reduce-motion 下自动播放禁用'
  );
  ok(
    (await reducedPage.locator('.kb-graph-timeline-foot').innerText()).includes('手动拖动'),
    'reduce-motion 下提示可手动拖动'
  );
  await reducedPage.locator('[data-kb-graph-timeline-stop="2"]').click();
  await waitMarkerIds(reducedPage, ['s:s3', 's:s4', 's:s5', 't:1']);
  ok((await markerIds(reducedPage)).length === 4, 'reduce-motion 下仍可手动切帧');

  /* ══════════════ [14] 主题重命名与布局记忆（P2） ══════════════ */
  section('[14] 主题重命名（保存/取消/恢复默认）与布局记忆');
  const renamePage = await openPage('ready', { reduced: false });
  await renamePage.evaluate(() => localStorage.clear());
  await enterGraph(renamePage);
  await renamePage.waitForSelector('[data-kb-graph-canvas][data-kb-graph-settled="1"]');
  await frames(renamePage, 2);
  const memoryKey = await renamePage.evaluate(() =>
    Object.keys(localStorage).find(key => key.startsWith('opc.kb.graph.layout.'))
  );
  ok(memoryKey === 'opc.kb.graph.layout.session|test-v1', '布局按 scope+索引版本 存 localStorage', memoryKey ?? '(无)');
  const savedMemory = await renamePage.evaluate(() =>
    JSON.parse(localStorage.getItem('opc.kb.graph.layout.session|test-v1') || '{}')
  );
  ok(
    Object.keys(savedMemory.positions || {}).length >= 5 && Array.isArray(savedMemory.pinned),
    '收敛后写入节点位置',
    `${Object.keys(savedMemory.positions || {}).length} 个节点`
  );
  const graphCallsBeforeRename = await graphCallCount(renamePage);
  await renamePage.locator('[data-kb-graph-topic-rename="权限中间件"]').click();
  await renamePage.waitForSelector('[data-kb-graph-topic-rename-input]');
  await renamePage.locator('[data-kb-graph-topic-rename-input]').fill('权限管控');
  await renamePage.locator('[data-kb-graph-topic-rename-input]').press('Enter');
  await renamePage.waitForFunction(
    expected => window.__graphCalls.length === expected,
    graphCallsBeforeRename + 1
  );
  await renamePage.waitForFunction(
    () => document.querySelector('[data-kb-graph-topic]')?.innerText.includes('权限管控')
  );
  ok(true, '保存后按新名重取图谱并显示新主题名');
  ok(
    Object.keys(await renamePage.evaluate(() => window.__topicNames)).join(',') === '权限中间件',
    '重命名映射按自动名作 key',
    JSON.stringify(await renamePage.evaluate(() => window.__topicNames))
  );
  const renamedGraphPayload = await renamePage.evaluate(
    () => document.querySelector('[data-kb-graph-topic]').innerText
  );
  ok(renamedGraphPayload.includes('权限管控') && renamedGraphPayload.includes('2'), '主题行显示新名与会话数', renamedGraphPayload.replace(/\n/g, ' '));
  await renamePage.locator('[data-kb-graph-topic-rename="权限中间件"]').click();
  await renamePage.waitForSelector('[data-kb-graph-topic-rename-input]');
  await renamePage.locator('[data-kb-graph-topic-rename-cancel]').click();
  ok((await renamePage.locator('[data-kb-graph-topic-rename-input]').count()) === 0, '取消不提交');
  ok(
    Object.keys(await renamePage.evaluate(() => window.__topicNames)).length === 1,
    '取消后映射不变'
  );
  await renamePage.locator('[data-kb-graph-topic-names-reset]').click();
  await renamePage.waitForFunction(
    () => Object.keys(window.__topicNames).length === 0
  );
  await renamePage.waitForFunction(
    () => document.querySelector('[data-kb-graph-topic]')?.innerText.includes('权限中间件')
  );
  ok(true, '恢复默认主题名后重取图谱');

  /* ══════════════ [15] LOD / 社区折叠（P2） ══════════════ */
  section('[15] 低缩放 LOD 只画主题与高分会话');
  const lodPage = await openPage('ready', { reduced: false });
  await enterGraph(lodPage);
  ok(
    (await lodPage.locator('[data-kb-graph-canvas]').getAttribute('data-kb-lod')) === 'off',
    '默认缩放下 LOD 关闭'
  );
  // 加减号按钮已移除，改用滚轮缩放；每步 152 ≈ 原一次缩小按钮，循环直到触发 LOD
  // （右栏默认折叠后画布更宽、初始 fit 缩放可能不同，固定步数不可靠）
  const lodBox = await lodPage.locator('[data-kb-graph-canvas-el]').boundingBox();
  await lodPage.mouse.move(lodBox.x + lodBox.width / 2, lodBox.y + lodBox.height / 2);
  for (let index = 0; index < 12; index++) {
    if ((await lodPage.locator('[data-kb-graph-canvas]').getAttribute('data-kb-lod')) === 'on') break;
    await lodPage.mouse.wheel(0, 152);
  }
  await lodPage.waitForFunction(
    () => document.querySelector('[data-kb-graph-canvas]').dataset.kbLod === 'on',
    null,
    { timeout: 3000 }
  );
  ok(true, '缩到阈值以下进入 LOD');
  const lodVisible = await lodPage.evaluate(() =>
    Array.from(document.querySelectorAll('[data-kb-graph-node]:not([data-kb-lod-hidden])')).map(
      el => el.getAttribute('data-kb-graph-node')
    )
  );
  ok(
    lodVisible.length === 4 && lodVisible.includes('s:s1') && lodVisible.includes('s:s2') &&
      lodVisible.includes('t:0') && lodVisible.includes('t:1'),
    '低缩放保留主题 + 切片数高/被引用会话（4 节点）',
    lodVisible.join(',')
  );
  ok(
    (await lodPage.locator('[data-kb-graph-node][data-kb-lod-hidden="1"]').count()) === 3,
    '低分会话在低缩放被折叠（3 个隐藏标记）'
  );
  for (let index = 0; index < 12; index++) {
    if ((await lodPage.locator('[data-kb-graph-canvas]').getAttribute('data-kb-lod')) === 'off') break;
    await lodPage.mouse.wheel(0, -152);
  }
  await lodPage.waitForFunction(
    () => document.querySelector('[data-kb-graph-canvas]').dataset.kbLod === 'off',
    null,
    { timeout: 3000 }
  );
  ok((await lodPage.locator('[data-kb-lod-hidden]').count()) === 0, '放大退出 LOD 后全部可见');

  /* ══════════════ [16] 500 会话压测（P2） ══════════════ */
  section('[16] 500 会话压测：首次收敛、交互帧率、无内存持续增长');
  const stressPage = await openPage('stress', { reduced: false });
  await stressPage.evaluate(() => {
    window.__t0 = 0;
  });
  const stressCallsBefore = await graphCallCount(stressPage);
  await stressPage.evaluate(() => {
    window.__t0 = performance.now();
  });
  await stressPage.locator('[data-kb-view-tab="graph"]').click();
  await stressPage.waitForSelector('[data-kb-graph-view]');
  await stressPage.waitForFunction(
    count => window.__graphCalls.length >= count,
    stressCallsBefore + 1,
    { timeout: 10000 }
  );
  await stressPage.waitForSelector('[data-kb-graph-canvas][data-kb-graph-settled="1"]', { timeout: 15000 });
  const settleMs = await stressPage.evaluate(() => performance.now() - window.__t0);
  ok(settleMs <= 2500, '500 会话首次收敛 ≤2.5s', `${settleMs.toFixed(0)}ms`);
  const stressMarkerCount = await stressPage.locator('[data-kb-graph-node]').count();
  ok(stressMarkerCount === 500, '渲染 500 个节点标记', `${stressMarkerCount} 个`);
  const stressFrames = await stressPage.evaluate(
    () =>
      new Promise(resolve => {
        const canvas = document.querySelector('[data-kb-graph-canvas-el]');
        const rect = canvas.getBoundingClientRect();
        let count = 0;
        const started = performance.now();
        const tick = () => {
          count++;
          canvas.dispatchEvent(
            new WheelEvent('wheel', {
              deltaY: -152,
              clientX: rect.left + rect.width / 2,
              clientY: rect.top + rect.height / 2,
              bubbles: true,
              cancelable: true,
            })
          );
          if (performance.now() - started >= 500) resolve(count);
          else requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      })
  );
  const fps = stressFrames / 0.5;
  ok(fps >= 30, '连续缩放交互帧率 ≥30fps', `${fps.toFixed(1)}fps（${stressFrames} 帧/500ms）`);
  const heapDelta = await stressPage.evaluate(
    () =>
      new Promise(resolve => {
        if (!window.performance.memory) {
          resolve(null);
          return;
        }
        const before = window.performance.memory.usedJSHeapSize;
        setTimeout(() => resolve(window.performance.memory.usedJSHeapSize - before), 500);
      })
  );
  ok(
    heapDelta === null || heapDelta < 20 * 1024 * 1024,
    '单次交互窗口无内存持续增长（<20MB）',
    heapDelta === null ? '环境不支持 performance.memory，跳过' : `${(heapDelta / 1024 / 1024).toFixed(1)}MB`
  );

  /* ══════════════ [17] 降级 / 错误重试 / 空态 / 截断 ══════════════ */
  section('[17] 降级提示、错误态与重试、空态、截断提示');
  const degraded = await openPage('degraded');
  await enterGraph(degraded);
  const degradedInfo = await degraded.evaluate(() => ({
    notice: document.querySelector('[data-kb-graph-degraded]')?.innerText || '',
    markers: document.querySelectorAll('[data-kb-graph-node]').length,
    topics: document.querySelectorAll('[data-kb-graph-node-type="topic"]').length,
    stats: document.querySelector('[data-kb-graph-stats]').innerText,
    sidebar: document.querySelector('[data-kb-graph-sidebar]').innerText,
  }));
  ok(degradedInfo.notice.includes('向量层未启用') && degradedInfo.notice.includes('只展示引用关系'), '向量关闭时显示降级提示', degradedInfo.notice);
  ok(degradedInfo.markers === 3 && degradedInfo.topics === 0, '降级图只有 3 个会话、无主题节点', `${degradedInfo.markers}/${degradedInfo.topics}`);
  ok(degradedInfo.stats.includes('3 个会话') && degradedInfo.stats.includes('0 个主题'), '降级统计显示 3 个会话 0 个主题', degradedInfo.stats);
  ok(degradedInfo.sidebar.includes('还没有形成主题'), '左栏主题区说明未成团原因');

  const errorPage = await openPage('error');
  await errorPage.locator('[data-kb-view-tab="graph"]').click();
  await errorPage.waitForSelector('[data-kb-graph-state="error"]', { timeout: 5000 });
  const errorText = await errorPage.locator('[data-kb-graph-state="error"]').innerText();
  ok(errorText.includes('图谱生成失败，请稍后重试'), '错误码翻成固定中文文案', errorText.replace(/\n/g, ' '));
  ok((await errorPage.locator('[data-kb-graph-state="error"] button').innerText()).includes('重试'), '错误态提供重试按钮');
  await errorPage.getByRole('button', { name: '重试' }).click();
  await errorPage.waitForSelector('[data-kb-graph-canvas][data-kb-graph-settled="1"]', { timeout: 10000 });
  await frames(errorPage, 2);
  ok((await errorPage.locator('[data-kb-graph-state="error"]').count()) === 0, '重试成功后错误态消失');
  ok((await markerCount(errorPage)) === 7, '重试后渲染 7 个节点', `${await markerCount(errorPage)} 个`);
  ok((await errorPage.evaluate(() => window.__graphCalls.length)) === 2, '重试触发第二次图谱请求');

  const emptyPage = await openPage('empty');
  await enterGraph(emptyPage);
  await emptyPage.waitForSelector('[data-kb-graph-state="empty"]', { timeout: 5000 });
  const emptyText = await emptyPage.locator('[data-kb-graph-state="empty"]').innerText();
  ok(emptyText.includes('当前范围内还没有可展示的会话'), '空态给出可读说明', emptyText);
  ok((await markerCount(emptyPage)) === 0, '空态没有节点标记');
  ok((await statsText(emptyPage)).includes('0 个会话'), '空态统计为 0 个会话', await statsText(emptyPage));

  const truncatedPage = await openPage('truncated');
  await enterGraph(truncatedPage);
  const truncatedInfo = await truncatedPage.evaluate(() => ({
    tip: document.querySelector('[data-kb-graph-truncated="1"]')?.innerText || '',
    markers: document.querySelectorAll('[data-kb-graph-node]').length,
  }));
  ok(truncatedInfo.tip.includes('仅展示前 200 个会话'), '截断时显示提示', truncatedInfo.tip);
  ok(truncatedInfo.markers === 7, '截断时仍渲染已返回的节点', `${truncatedInfo.markers} 个`);

  /* ══════════════ [18] 浅 / 深主题换肤 ══════════════ */
  section('[18] 浅 / 深主题换肤与截图');
  const themePage = await openPage('ready');
  await enterGraph(themePage);
  const samplePixel = () =>
    themePage.evaluate(() => {
      const canvas = document.querySelector('[data-kb-graph-canvas-el]');
      const marker = document.querySelector('[data-kb-graph-node="s:s1"]');
      const cr = canvas.getBoundingClientRect();
      const mr = marker.getBoundingClientRect();
      const dpr = canvas.width / cr.width;
      const x = Math.round((mr.left - cr.left) * dpr);
      const y = Math.round((mr.top - cr.top) * dpr);
      const data = canvas.getContext('2d').getImageData(x, y, 1, 1).data;
      return Array.from(data);
    });
  const lightVar = await themePage.evaluate(() =>
    getComputedStyle(document.documentElement).getPropertyValue('--kb-graph-topic-0').trim()
  );
  const lightPixel = await samplePixel();
  await themePage.screenshot({ path: join(OUT, 'graph-light.png') });
  ok(lightPixel[3] > 200, '画布在节点中心真的画出了像素（非空白）', `rgba(${lightPixel.join(',')})`);
  await themePage.evaluate(() => document.documentElement.classList.add('dark'));
  await frames(themePage, 4);
  const darkVar = await themePage.evaluate(() =>
    getComputedStyle(document.documentElement).getPropertyValue('--kb-graph-topic-0').trim()
  );
  const darkPixel = await samplePixel();
  await themePage.screenshot({ path: join(OUT, 'graph-dark.png') });
  ok(lightVar !== darkVar, '深浅主题下主题色令牌不同', `${lightVar} → ${darkVar}`);
  ok(lightPixel.join(',') !== darkPixel.join(','), 'Canvas 随主题令牌重绘（像素变化）', `${lightPixel.join(',')} → ${darkPixel.join(',')}`);
  await themePage.evaluate(() => document.documentElement.classList.remove('dark'));
  await frames(themePage, 3);
  ok(true, '浅 / 深截图', join(OUT, 'graph-light.png'));

  /* ══════════════ [19] 窄屏 <1120：右栏浮层 ══════════════ */
  section('[19] 窄屏 <1120：右栏浮层与关闭');
  const narrow = await openPage('ready', { viewport: { width: 1000, height: 800 } });
  await enterGraph(narrow);
  const narrowBefore = await narrow.evaluate(() => {
    const right = document.querySelector('.kb-graph-right');
    const style = getComputedStyle(right);
    const panel = document.querySelector('[data-kb-panel]').getBoundingClientRect();
    return {
      position: style.position,
      visibility: style.visibility,
      inspectorOpen: document.querySelector('[data-kb-graph-view]').getAttribute('data-inspector-open'),
      panelLeft: panel.left,
      panelRight: panel.right,
      docScrollW: document.documentElement.scrollWidth,
      innerW: window.innerWidth,
      closeDisplay: getComputedStyle(document.querySelector('.kb-graph-inspector-close') || right).display,
    };
  });
  ok(narrowBefore.position === 'absolute', '窄屏右栏改为绝对定位浮层', narrowBefore.position);
  ok(narrowBefore.visibility === 'hidden' && narrowBefore.inspectorOpen === 'false', '未选中时右栏浮层隐藏');
  ok(narrowBefore.panelLeft >= 0 && narrowBefore.panelRight <= 1000, '面板在视口内', `${narrowBefore.panelLeft}..${narrowBefore.panelRight}`);
  ok(narrowBefore.docScrollW <= narrowBefore.innerW + 1, '窄屏无横向溢出', `${narrowBefore.docScrollW}/${narrowBefore.innerW}`);
  const narrowClick = await clickNode(narrow, 's:s1');
  ok(narrowClick.ok, '窄屏可点到会话节点 s1', narrowClick.ok ? `(${narrowClick.x.toFixed(1)}, ${narrowClick.y.toFixed(1)})` : narrowClick.reason);
  if (narrowClick.ok) {
    const narrowOpen = await narrow.evaluate(() => {
      const right = document.querySelector('.kb-graph-right');
      const style = getComputedStyle(right);
      const rect = right.getBoundingClientRect();
      const close = right.querySelector('[data-kb-graph-inspector-close]');
      return {
        visibility: style.visibility,
        inspectorOpen: document.querySelector('[data-kb-graph-view]').getAttribute('data-inspector-open'),
        left: rect.left,
        right: rect.right,
        closeDisplay: close ? getComputedStyle(close).display : 'none',
        title: right.innerText.includes('重构权限中间件'),
      };
    });
    ok(narrowOpen.inspectorOpen === 'true' && narrowOpen.visibility === 'visible', '选中后右栏浮层滑出');
    ok(narrowOpen.left >= 0 && narrowOpen.right <= 1000, '浮层完整落在视口内', `${narrowOpen.left.toFixed(0)}..${narrowOpen.right.toFixed(0)}`);
    ok(narrowOpen.closeDisplay !== 'none', '窄屏显示关闭按钮', narrowOpen.closeDisplay);
    ok(narrowOpen.title, '浮层显示选中会话详情');
    await narrow.screenshot({ path: join(OUT, 'graph-narrow-inspector.png') });
    await narrow.locator('[data-kb-graph-inspector-close]').click();
    await frames(narrow, 2);
    const narrowClosed = await narrow.evaluate(() => ({
      inspectorOpen: document.querySelector('[data-kb-graph-view]').getAttribute('data-inspector-open'),
      visibility: getComputedStyle(document.querySelector('.kb-graph-right')).visibility,
    }));
    ok(narrowClosed.inspectorOpen === 'false' && narrowClosed.visibility === 'hidden', '点关闭后右栏浮层收起');
  }
  ok(true, '窄屏截图', join(OUT, 'graph-narrow-inspector.png'));

  /* ══════════════ [20] 无 pageerror / console.error ══════════════ */
  section('[20] 控制台与页面异常');
  const allErrors = tracked.flatMap(item => item.errors);
  ok(allErrors.length === 0, '全程无 pageerror / console.error', allErrors.length ? allErrors.slice(0, 3).join(' | ') : 'clean');
} finally {
  for (const item of tracked) {
    await item.page.close().catch(() => {});
  }
  await context.close();
  await browser.close();
  await new Promise(resolve => server.close(resolve));
}

for (const name of ['index.html', 'entry.js', 'entry.css', 'utilities.css']) {
  await unlink(join(FIXTURE_DIR, name)).catch(() => {});
}

console.log(`\nKB 图谱 UI 闸门：${checks.total - failures.length}/${checks.total} 通过`);
if (failures.length > 0) {
  console.error('失败项：', failures.join('、'));
  process.exitCode = 1;
}
