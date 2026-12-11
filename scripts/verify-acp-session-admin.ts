/**
 * ACP 会话管理闸门 —— 「分支 / 会话列表 / 额外目录」这三件事的证据链。
 *
 * ## 这个闸门防的是什么
 *
 * 三件事都有一条共同的失败模式：**按钮点下去什么也没发生，或者发生了一件
 * 别的事，而界面上一切正常**。
 *
 *   · 能力读错：把 `sessionCapabilities.close: false` 读成「有」，界面画一个
 *     点下去报 -32601 的按钮；
 *   · 游标读错：kimi 实测回 `nextCursor: null`，只判 `undefined` 就会一直
 *     把 null 当有效游标去翻页；
 *   · 该发的不发 / 不该发的乱发：协议明写「未声明 additionalDirectories
 *     的 Agent，客户端 MUST NOT 发这个字段」——发了就是拿用户的工作目录
 *     去赌对方怎么处理未知字段。
 *
 * ## 证据来自哪里
 *
 * [1][2][3] 的期望值**手写**，报文原文来自 2026-12-10 本机 `kimi acp` 2.5.3
 * 的实测回包（不是从被测代码派生，避免同源假绿）。
 * [4] 用一个内嵌的假 ACP 服务端把整条链路真跑一遍，并读它记下的请求流水
 * 自证「发了什么 / 没发什么」。
 *
 * ## 反向探针（改完必须真的退回去看它变红）
 *
 *   · 把 `advertised()` 改成恒 `true` → [1] 的 1-4 / 1-5 变红；
 *   · 把 `parseAcpSessionList` 的游标判断从 `cursor || null` 改成 `cursor ?? null`
 *     不影响（都对），改成只判 `undefined` → [2] 的 2-2 变红；
 *   · 把 `forkAcpRemoteSession` 里的 `requireCap` 删掉 → [4] 的 4-5 变红
 *     （它同时断言「没发 session/fork」）。
 *
 * 运行：npx tsx scripts/verify-acp-session-admin.ts
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ACP_SESSION_ADMIN_KEYS,
  ACP_SESSION_LIFECYCLE_ACTIONS,
  CLOSE_IS_RECOVERABLE,
  MAX_ADDITIONAL_DIRECTORIES,
  isAbsoluteDirPath,
  isIrreversibleAction,
  normalizeAdditionalDirectories,
  parseAcpSessionCapabilities,
  parseAcpSessionList,
  sessionAdditionalDirectories,
} from '../shared/acp-session-admin.js';
import {
  AcpAdminError,
  closeAcpRemoteSession,
  deleteAcpRemoteSession,
  forkAcpRemoteSession,
  listAcpRemoteSessions,
  probeAcpSessionAdmin,
  resumeAcpRemoteSession,
  withAcpAdmin,
} from '../server/acp-session-admin.js';
import { AcpPort } from '../server/engine/ports/acp.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

let pass = 0;
let fail = 0;
const failures: string[] = [];

function ok(cond: boolean, label: string, detail = ''): void {
  if (cond) {
    pass += 1;
    console.log(`  ✓ ${label}`);
  } else {
    fail += 1;
    failures.push(label);
    console.log(`  ✗ ${label}${detail ? `\n      实际: ${detail}` : ''}`);
  }
}

function eq(actual: unknown, expected: unknown, label: string): void {
  ok(
    Object.is(actual, expected),
    label,
    `actual=${JSON.stringify(actual)} expected=${JSON.stringify(expected)}`
  );
}

/** 静态断言剥注释：注释里的方法名/字段名会制造假绿。 */
function stripComments(rel: string): string {
  const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
  return src.replace(/^\s*\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
}

/* ── 2026-12-10 本机 kimi 2.5.3 的 initialize 原文（节选，逐字） ───────── */
const KIMI_INIT = {
  protocolVersion: 1,
  agentCapabilities: {
    loadSession: true,
    promptCapabilities: { image: true, audio: false, embeddedContext: true },
    sessionCapabilities: {
      list: {},
      resume: {},
      close: {},
      delete: {},
      fork: {},
      additionalDirectories: {},
    },
    mcpCapabilities: { http: true, sse: true },
    auth: { logout: {} },
  },
  agentInfo: { name: 'Kimi Code CLI', version: '2.5.3' },
};

console.log('\n[1] 能力协商：只有对方明确声明才算有');
{
  const caps = parseAcpSessionCapabilities(KIMI_INIT);
  for (const key of ACP_SESSION_ADMIN_KEYS) {
    eq(caps[key], true, `1-1 kimi 声明了 ${key}`);
  }
  eq(caps.loadSession, true, '1-2 loadSession 与六项分开读');
  eq(caps.agentVersion, '2.5.3', '1-3 版本原样透出（界面要能说清是谁说的）');
  eq(caps.agentName, 'Kimi Code CLI', '1-4 名称原样透出');

  /* 否定式：明确关掉的必须算 false。这条是「假控件」的直接防线 —— 读成 true
     就会画一个点了报 -32601 的按钮。 */
  const denied = parseAcpSessionCapabilities({
    agentCapabilities: { sessionCapabilities: { list: false, fork: false, close: {} } },
  });
  eq(denied.list, false, '1-5 明确 false 必须算没有');
  eq(denied.fork, false, '1-6 明确 false 必须算没有（fork）');
  eq(denied.close, true, '1-7 同一份里声明了 close 仍要认（不是一票否决）');
  eq(denied.resume, false, '1-8 没出现的项算没有');

  const noSession = parseAcpSessionCapabilities({ agentCapabilities: { loadSession: true } });
  eq(noSession.list, false, '1-9 整个 sessionCapabilities 缺失 ⇒ 六项全没有');
  eq(noSession.loadSession, true, '1-10 loadSession 不受六项缺失影响');

  /* 形状坏掉的输入不许抛：抛了会让能力面板整体「读不出来」，
     而其实大部分能力是能读的。 */
  for (const bad of [null, undefined, 'nope', 42, [], { agentCapabilities: 'x' }]) {
    let threw = false;
    let out: ReturnType<typeof parseAcpSessionCapabilities> | null = null;
    try {
      out = parseAcpSessionCapabilities(bad);
    } catch {
      threw = true;
    }
    ok(
      !threw && out !== null && ACP_SESSION_ADMIN_KEYS.every(k => out![k] === false),
      `1-11 坏形状 ${JSON.stringify(bad)} 不抛且降级为全 false`
    );
  }

  // 裸 true：个别实现的写法，是它自己的明确说法，认
  eq(
    parseAcpSessionCapabilities({ agentCapabilities: { sessionCapabilities: { list: true } } }).list,
    true,
    '1-12 裸 true 也认（对方明确说了「有」）'
  );
}

console.log('\n[2] session/list 解析：null 游标 = 没有下一页');
{
  /* 实测回包原文：注意 title 是 null、nextCursor 是 null（字段存在，值为 null）。
     协议文档举的例子是「字段缺失」—— 两种都必须读成「没有更多」。 */
  const real = {
    sessions: [
      {
        sessionId: 'session_ee6ddad9',
        cwd: 'C:\\Users\\83510\\AppData\\Local\\Temp\\acp-probe-68RtUR',
        title: null,
        updatedAt: '2026-12-10T12:53:47.266Z',
      },
    ],
    nextCursor: null,
  };
  const page = parseAcpSessionList(real);
  eq(page.sessions.length, 1, '2-1 会话条目数');
  eq(page.sessions[0].sessionId, 'session_ee6ddad9', '2-2 sessionId 原样');
  eq(page.sessions[0].title, '', '2-3 title 为 null ⇒ 空串（不许变成字符串 "null"）');
  eq(page.nextCursor, null, '2-4 nextCursor: null ⇒ 没有下一页（实测形状）');
  eq(page.dropped, 0, '2-5 没有坏条目');

  eq(parseAcpSessionList({ sessions: [] }).nextCursor, null, '2-6 字段缺失 ⇒ 没有下一页');
  eq(
    parseAcpSessionList({ sessions: [], nextCursor: 'eyJwYWdlIjogMn0=' }).nextCursor,
    'eyJwYWdlIjogMn0=',
    '2-7 有游标就原样带出（不解析、不持久化）'
  );
  eq(parseAcpSessionList({ sessions: [], nextCursor: '   ' }).nextCursor, null, '2-8 空白游标等于没有');

  const messy = parseAcpSessionList({
    sessions: [
      { cwd: '/x' }, // 缺 sessionId
      { sessionId: '  ' }, // 空白 sessionId
      { sessionId: 'ok', additionalDirectories: ['/a', 42, ''] },
      'not-an-object',
    ],
  });
  eq(messy.sessions.length, 1, '2-9 只留形状完整的条目');
  eq(messy.dropped, 3, '2-10 丢弃条数要计数（界面要说得出「还有 N 条读不出来」）');
  ok(
    messy.sessions[0].additionalDirectories.length === 1 &&
      messy.sessions[0].additionalDirectories[0] === '/a',
    '2-11 additionalDirectories 只留非空字符串',
    JSON.stringify(messy.sessions[0].additionalDirectories)
  );

  eq(parseAcpSessionList({ sessions: 'nope' }).sessions.length, 0, '2-12 sessions 不是数组 ⇒ 空列表');
  eq(parseAcpSessionList(null).sessions.length, 0, '2-13 null 回包不抛');
}

console.log('\n[3] 额外工作目录：写入严格、读取宽容');
{
  eq(normalizeAdditionalDirectories(undefined).ok, true, '3-1 undefined = 没有额外根');
  const empty = normalizeAdditionalDirectories([]);
  ok(empty.ok && empty.value.length === 0, '3-2 空数组 = 没有额外根');

  for (const [value, label] of [
    ['C:\\work\\lib', '3-3 Windows 盘符反斜杠'],
    ['C:/work/lib', '3-4 Windows 盘符正斜杠'],
    ['\\\\server\\share', '3-5 UNC'],
    ['/home/user/lib', '3-6 POSIX'],
  ] as const) {
    eq(isAbsoluteDirPath(value), true, label);
  }
  eq(isAbsoluteDirPath('work/lib'), false, '3-7 相对路径不算绝对');
  eq(isAbsoluteDirPath('./x'), false, '3-8 ./x 不算绝对');
  eq(isAbsoluteDirPath(''), false, '3-9 空串不算绝对');

  const rel = normalizeAdditionalDirectories(['work/lib']);
  ok(!rel.ok && rel.error.includes('work/lib'), '3-10 相对路径要报错并带原值（不静默丢弃）', JSON.stringify(rel));

  const notArray = normalizeAdditionalDirectories('C:\\x');
  ok(!notArray.ok, '3-11 字符串不是数组要报错（防被拆成单个字符）');

  const tooMany = normalizeAdditionalDirectories(
    Array.from({ length: MAX_ADDITIONAL_DIRECTORIES + 1 }, (_, i) => `/d${i}`)
  );
  ok(!tooMany.ok, '3-12 超过上限要报错');

  const dup = normalizeAdditionalDirectories(['C:\\Work\\Lib', 'c:/work/lib/']);
  ok(dup.ok && dup.value.length === 1, '3-13 Windows 大小写/分隔符不同视为同一个（去重）', JSON.stringify(dup));
  ok(dup.ok && dup.value[0] === 'C:\\Work\\Lib', '3-14 去重但保留用户原始写法');

  const blank = normalizeAdditionalDirectories(['  ']);
  ok(!blank.ok, '3-15 空白项要报错');

  // 读取侧：坏 JSON 退化成空数组，不让一条历史坏数据把会话打不开
  eq(sessionAdditionalDirectories('{bad json').length, 0, '3-16 坏 JSON ⇒ 空数组');
  eq(sessionAdditionalDirectories('"C:\\x"').length, 0, '3-17 JSON 不是数组 ⇒ 空数组');
  eq(sessionAdditionalDirectories(null).length, 0, '3-18 null ⇒ 空数组');
  eq(
    sessionAdditionalDirectories('["C:\\\\a","C:\\\\b"]').length,
    2,
    '3-19 正常 JSON 还原出两项'
  );
}

/* ── 假 ACP 服务端：证明我们真按协议说话 ──────────────────────────────── */

const STUB_SOURCE = `
const fs = require('node:fs');
const log = process.env.STUB_LOG;
const plog = process.env.STUB_PARAMS_LOG;
const mode = process.env.STUB_MODE || 'full';
const caps = mode === 'list-only'
  ? { loadSession: true, sessionCapabilities: { list: {} } }
  : mode === 'lifecycle'
    ? { loadSession: true, sessionCapabilities: { list: {}, fork: {}, close: {}, resume: {}, delete: {}, additionalDirectories: {} } }
    : { loadSession: true, sessionCapabilities: { list: {}, fork: {}, additionalDirectories: {} } };
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    if (log) fs.appendFileSync(log, msg.method + '\\n');
    if (plog) fs.appendFileSync(plog, JSON.stringify({ m: msg.method, p: msg.params }) + '\\n');
    handle(msg);
  }
});
process.stdin.on('end', () => process.exit(0));
function send(o) { process.stdout.write(JSON.stringify(o) + '\\n'); }
function handle(msg) {
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: caps, agentInfo: { name: 'stub', version: '9.9' } } });
    return;
  }
  if (msg.method === 'session/list') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessions: [
      { sessionId: 'stub-a', cwd: msg.params.cwd || '/x', title: null, updatedAt: '2026-12-10T00:00:00Z' },
      { sessionId: 'stub-b', cwd: '/y', title: 'named', updatedAt: '2026-12-10T01:00:00Z' },
    ], nextCursor: null } });
    return;
  }
  if (msg.method === 'session/fork') {
    // 把收到的参数回显出来，闸门据此断言「该发的发了、不该发的没发」
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'stub-forked', echo: msg.params } });
    return;
  }
  if (['session/close', 'session/resume', 'session/delete'].includes(msg.method)) {
    // 未声明生命周期能力时回 -32601，和真实 Agent 的表现一致（kimi 实测）
    if (mode !== 'lifecycle') {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } });
      return;
    }
    // 回显参数，闸门据此断言「close/delete 只带 sessionId；resume 带 cwd 且按声明带额外目录」
    send({ jsonrpc: '2.0', id: msg.id, result: { echo: msg.params, configOptions: [], modes: {} } });
    return;
  }
  send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } });
}
`;

interface StubHandle {
  dir: string;
  logFile: string;
  paramsFile: string;
  spawnChild: () => ReturnType<typeof spawn>;
  readLog: () => string[];
  readParams: () => Array<{ m: string; p: Record<string, unknown> }>;
}

function makeStub(mode: 'full' | 'list-only' | 'lifecycle'): StubHandle {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-admin-stub-'));
  const script = path.join(dir, 'stub.cjs');
  const logFile = path.join(dir, 'requests.log');
  const paramsFile = path.join(dir, 'params.log');
  fs.writeFileSync(script, STUB_SOURCE, 'utf8');
  fs.writeFileSync(logFile, '', 'utf8');
  fs.writeFileSync(paramsFile, '', 'utf8');
  return {
    dir,
    logFile,
    paramsFile,
    spawnChild: () =>
      spawn(process.execPath, [script], {
        env: { ...process.env, STUB_LOG: logFile, STUB_PARAMS_LOG: paramsFile, STUB_MODE: mode },
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      }) as ReturnType<typeof spawn>,
    readLog: () =>
      fs
        .readFileSync(logFile, 'utf8')
        .split('\n')
        .map(s => s.trim())
        .filter(Boolean),
    readParams: () =>
      fs
        .readFileSync(paramsFile, 'utf8')
        .split('\n')
        .map(s => s.trim())
        .filter(Boolean)
        .map(s => JSON.parse(s) as { m: string; p: Record<string, unknown> }),
  };
}

/** 等子进程真的退出；超时返回 false（不做「kill 返回就当死了」的假绿）。 */
function waitExit(child: ReturnType<typeof spawn>, ms: number): Promise<boolean> {
  if (child.exitCode !== null) return Promise.resolve(true);
  return new Promise(resolve => {
    const timer = setTimeout(() => resolve(false), ms);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

console.log('\n[4] 真协议：假 ACP 服务端上跑完整链路');
{
  // 4-1..4-3：握手 + 能力 + 列表
  const stub = makeStub('full');
  let captured: ReturnType<typeof spawn> | null = null;
  const page = await listAcpRemoteSessions(
    'kimicli',
    { cwd: 'C:\\proj' },
    {
      budgetMs: 8000,
      spawnChild: () => {
        captured = stub.spawnChild();
        return captured as never;
      },
    }
  );
  eq(page.caps.fork, true, '4-1 握手拿到 fork 能力');
  eq(page.caps.agentVersion, '9.9', '4-2 版本来自 initialize 原文');
  eq(page.sessions.length, 2, '4-3 列表两条');
  eq(page.sessions[0].title, '', '4-4 title null ⇒ 空串');
  eq(page.sessions[1].title, 'named', '4-5 有标题的原样');
  const log1 = stub.readLog();
  ok(
    log1[0] === 'initialize' && log1.includes('session/list'),
    '4-6 先握手再调 session/list（顺序不能反）',
    log1.join(',')
  );
  ok(!log1.includes('session/fork'), '4-7 列列表时不许顺手调 fork');
  const exited = captured ? await waitExit(captured, 5000) : false;
  ok(exited, '4-8 用完进程必须真退出（不留僵尸）');

  // 4-9..4-12：fork 带对了参数
  const stub2 = makeStub('full');
  const forked = await forkAcpRemoteSession(
    'kimicli',
    {
      sessionId: 'src-1',
      cwd: 'C:\\proj',
      additionalDirectories: ['C:\\lib'],
      mcpServers: [{ name: 'kb', command: 'x', args: [], env: [] }],
    },
    { budgetMs: 8000, spawnChild: () => stub2.spawnChild() as never }
  );
  eq(forked.sessionId, 'stub-forked', '4-9 fork 返回的新 sessionId 被取出来');
  const log2 = stub2.readLog();
  ok(log2.includes('session/fork'), '4-10 真的调了 session/fork', log2.join(','));

  // 4-11：未声明 fork 的 Agent 不许被调用（协议 MUST NOT 的另一半）
  const stub3 = makeStub('list-only');
  let unsupportedCode = '';
  try {
    await forkAcpRemoteSession(
      'kimicli',
      { sessionId: 'src-1', cwd: 'C:\\proj' },
      { budgetMs: 8000, spawnChild: () => stub3.spawnChild() as never }
    );
  } catch (err) {
    unsupportedCode = err instanceof AcpAdminError ? err.code : `not-AcpAdminError:${String(err)}`;
  }
  eq(unsupportedCode, 'unsupported', '4-11 未声明 fork ⇒ 抛 unsupported（不是等对方报错）');
  ok(
    !stub3.readLog().includes('session/fork'),
    '4-12 而且根本没把 session/fork 发出去（MUST NOT）',
    stub3.readLog().join(',')
  );

  // 4-13：非 ACP 通道直接拒，不去 spawn 任何东西
  let notAcpCode = '';
  try {
    await probeAcpSessionAdmin('workbuddy', { budgetMs: 3000 });
  } catch (err) {
    notAcpCode = err instanceof AcpAdminError ? err.code : `not-AcpAdminError:${String(err)}`;
  }
  eq(notAcpCode, 'not-acp', '4-13 非 ACP Agent ⇒ not-acp（不猜一套方法）');

  // 4-14：对方回 error 时要带出协议错误码，不能吞成「成功但空」
  const stub4 = makeStub('full');
  let protocolMessage = '';
  await withAcpAdmin(
    'kimicli',
    async h => {
      try {
        await h.request('session/close', { sessionId: 'x' });
      } catch (err) {
        protocolMessage = err instanceof AcpAdminError ? `${err.code}:${err.message}` : 'wrong-type';
      }
    },
    { budgetMs: 8000, spawnChild: () => stub4.spawnChild() as never }
  );
  ok(
    protocolMessage.startsWith('protocol:') && protocolMessage.includes('-32601'),
    '4-14 协议错误要归类成 protocol 并带出码值',
    protocolMessage
  );

  // 4-15：超预算必须抛 timeout 而不是永远挂着
  const stub5 = makeStub('full');
  let timeoutCode = '';
  const started = Date.now();
  try {
    await withAcpAdmin(
      'kimicli',
      async h => {
        // 假服务端不认这个方法 ⇒ 会回 error；这里换个真会挂的：直接不 request，
        // 用 sleep 撑过预算，验证 deadline 真的在管「fn 自己卡住」。
        await new Promise(r => setTimeout(r, 3000));
        return h.caps;
      },
      { budgetMs: 1200, spawnChild: () => stub5.spawnChild() as never }
    );
    timeoutCode = 'no-timeout';
  } catch (err) {
    timeoutCode = err instanceof AcpAdminError ? err.code : 'wrong-type';
  }
  ok(
    timeoutCode === 'timeout',
    '4-15 预算到点要能收手（不无限挂着）',
    `${timeoutCode} in ${Date.now() - started}ms`
  );
}

console.log('\n[5] 静态契约：端口与路由都得按这份判据走');
{
  const port = stripComments('server/engine/ports/acp.ts');
  ok(
    port.includes('parseAcpSessionCapabilities'),
    '5-1 端口用同一份能力解析（不各写一套）'
  );
  ok(
    /session\/load[\s\S]{0,200}additionalDirectories/.test(port),
    '5-2 续接时也要带 additionalDirectories（协议要求每次重发）'
  );
  ok(
    /session\/new[\s\S]{0,200}additionalDirectories/.test(port),
    '5-3 新建会话时要带 additionalDirectories'
  );
  ok(
    /additionalDirectories[\s\S]{0,400}(caps|agentCaps)[\s\S]{0,200}additionalDirectories/.test(port) ||
      port.includes('additionalDirectoriesFor'),
    '5-4 发之前要过能力门（未声明就不发）'
  );

  const admin = stripComments('server/acp-session-admin.ts');
  ok(
    !admin.includes("from './engine/"),
    '5-5 admin 客户端不依赖引擎（引擎零计时器的前提）'
  );
  ok(
    admin.includes('killProcessTree'),
    '5-6 收进程要走进程树（Windows 上 kill 只杀顶层）'
  );

  const routes = stripComments('server/routes/acp-sessions.ts');
  ok(
    routes.includes('AcpAdminError'),
    '5-7 路由按 AcpAdminError 分类回状态码（不靠字符串匹配）'
  );
  ok(
    routes.includes('/fork'),
    '5-8 分支有独立路由'
  );
  /* 只写脚本不接进服务端 = 用户永远点不到。这条钉的是「注册」而不是
     「写了 register 函数」—— 后者在文件里自己就有，属于同源假绿。 */
  const index = stripComments('server/index.ts');
  ok(
    /registerAcpSessionRoutes\(app\)/.test(index),
    '5-9 新路由真的注册进服务端（不是只写了一个函数）'
  );

  const engineSkeleton = fs.readFileSync(path.join(ROOT, 'scripts/verify-engine-skeleton.ts'), 'utf8');
  ok(
    engineSkeleton.includes('setTimeout'),
    '5-10 对照：引擎骨架闸门确实在扫 setTimeout（说明「放 server 根」是必要的）'
  );
}

console.log('\n[6] 端口侧：additionalDirectories 真的进了 session/new / session/load');
{
  /* 上面 [5] 是静态锚点（读源码），这一节是**行为证据**：起一个假 ACP
     服务端，让真端口跑一次 open()，再读它记下的请求流水。
     静态断言只能说「代码里有这行」，说不了「这行真的执行了」。 */
  const fake = path.resolve(ROOT, 'scripts/fixtures/fake-acp-agent.mjs');
  const mkDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'acp-port-'));
  const makePort = (dir: string, env: Record<string, string> = {}) =>
    new AcpPort(
      {
        descriptor: { id: 'fake-acp', name: 'Fake ACP', kind: 'acp', command: 'fake-acp' },
      } as never,
      {
        spawnChild: () =>
          spawn(process.execPath, [fake], {
            stdio: ['pipe', 'pipe', 'pipe'],
            env: { ...process.env, FAKE_ACP_DIR: dir, ...env },
          }) as never,
      }
    );
  const newParams = (dir: string): Record<string, unknown> => {
    const rows = fs
      .readFileSync(path.join(dir, 'requests.jsonl'), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map(l => JSON.parse(l));
    const hit = rows.find(r => r.method === 'session/new');
    return (hit?.params ?? {}) as Record<string, unknown>;
  };
  const loadParams = (dir: string): Record<string, unknown> | null => {
    const rows = fs
      .readFileSync(path.join(dir, 'requests.jsonl'), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map(l => JSON.parse(l));
    const hit = rows.find(r => r.method === 'session/load');
    return hit ? ((hit.params ?? {}) as Record<string, unknown>) : null;
  };

  const CWD = path.join(os.tmpdir(), 'proj');
  const EXTRA = path.join(os.tmpdir(), 'lib');
  /** 数组/对象按结构比（`eq` 用 Object.is，数组永远不等）。 */
  const sameJson = (actual: unknown, expected: unknown, label: string) =>
    ok(
      JSON.stringify(actual) === JSON.stringify(expected),
      label,
      `actual=${JSON.stringify(actual)} expected=${JSON.stringify(expected)}`
    );
  /** 起端口 → 跑一段 → 关掉（不 close 子进程不会退，闸门会挂住）。 */
  const withPort = async (
    env: Record<string, string>,
    ctx: Record<string, unknown>,
    body: (dir: string) => Promise<void> | void
  ) => {
    const dir = mkDir();
    const port = makePort(dir, env);
    const session = await port.open({ sessionId: 's1', cwd: CWD, ...ctx } as never);
    try {
      await body(dir);
    } finally {
      await session.close();
      await port.waitForExit();
    }
  };

  // 6-1/6-2：声明了 ⇒ 发出去（含剔除 cwd 自己）
  await withPort({ FAKE_ACP_SESSION_CAPS: '1' }, { additionalDirectories: [EXTRA, CWD] }, dir => {
    const params = newParams(dir);
    sameJson(params.additionalDirectories, [EXTRA], '6-1 声明了 ⇒ session/new 带上额外目录（cwd 自己被剔掉）');
    ok(params.cwd === CWD, '6-2 主 cwd 仍原样传');
  });

  // 6-3：没声明 ⇒ 一个字段都不发（协议 MUST NOT）
  await withPort({}, { additionalDirectories: [EXTRA] }, dir => {
    const params = newParams(dir);
    ok(
      !('additionalDirectories' in params),
      '6-3 未声明 ⇒ session/new 里连字段都不出现',
      JSON.stringify(params)
    );
  });

  // 6-4：空数组 ⇒ 不发（「没有额外根」只有一种表示）
  await withPort({ FAKE_ACP_SESSION_CAPS: '1' }, { additionalDirectories: [] }, dir => {
    const params = newParams(dir);
    ok(
      !('additionalDirectories' in params),
      '6-4 空数组 ⇒ 不发字段（不是发一个空数组）',
      JSON.stringify(params)
    );
  });

  // 6-5/6-6：续接也要带（协议要求每次重发，不隐式恢复）
  await withPort({ FAKE_ACP_SESSION_CAPS: '1' }, { resumeToken: 'resume-1', additionalDirectories: [EXTRA] }, dir => {
    const params = loadParams(dir);
    ok(params !== null, '6-5 有令牌且声明了 loadSession ⇒ 走 session/load');
    sameJson(params?.additionalDirectories, [EXTRA], '6-6 session/load 也带上额外目录（不隐式恢复）');
  });
}

console.log('\n[7] 会话生命周期：close / resume / delete（B5）');
{
  const sameJson = (actual: unknown, expected: unknown, label: string) =>
    ok(JSON.stringify(actual) === JSON.stringify(expected), label, `${JSON.stringify(actual)} vs ${JSON.stringify(expected)}`);

  eq(ACP_SESSION_LIFECYCLE_ACTIONS.join(','), 'close,resume,delete', '7-1 动作顺序固定');
  eq(isIrreversibleAction('delete'), true, '7-2 delete 不可逆（要二次确认）');
  eq(isIrreversibleAction('close'), false, '7-3 close 可逆');
  eq(isIrreversibleAction('resume'), false, '7-4 resume 可逆');
  eq(CLOSE_IS_RECOVERABLE, true, '7-5 关闭可恢复是单一事实来源');

  const stub = makeStub('lifecycle');
  const opts = { budgetMs: 8000, spawnChild: () => stub.spawnChild() as never };

  const closed = await closeAcpRemoteSession('kimicli', { sessionId: 's-1' }, opts);
  eq(closed.caps.close, true, '7-6 握手拿到 close 能力');
  await resumeAcpRemoteSession(
    'kimicli',
    { sessionId: 's-1', cwd: 'C:\\proj', additionalDirectories: ['C:\\lib'] },
    opts
  );
  await deleteAcpRemoteSession('kimicli', { sessionId: 's-1' }, opts);

  const methods = stub.readLog();
  eq(methods.filter(m => m === 'initialize').length, 3, '7-7 每个动作各自一次握手（不复用进程）');
  eq(methods.filter(m => m === 'session/close').length, 1, '7-8 close 真发了');
  eq(methods.filter(m => m === 'session/resume').length, 1, '7-9 resume 真发了');
  eq(methods.filter(m => m === 'session/delete').length, 1, '7-10 delete 真发了');

  const paramsLog = stub.readParams();
  const pClose = paramsLog.find(x => x.m === 'session/close')?.p;
  const pResume = paramsLog.find(x => x.m === 'session/resume')?.p;
  const pDelete = paramsLog.find(x => x.m === 'session/delete')?.p;
  sameJson(Object.keys(pClose ?? {}).sort(), ['sessionId'], '7-11 close 只带 sessionId');
  eq(pResume?.sessionId, 's-1', '7-12 resume 带 sessionId');
  eq(pResume?.cwd, 'C:\\proj', '7-13 resume 带 cwd（协议必填）');
  sameJson(pResume?.additionalDirectories, ['C:\\lib'], '7-14 resume 按声明带额外目录');
  sameJson(Object.keys(pDelete ?? {}).sort(), ['sessionId'], '7-15 delete 只带 sessionId');

  // 7-16/7-17：没声明就不能发（MUST NOT 的另一半）
  const stub2 = makeStub('full');
  let code = '';
  try {
    await closeAcpRemoteSession(
      'kimicli',
      { sessionId: 's-1' },
      { budgetMs: 8000, spawnChild: () => stub2.spawnChild() as never }
    );
  } catch (err) {
    code = err instanceof AcpAdminError ? err.code : 'wrong-type';
  }
  eq(code, 'unsupported', '7-16 未声明 close ⇒ 抛 unsupported（不等对方 -32601）');
  ok(!stub2.readLog().includes('session/close'), '7-17 而且根本没发出去（MUST NOT）');

  // 7-18：静态——delete 路由必须拦「已接回」，否则端口会静默降级到 session/new
  const route = stripComments('server/routes/acp-sessions.ts');
  ok(
    route.includes("code: 'adopted'") &&
      route.includes("app.delete('/api/agents/:agentId/acp/sessions/:remoteSessionId'"),
    '7-18 delete 路由有 adopted 闸门（防静默降级到 session/new）'
  );

  // 7-19：静态——面板删除有二次确认
  const panel = stripComments('src/components/AcpSessionPanel.tsx');
  ok(
    panel.includes('data-acp-delete-confirm') && panel.includes('setConfirmDeleteId'),
    '7-19 面板删除有二次确认锚点（不可逆动作不许一键完成）'
  );
}

console.log(`\n[RESULT] ${pass} passed, ${fail} failed`);
if (fail > 0) {
  console.log('失败项：');
  for (const f of failures) console.log(`  - ${f}`);
  process.exitCode = 1;
}
