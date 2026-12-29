/**
 * 2026-12-29 三家真机故障修复的定向闸门（离线、不碰真实 CLI / 不碰真实用户配置）：
 *
 *   A. WorkBuddy 自带模型登录态：`settings.json` 被 CLI 持久化了通道 `enterpriseEndpoint`
 *      （token.sensenova.cn），切回自带模型时认证先按通道端点判未登录。
 *      修复：非通道模型启动前摘除命中通道库的 `enterpriseEndpoint`（带备份、只删通道地址）。
 *   B. OpenCode 转圈圈：免费模型 `Free usage limit reached` 只写 `logDir` 日志，
 *      stdout/stderr 静默且进程不退出。修复：CliPort 对配了 `logDir` 的 CLI 做事件驱动
 *      增量日志监护（无 setInterval/setTimeout），按会话令牌或 provider+model 归属命中后
 *      报错并终止进程，绝不串台其它会话/模型。
 *   C. DeepSeek Harness（DSH）：① writer 写 `~/.dsh/profiles/acp/cordis.patch.yml`
 *      （`llm-pi-ai` 行的 `config.providers`，顶层 YAML 数组）而非旧 `%APPDATA%\dsh\settings.yaml`；
 *      ② 模型引用用原生 JSON 数组 `["provider","model"]`，使 `parseModelRouteValue`
 *      解析出 `providerId` → AcpPort 下发 `session/set_config_option`。
 *
 * 运行：npx tsx scripts/verify-model-runtime-guard.ts
 */
import './lib/temp-data-dir.js';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const failures: string[] = [];
let total = 0;

function ok(cond: unknown, label: string, detail?: unknown): void {
  total++;
  if (cond) console.log(`  ✓ ${label}`);
  else {
    const msg = detail === undefined ? label : `${label} — ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`;
    failures.push(msg);
    console.error(`  ✗ ${msg}`);
  }
}

function section(name: string): void {
  console.log(`\n=== ${name} ===`);
}

const only = process.argv.find(a => a.startsWith('--only='))?.slice('--only='.length) ?? null;

const { channelModelRefOf, renderDshPatchRows, CHANNEL_WRITER_SPECS } = await import('../server/channel-writers.js');
const { parseModelRouteValue, parseAcpModelConfigOptions, pickAcpModelOptionValue, routeKey } = await import('../shared/model-route.js');
const { applyModelRoute, resolveModelRoute } = await import('../server/model-route-resolution.js');
const { channelOwnsModel, parseModelRef } = await import('../shared/model-ref.js');
const {
  cleanChannelEndpointFromSettingsText,
  scrubChannelEndpointFromWorkbuddySettings,
} = await import('../server/agents/sdkRuntime.js');
const { findCliLogFatalError, startCliLogWatch } = await import('../server/engine/ports/cli-log-watch.js');
const { CliPort } = await import('../server/engine/ports/cli.js');
const { findDef } = await import('../server/agents/definitions.js');

/* ════════════════════════════════════════════════════════════════════════
 * A. WorkBuddy enterpriseEndpoint 摘除
 * ════════════════════════════════════════════════════════════════════════ */
function runWbScrubTests(): void {
  section('A. WorkBuddy 通道 enterpriseEndpoint 摘除');
  const channelUrl = 'https://token.sensenova.cn/v1';
  const norm = (s: string) => s.trim().replace(/\/+$/, '').toLowerCase();
  const isChannel = (u: string) => norm(u) === norm(channelUrl);

  const polluted = JSON.stringify({
    enterpriseEndpoint: channelUrl,
    theme: 'dark',
    env: { SOME_FLAG: '1' },
  });
  const cleaned = cleanChannelEndpointFromSettingsText(polluted, isChannel);
  ok(cleaned !== null && cleaned.removed === channelUrl, '通道 enterpriseEndpoint 被识别并摘除');
  if (cleaned) {
    const obj = JSON.parse(cleaned.text) as Record<string, unknown>;
    ok(!('enterpriseEndpoint' in obj) && obj.theme === 'dark' && (obj.env as Record<string, unknown>).SOME_FLAG === '1',
      '只删 enterpriseEndpoint，其它字段原样保留');
  }
  ok(cleanChannelEndpointFromSettingsText(polluted, isChannel) !== null, '带路径斜杠差异判定交给回调（忽略末尾斜杠）');
  ok(cleanChannelEndpointFromSettingsText(JSON.stringify({ enterpriseEndpoint: channelUrl + '/' }), isChannel) !== null,
    '末尾带 / 的同一通道地址同样摘除');
  ok(cleanChannelEndpointFromSettingsText(
    JSON.stringify({ enterpriseEndpoint: 'https://workbuddy.corp.example.com' }),
    isChannel,
  ) === null, '用户自己的企业端点绝不误删');
  ok(cleanChannelEndpointFromSettingsText('{"theme":"dark"}', isChannel) === null, '无 enterpriseEndpoint 时不动文件');
  ok(cleanChannelEndpointFromSettingsText('{ broken json', isChannel) === null, '损坏 JSON 不抛错、不强写');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opc-wb-scrub-'));
  try {
    const file = path.join(dir, 'settings.json');
    fs.writeFileSync(file, polluted, 'utf8');
    const removed = scrubChannelEndpointFromWorkbuddySettings(dir, isChannel);
    ok(removed === channelUrl, 'fs 包装返回被摘除的地址');
    const backup = `${file}.opc-endpoint-backup.bak`;
    ok(fs.existsSync(backup) && fs.readFileSync(backup, 'utf8') === polluted, '覆盖前生成原始字节备份 .opc-endpoint-backup.bak');
    ok(!fs.existsSync(`${file}.opc-endpoint.tmp`), '原子替换临时文件已 rename 清理');
    ok(scrubChannelEndpointFromWorkbuddySettings(dir, isChannel) === null, '二次调用幂等（无残留端点返回 null）');

    // 端口接线静态锚点：非通道模型（!channelBaseUrlFor）才清理，且在 resolveSdkRuntime 之前
    const portSrc = fs.readFileSync(path.join(ROOT, 'server/engine/ports/sdk.ts'), 'utf8');
    ok(portSrc.includes('!channelBaseUrlFor(this.agentId, ctx.model) && wbSpec?.configDir')
      && portSrc.includes('scrubChannelEndpointFromWorkbuddySettings(expandHome(wbSpec.configDir), isKnownChannelBaseUrl)'),
      'WorkbuddySdkPort.open 仅在非通道模型前清理残留端点');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/* ════════════════════════════════════════════════════════════════════════
 * B. OpenCode 日志运行期监护
 * ════════════════════════════════════════════════════════════════════════ */
function makeFakeChild(opts: { autoCloseMs?: number } = {}) {
  const cp = new EventEmitter() as EventEmitter & {
    stdout: PassThrough;
    stderr: PassThrough;
    killed: boolean;
    exitCode: number | null;
    pid?: number;
    kill: (sig?: string) => boolean;
  };
  cp.stdout = new PassThrough();
  cp.stderr = new PassThrough();
  cp.killed = false;
  cp.exitCode = null;
  cp.kill = () => {
    if (cp.killed) return true;
    cp.killed = true;
    cp.exitCode = 1;
    queueMicrotask(() => {
      cp.stdout.end();
      cp.stderr.end();
      cp.emit('close', 1, null);
    });
    return true;
  };
  if (opts.autoCloseMs !== undefined) {
    const t = setTimeout(() => {
      if (cp.killed) return;
      cp.stdout.write(JSON.stringify({ type: 'text', part: { text: '正常回复' }, sessionID: 'ses_self' }) + '\n');
      cp.killed = true;
      cp.exitCode = 0;
      cp.emit('close', 0, null);
    }, opts.autoCloseMs);
  }
  return cp;
}

const REAL_FREE_LIMIT_LINE =
  'timestamp=2026-12-28T16:33:38.412Z level=ERROR run=ecfc4c6d message="stream error" providerID=opencode modelID=flint-v1.1-free session.id=ses_AAA small=false agent=build mode=primary error.error="AI_APICallError: Free usage limit reached. Free models work in OpenCode (https://opencode.ai); subscribe to OpenCode Go"';

async function collectWithTimeout(
  iterable: AsyncIterable<import('../server/agents/types.js').AgentEvent>,
  ms: number,
): Promise<Array<import('../server/agents/types.js').AgentEvent>> {
  const events: Array<import('../server/agents/types.js').AgentEvent> = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<'__timeout__'>(resolve => {
    timer = setTimeout(() => resolve('__timeout__'), ms);
  });
  try {
    const race = await Promise.race([
      (async () => {
        for await (const ev of iterable) {
          events.push(ev);
        }
        return '__done__';
      })(),
      timeout,
    ]);
    void race;
  } finally {
    if (timer) clearTimeout(timer);
  }
  return events;
}

async function runLogWatchTests(): Promise<void> {
  section('B1. 日志致命错误解析与归属判定');
  ok(findCliLogFatalError(REAL_FREE_LIMIT_LINE, { sessionToken: 'ses_AAA' }) !== null, '已知会话令牌精确命中');
  ok(findCliLogFatalError(REAL_FREE_LIMIT_LINE, { sessionToken: 'ses_BBB' }) === null, '其它会话的报错不误判到本会话');
  ok(findCliLogFatalError(REAL_FREE_LIMIT_LINE, { sessionToken: null, model: 'opencode/flint-v1.1-free' }) !== null,
    '新会话零 stdout 时按 providerID+modelID 命中');
  ok(findCliLogFatalError(REAL_FREE_LIMIT_LINE, { sessionToken: null, model: 'opc-ch-x/sensenova-6.9-flash' }) === null,
    '本轮是通道模型时，原生免费模型报错不串台');
  ok(findCliLogFatalError(REAL_FREE_LIMIT_LINE, { sessionToken: null, model: 'opencode/flint-v1.2-free' }) === null,
    '其它免费模型报错不串台');
  ok(findCliLogFatalError('timestamp=2026-12-28T16:44:24Z level=ERROR run=x message="Failed to fetch models.dev" cause=TimeoutError',
    { sessionToken: null, model: 'opencode/flint-v1.1-free' }) === null, '非额度致命错误（网络超时）不误杀');

  section('B2. 增量尾随：不翻旧账、文件截断后可重读');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opc-logwatch-'));
  try {
    const file = path.join(dir, 'opencode.log');
    fs.writeFileSync(file, REAL_FREE_LIMIT_LINE + '\n', 'utf8');
    let hits = 0;
    let fakeWatcherClosed = false;
    const handle = startCliLogWatch({
      dir,
      agentName: 'OpenCode',
      model: 'opencode/flint-v1.1-free',
      getSessionToken: () => null,
      onFatal: () => { hits++; },
      watchImpl: ((...args: unknown[]) => {
        const fake = new EventEmitter() as EventEmitter & { close: () => void; unref: () => void };
        fake.close = () => { fakeWatcherClosed = true; };
        fake.unref = () => {};
        return fake;
      }) as never,
    });
    handle.poll();
    ok(hits === 0, '启动前已存在的旧报错不会触发误报（偏移从末尾起算）');
    fs.appendFileSync(file, 'timestamp=2026-12-29T00:00:01Z level=ERROR providerID=opencode modelID=other-free session.id=ses_Z error="Free usage limit reached"\n', 'utf8');
    handle.poll();
    ok(hits === 0, '运行中其它模型的额度报错不误杀本轮');
    fs.appendFileSync(file, REAL_FREE_LIMIT_LINE, 'utf8'); // 末尾故意不换行
    handle.poll();
    ok(hits === 0, '未写完的半行不触发');
    fs.appendFileSync(file, '\n', 'utf8');
    handle.poll();
    ok(hits === 1 && fakeWatcherClosed, '换行补齐后命中一次，回调触发并关闭 watcher');
    handle.poll();
    ok(hits === 1, '命中后已停止监护，不会重复回调');
    handle.stop();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  section('B2b. Windows 目录 watch 漏事件时，fs.watchFile Stat 兜底仍能命中');
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opc-logwatch-fallback-'));
    try {
      const file = path.join(dir, 'opencode.log');
      fs.writeFileSync(file, 'timestamp=2026-12-29T00:00:00Z level=INFO init\n', 'utf8');
      let hits = 0;
      let unwatched = false;
      const fileCallbacks = new Map<string, () => void>();
      const handle = startCliLogWatch({
        dir,
        agentName: 'OpenCode',
        model: 'opencode/deepseek-v4.1-flash-free',
        getSessionToken: () => null,
        onFatal: () => { hits++; },
        // 目录 watch 完全不吐事件（复现真机 Windows 漏事件）
        watchImpl: ((() => {
          const fake = new EventEmitter() as EventEmitter & { close: () => void; unref: () => void };
          fake.close = () => {};
          fake.unref = () => {};
          return fake;
        }) as never),
        watchFileImpl: (((p: string, _opts: unknown, cb: () => void) => {
          fileCallbacks.set(p, cb);
        }) as never),
        unwatchFileImpl: ((() => { unwatched = true; }) as never),
      });
      ok(fileCallbacks.has(file), '每个日志文件都挂了 Stat 兜底轮询');
      fs.appendFileSync(file, REAL_FREE_LIMIT_LINE.replace('flint-v1.1-free', 'deepseek-v4.1-flash-free') + '\n', 'utf8');
      ok(hits === 0, '兜底回调尚未触发前不报（证明事件驱动没有替它干活）');
      fileCallbacks.get(file)!();
      ok(hits === 1 && unwatched, '兜底回调触发即命中并注销 Stat 轮询');
      handle.stop();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  section('B3. CliPort 集成：上游静默挂死时端口数秒内吐 error 并终止子进程');
  {
    const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opc-cliport-log-'));
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'opc-cliport-cwd-'));
    let child: ReturnType<typeof makeFakeChild> | null = null;
    try {
      const def = findDef('opencode')!;
      const port = new CliPort(def, {
        binPath: 'fake-bin',
        logWatchDir: logDir,
        spawnChild: () => {
          child = makeFakeChild(); // 永不 stdout/stderr、永不自行退出
          // 模拟上游在子进程起来后 300ms 把 Free usage limit 写进日志然后无声挂死
          setTimeout(() => {
            fs.appendFileSync(path.join(logDir, 'opencode.log'), REAL_FREE_LIMIT_LINE + '\n', 'utf8');
          }, 300);
          return child as never;
        },
      });
      const session = await port.open({ sessionId: 's-oc', model: 'opencode/flint-v1.1-free', cwd } as never);
      const t0 = Date.now();
      const events = await collectWithTimeout(session.send([{ type: 'text', text: 'hi' }] as never, new AbortController().signal), 10_000);
      const dt = Date.now() - t0;
      const errs = events.filter(e => e.type === 'error');
      const msg = errs.map(e => (e as { message?: string }).message ?? '').join('\n');
      ok(errs.length === 1 && /Free usage limit reached/.test(msg) && /自动终止/.test(msg),
        '端口收到 1 条带明确原因的 error 事件', { types: events.map(e => e.type), msg: msg.slice(0, 200) });
      ok(!events.some(e => e.type === 'done'), '卡死报错后不补假 done');
      ok(dt < 8000 && child !== null && (child as { killed: boolean }).killed, `已主动终止挂死子进程（耗时 ${dt}ms）`);
      await session.close();
    } finally {
      fs.rmSync(logDir, { recursive: true, force: true });
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  }

  section('B4. CliPort 不误伤：无关模型额度报错 + 正常完成仍正常收尾');
  {
    const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opc-cliport-log2-'));
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'opc-cliport-cwd2-'));
    try {
      fs.writeFileSync(path.join(logDir, 'opencode.log'), '', 'utf8');
      const def = findDef('opencode')!;
      const port = new CliPort(def, {
        binPath: 'fake-bin',
        logWatchDir: logDir,
        spawnChild: () => {
          setTimeout(() => {
            // 并发另一个会话（续接 ses_other）与本轮通道模型的报错都不属于本轮
            fs.appendFileSync(
              path.join(logDir, 'opencode.log'),
              REAL_FREE_LIMIT_LINE + '\n' +
              'timestamp=2026-12-29T00:01:00Z level=ERROR providerID=opencode modelID=flint-v1.1-free session.id=ses_other error="Free usage limit reached"\n',
              'utf8',
            );
          }, 250);
          return makeFakeChild({ autoCloseMs: 900 });
        },
      });
      const session = await port.open({ sessionId: 's-oc2', model: 'opencode/flint-v1.1-free', resumeToken: 'ses_self', cwd } as never);
      const events = await collectWithTimeout(session.send([{ type: 'text', text: 'hi' }] as never, new AbortController().signal), 10_000);
      ok(!events.some(e => e.type === 'error') && events.some(e => e.type === 'done') && events.some(e => e.type === 'text'),
        '其它会话的免费额度报错不影响本轮正常完成', events.map(e => e.type));
      await session.close();
    } finally {
      fs.rmSync(logDir, { recursive: true, force: true });
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  }
}

/* ════════════════════════════════════════════════════════════════════════
 * C. DSH 配置文件位置 + JSON 数组模型引用与 ACP 选项契约
 * ════════════════════════════════════════════════════════════════════════ */
function runDshTests(): void {
  section('C1. DSH writer 目标位置与顶层数组契约');
  const spec = CHANNEL_WRITER_SPECS.find(s => s.agentId === 'deepseek-harness');
  ok(spec?.configPath === '.dsh/profiles/acp/cordis.patch.yml' && spec.format === 'yaml',
    'DSH writer 指向 ~/.dsh/profiles/acp/cordis.patch.yml（不再写 %APPDATA%\\dsh\\settings.yaml）', spec?.configPath);

  const baseYaml = YAML.stringify([
    { id: 'llm-pi-ai', name: '@deepseek-ai/dsh-llm-pi-ai', config: { providers: { sensenova: { apiKeyEnv: 'SENSENOVA_API_KEY', models: [{ id: 'sensenova-x' }] } } } },
    { id: 'agent-default-model', config: { provider: 'sensenova', model: 'sensenova-x' } },
  ]);
  const ch = { id: 'ch-dsh001', name: 'SenseNova', protocols: ['chat'] as Array<'chat' | 'anthropic'>, baseUrl: 'https://token.sensenova.cn/v1', apiKey: 'sk-should-never-appear', models: ['model-a', 'model-b'] };
  const rendered = renderDshPatchRows(ch, baseYaml);
  const rows = YAML.parse(rendered) as Array<Record<string, any>>;
  const llm = rows.find(r => r.id === 'llm-pi-ai');
  ok(llm?.config?.providers?.sensenova?.models?.[0]?.id === 'sensenova-x', '保留用户自己的 sensenova provider');
  ok(rows.find(r => r.id === 'agent-default-model')?.config?.model === 'sensenova-x', '不擅自改动用户默认模型配置行');
  const pkey = 'opc-ch-dsh001';
  const prov = llm?.config?.providers?.[pkey];
  ok(prov?.apiKeyEnv === 'OPC_CHANNEL_KEY_DSH001' && prov?.baseURL === 'https://token.sensenova.cn/v1' && prov?.api === 'openai-completions',
    '受管 provider 写入 apiKeyEnv 变量引用（非明文 Key）与正确 baseURL');
  ok(!rendered.includes('sk-should-never-appear'), '渲染结果不含明文 API Key');

  section('C2. DSH 模型引用 → 路由解析 → set_config_option 值契约');
  const ref = channelModelRefOf('deepseek-harness', 'ch-dsh001', 'model-b');
  ok(ref === '["opc-ch-dsh001","model-b"]', 'channelModelRefOf 输出 DSH 原生 JSON 数组二元组', ref);
  const route = parseModelRouteValue(ref);
  ok(route?.providerId === 'opc-ch-dsh001' && route.modelId === 'model-b' && routeKey(route) === 'opc-ch-dsh001/model-b',
    'parseModelRouteValue 解析出 providerId（AcpPort 才会进入 set_config_option 分支）', route);

  // 与真机一致的 ACP 两层分组结构
  const modelOpt = {
    id: 'model',
    category: 'model',
    options: [
      { group: 'sensenova', name: 'sensenova', options: [{ value: '["sensenova","sensenova-x"]', name: 'sensenova-x' }] },
      { group: pkey, name: pkey, options: [{ value: ref, name: 'model-b' }] },
    ],
  };
  const discovered = parseAcpModelConfigOptions([modelOpt]);
  const resolved = resolveModelRoute(route, {
    agentId: 'deepseek-harness',
    availableRoutes: discovered,
    supportedDialects: ['acp-config'],
    credentialAvailable: () => true,
  });
  ok(resolved.ok, 'resolveModelRoute 在 session/new 发现的选项中确认该路由归属', resolved.ok ? '' : resolved.message);
  if (resolved.ok) {
    const app = applyModelRoute(resolved.route, 'acp-config');
    const optVal = pickAcpModelOptionValue(modelOpt, resolved.route);
    ok(app.method === 'session/set_config_option' && (optVal ?? app.params.value) === ref,
      '下发 session/set_config_option 的 value 与 ACP 选项值逐字一致');
  }

  const parsedRef = parseModelRef(ref);
  ok(parsedRef.channelId === 'ch-dsh001' && parsedRef.model === 'model-b' && parsedRef.isChannelRef,
    '消息头/归属解码 parseModelRef 正确还原裸模型名与通道 id');
  ok(channelOwnsModel({ id: 'ch-dsh001', models: ['model-b'] }, ref)
    && !channelOwnsModel({ id: 'ch-other999', models: ['model-b'] }, ref),
    'channelOwnsModel 对 JSON 数组引用按通道 id 严格判归属（Key 注入不误伤其它通道）');
}

/* ════════════════════════════════════════════════════════════════════════
 * 主入口（--only= 供反向探针子进程跑单段，避免递归触发探针）
 * ════════════════════════════════════════════════════════════════════════ */
async function main(): Promise<void> {
  if (!only || only === 'wb') runWbScrubTests();
  if (!only || only === 'log') await runLogWatchTests();
  if (!only || only === 'dsh') runDshTests();

  if (only) {
    if (failures.length) {
      console.error(`\n--only=${only} FAILED: ${failures.length}/${total}`);
      process.exit(1);
    }
    console.log(`\n--only=${only} PASSED (${total} 条)`);
    process.exit(0);
  }

  // 真退版本反向探针：临时把坏逻辑写回源码 → 起子进程跑对应段确认判红 → 逐字节还原
  section('D. 真退版本反向探针（确认上面绿不是恒绿假断言）');
  const probes = [
    {
      file: path.join(ROOT, 'server/channel-writers.ts'),
      anchor: '      return JSON.stringify([key, model]);',
      mutated: '      return model;',
      arg: '--only=dsh',
      expectRed: /channelModelRefOf 输出 DSH 原生 JSON 数组二元组/,
      label: '探针1：DSH 引用退回裸模型名后 C2 真变红',
    },
    {
      file: path.join(ROOT, 'server/agents/sdkRuntime.ts'),
      anchor: '    delete obj.enterpriseEndpoint;',
      mutated: '    void obj.enterpriseEndpoint;',
      arg: '--only=wb',
      expectRed: /通道 enterpriseEndpoint 被识别并摘除/,
      label: '探针2：不删 enterpriseEndpoint 后 A 段真变红',
    },
  ];
  for (const p of probes) {
    const original = fs.readFileSync(p.file, 'utf8');
    ok(original.split(p.anchor).length === 2, `探针锚点唯一存在：${path.basename(p.file)}`);
    let restored = false;
    const restore = (): void => {
      if (restored) return;
      fs.writeFileSync(p.file, original, 'utf8');
      restored = fs.readFileSync(p.file, 'utf8') === original;
    };
    process.once('exit', restore);
    let status = 0;
    let out = '';
    try {
      fs.writeFileSync(p.file, original.replace(p.anchor, p.mutated), 'utf8');
      const r = spawnSync(process.execPath, ['--import', 'tsx', fileURLToPath(import.meta.url), p.arg], {
        cwd: ROOT,
        encoding: 'utf8',
        timeout: 120_000,
        env: { ...process.env },
      });
      status = r.status ?? -1;
      out = `${r.stdout ?? ''}${r.stderr ?? ''}`;
    } finally {
      restore();
      process.removeListener('exit', restore);
    }
    ok(status !== 0 && p.expectRed.test(out) && restored,
      `${p.label}（exit=${status}，源码已还原=${restored}）`, out.slice(-400));
  }

  assert(true);
  console.log(`\n结果：${total - failures.length}/${total} 通过`);
  if (failures.length) {
    console.error('失败项：\n' + failures.map(f => `  - ${f}`).join('\n'));
  }
  process.exit(failures.length ? 1 : 0);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
