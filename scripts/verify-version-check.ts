/**
 * 闸门：版本更新检查（2026-11-29）。
 *
 * 三层各钉一件事：
 *   [1] 纯函数 —— semver 比较 / 双线选包 / 结论判定（含主版本倒挂防护）；
 *   [2] 注入式检查 —— mock fetch 走 checkAgentUpdate 全流程：五态、TTL、
 *       inflight 防重入、lastGood 保留、磁盘落盘；全程不发真实外呼；
 *   [3] 真服务端接线 —— 起真 server（独立 OPC_DATA_DIR + 随机端口），
 *       断言 /api/agents 每条都带合法 update 字段、无源 Agent 恒 no-source、
 *       重查路由对无源条目零外呼返回 no-source（确定性，不依赖网络）。
 *
 * 「真检查」四条底线逐条有断言：无源不假装 [3] no-source / [1] verdictFor；
 * 失败不假装 [2] check-failed + lastGood；比对不拍脑袋 [1] line-mismatch；
 * 外呼纪律 [2] TTL 计数（TTL 内第二次调用不重发 fetch）。
 *
 * 运行：npx tsx scripts/verify-version-check.ts
 */
import './lib/temp-data-dir.js';

import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { resetClaudeSdkCache } from '../server/agents/claudeSdkLocator.js';
import {
  __resetVersionCheckForTest,
  __setVersionCheckStateForTest,
  __setVersionFetchImplForTest,
  checkAgentUpdate,
  compareVersions,
  resolveUpdateSourcePkg,
  updateForAgent,
  verdictFor,
} from '../server/agents/versionCheck.js';
import type { AgentUpdateSource } from '../server/agents/definitions.js';
import { vendorComponentForAgent } from '../server/agents/vendorComponents.js';

const failures: string[] = [];
let total = 0;
function ok(cond: boolean, label: string, detail?: string) {
  total++;
  if (!cond) failures.push(detail ? `${label} —— ${detail}` : label);
}
function eq(actual: unknown, expected: unknown, label: string) {
  total++;
  if (actual !== expected) failures.push(`${label} —— 实际 ${JSON.stringify(actual)}，期望 ${JSON.stringify(expected)}`);
}

const fetchCalls: string[] = [];
/** 按包名给 latest：未登记的包给 404（走 check-failed 路径） */
let npmLatest: Record<string, string> = {};
let fetchMode: 'ok' | 'fail500' | 'hang' | 'badjson' = 'ok';
/** 前 N 次调用强制 500：验证镜像兜底（npmmirror 挂了走 npmjs） */
let failFirstN = 0;

function mockFetch(url: string, init?: { signal?: AbortSignal }): Promise<Response> {
  fetchCalls.push(url);
  if (failFirstN > 0) {
    failFirstN--;
    return Promise.resolve(new Response('boom', { status: 500 }));
  }
  // scoped 包名带 `/`（encodeURIComponent 后是 %2F）：取中间段拼回再解码
  const segs = url.split('/');
  const pkg = decodeURIComponent(segs.slice(3, segs.length - 1).join('/'));
  if (fetchMode === 'fail500') {
    return Promise.resolve(new Response('boom', { status: 500 }));
  }
  if (fetchMode === 'badjson') {
    return Promise.resolve(new Response('not-json{', { status: 200 }));
  }
  if (fetchMode === 'hang') {
    return new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        const e = new Error('aborted');
        e.name = 'AbortError';
        reject(e);
      });
    });
  }
  const version = npmLatest[pkg];
  if (!version) return Promise.resolve(new Response('not found', { status: 404 }));
  return Promise.resolve(new Response(JSON.stringify({ version }), { status: 200 }));
}

function resetState() {
  fetchCalls.length = 0;
  npmLatest = {};
  fetchMode = 'ok';
  failFirstN = 0;
  __resetVersionCheckForTest();
  __setVersionFetchImplForTest(mockFetch);
}

// ================= [1] 纯函数 =================
console.log('\n[1] 纯函数：semver 比较 / 双线选包 / 结论判定');
{
  eq(compareVersions('1.6.1', '1.6.1'), 0, '同版本 = 0');
  eq(compareVersions('1.6.1', '1.7.0'), -1, '补丁/次版本落后 = -1');
  eq(compareVersions('2.1.332', '2.1.310'), 1, '更新 = 1');
  eq(compareVersions('2.0.0', '1.9.9'), 1, '主版本跨越 = 1');
  eq(compareVersions('1.0.0-rc.1', '1.0.0'), -1, '预发布 < 正式版（semver 规则）');
  eq(compareVersions('0.166.0', '0.166.0-win32-x64'), 1, '无预发布 > 带预发布');
  eq(compareVersions('abc', '1.0.0'), null, '解析失败返回 null（不硬比）');

  const dual: AgentUpdateSource = {
    kind: 'npm',
    pkg: 'opencode-ai',
    alt: { minMajor: 2, pkg: '@opencode/cli' },
  };
  eq(resolveUpdateSourcePkg(dual, 1), 'opencode-ai', '已装 1.x 查主线包');
  eq(resolveUpdateSourcePkg(dual, 2), '@opencode/cli', '已装 2.x 走 alt 包');
  eq(
    resolveUpdateSourcePkg({ kind: 'npm', pkg: '@earendil-works/pi-coding-agent' }, 3),
    '@earendil-works/pi-coding-agent',
    '无 alt 恒查主包'
  );

  eq(verdictFor('1.6.1', '1.7.0').verdict, 'update-available', '落后 → 有更新');
  eq(verdictFor('1.7.0', '1.7.0').verdict, 'up-to-date', '一致 → 已是最新');
  eq(verdictFor('2.4.2', '1.19.6').verdict, 'line-mismatch', '主版本倒挂 → 不判定（防查错线）');
  eq(verdictFor('abc', '1.0.0').verdict, 'check-failed', '解析失败 → check-failed（不拍脑袋）');
}

// ================= [2] 注入式检查 =================
console.log('\n[2] 注入式检查：五态 / TTL / 防重入 / lastGood / 落盘');
{
  const pi: AgentUpdateSource = { kind: 'npm', pkg: '@earendil-works/pi-coding-agent' };
  const dual: AgentUpdateSource = {
    kind: 'npm',
    pkg: 'opencode-ai',
    alt: { minMajor: 2, pkg: '@opencode/cli' },
  };
  const vendor: AgentUpdateSource = { kind: 'vendor', npmPkg: '@openai/codex' };

  // 无源：零外呼、零缓存 —— no-source 是显式结论
  resetState();
  const none = await checkAgentUpdate({ id: 'kimicli', source: undefined });
  eq(none.verdict, 'no-source', '无源 → no-source');
  eq(fetchCalls.length, 0, '无源不发任何外呼');

  // update-available（首查真实路径）
  resetState();
  npmLatest['@earendil-works/pi-coding-agent'] = '1.7.0';
  const avail = await checkAgentUpdate({ id: 'pi', source: pi, statusVersion: '1.6.1' });
  ok(avail.verdict === 'update-available' && avail.latestVersion === '1.7.0', '落后 → update-available + 官方版本', JSON.stringify(avail));
  eq(avail.installedVersion, '1.6.1', '结果带本机版本');
  eq(avail.mode, 'npm', 'npm 通道 mode=npm');
  ok((avail.source ?? '').includes('@earendil-works/pi-coding-agent'), '来源标签含包名', avail.source);
  eq(fetchCalls.length, 1, '首镜命中只发一次（成功不走兜底）');
  ok(fetchCalls[0].includes('registry.npmmirror.com'), '镜像优先（vendorComponents 先例）', fetchCalls[0]);

  // 镜像兜底：npmmirror 挂了走官方源
  resetState();
  npmLatest['@earendil-works/pi-coding-agent'] = '1.7.0';
  failFirstN = 1;
  const fb = await checkAgentUpdate({ id: 'pi', source: pi, statusVersion: '1.6.1', force: true });
  ok(fb.verdict === 'update-available' && fetchCalls.length === 2, '镜像失败兜底官方源', JSON.stringify(fetchCalls));

  // up-to-date
  resetState();
  npmLatest['@qoder-ai/qodercli'] = '1.1.97';
  const up = await checkAgentUpdate({ id: 'qoder', source: { kind: 'npm', pkg: '@qoder-ai/qodercli' }, statusVersion: '1.1.97' });
  eq(up.verdict, 'up-to-date', '一致 → up-to-date（真实查过才许出现）');

  // 双线：已装 2.x 走 alt 包
  resetState();
  npmLatest['@opencode/cli'] = '2.4.2';
  const dual2 = await checkAgentUpdate({ id: 'opencode', source: dual, statusVersion: '2.2.7' });
  ok(dual2.verdict === 'update-available' && (dual2.source ?? '').includes('@opencode/cli'), '已装 2.x 查 @opencode/cli（不误报 1.x 线）', JSON.stringify(dual2));

  // 主版本倒挂 → line-mismatch（已装 3.x 走 alt 包 @opencode/cli，其 latest 1.19.6 倒挂）
  resetState();
  npmLatest['@opencode/cli'] = '1.19.6';
  const mis = await checkAgentUpdate({ id: 'opencode', source: dual, statusVersion: '3.0.0' });
  eq(mis.verdict, 'line-mismatch', '倒挂 → line-mismatch（宁可不判定）');

  // vendor 跟随型：本机版本来自 vendorComponents spec（剥平台后缀）。
  // 不再硬编码版本号——随 6a8ca64 升 SDK 后此断言曾因 0.166 陈旧假红。
  resetState();
  const codexSpec = vendorComponentForAgent('codex');
  const codexSpecVer = codexSpec?.version.replace(/-win32-x64$/, '') ?? '';
  ok(!!codexSpecVer, 'codex vendor spec 可读（断言不硬编码版本）');
  // latest 必须高于 spec 才是 update-available（原断言写死 0.166 vs 0.172 才成立；
  // spec 升到 0.172 后两者相等 → up-to-date，属正确行为，夹具要跟着造「更新」）
  const [maj, min, pat] = codexSpecVer.split('.').map(Number);
  npmLatest['@openai/codex'] = `${maj}.${min}.${(pat ?? 0) + 1}`;
  const v = await checkAgentUpdate({ id: 'codex', source: vendor });
  ok(v.verdict === 'update-available' && v.installedVersion === codexSpecVer, 'vendor 型本机版本 = 内置组件 spec 版本', JSON.stringify(v));
  eq(v.mode, 'vendor', 'vendor 通道 mode=vendor');

  // 失败三态：500 / 超时 / 坏 JSON，原因都脱敏可读
  resetState();
  fetchMode = 'fail500';
  const e500 = await checkAgentUpdate({ id: 'pi', source: pi, statusVersion: '1.6.1' });
  ok(e500.verdict === 'check-failed' && /HTTP 500/.test(e500.error ?? ''), 'HTTP 500 → check-failed + 原因', e500.error);
  ok(e500.lastGood === undefined, '无上次成功不装 lastGood');
  resetState();
  fetchMode = 'hang';
  const etime = await checkAgentUpdate({ id: 'pi', source: pi, statusVersion: '1.6.1' });
  ok(etime.verdict === 'check-failed' && /超时/.test(etime.error ?? ''), '超时 → check-failed + 预算说明', etime.error);
  resetState();
  fetchMode = 'badjson';
  const ejson = await checkAgentUpdate({ id: 'pi', source: pi, statusVersion: '1.6.1' });
  ok(ejson.verdict === 'check-failed', '坏 JSON → check-failed（不把异常当「最新」）', ejson.error);

  // 失败保留 lastGood：先成功再断网
  resetState();
  npmLatest['@earendil-works/pi-coding-agent'] = '1.7.0';
  const good = await checkAgentUpdate({ id: 'pi', source: pi, statusVersion: '1.6.1' });
  ok(good.verdict === 'update-available', '先查一次成功（准备 lastGood）');
  fetchMode = 'fail500';
  const bad = await checkAgentUpdate({ id: 'pi', source: pi, statusVersion: '1.6.1', force: true });
  ok(bad.verdict === 'check-failed' && bad.lastGood?.latestVersion === '1.7.0', '刷新失败保留 lastGood（旧的好消息不冒充刚查的）', JSON.stringify(bad.lastGood));

  // TTL：fresh 内不重发 fetch；force 绕过
  resetState();
  npmLatest['@earendil-works/pi-coding-agent'] = '1.7.0';
  await checkAgentUpdate({ id: 'pi', source: pi, statusVersion: '1.6.1' });
  eq(fetchCalls.length, 1, '首查只发一次（镜像命中，成功不走兜底）');
  await checkAgentUpdate({ id: 'pi', source: pi, statusVersion: '1.6.1' });
  eq(fetchCalls.length, 1, 'TTL 内第二次调用零外呼');
  await checkAgentUpdate({ id: 'pi', source: pi, statusVersion: '1.6.1', force: true });
  eq(fetchCalls.length, 2, 'force（重查按钮）真发外呼');

  // inflight 防重入：并发两次只起一轮 fetch
  resetState();
  npmLatest['@earendil-works/pi-coding-agent'] = '1.7.0';
  await Promise.all([
    checkAgentUpdate({ id: 'pi', source: pi, statusVersion: '1.6.1' }),
    checkAgentUpdate({ id: 'pi', source: pi, statusVersion: '1.6.1' }),
  ]);
  eq(fetchCalls.length, 1, '并发去重（两个调用共用一轮外呼）');

  // 本机版本未知：check-failed 而不是「已是最新」
  resetState();
  npmLatest['@earendil-works/pi-coding-agent'] = '1.7.0';
  const unknown = await checkAgentUpdate({ id: 'pi', source: pi, statusVersion: undefined });
  ok(unknown.verdict === 'check-failed' && /本机版本未知/.test(unknown.error ?? ''), '本机版本未知 → check-failed（诚实）', unknown.error);
  eq(fetchCalls.length, 0, '版本未知时连 npm 都不查（没有可比对象）');

  // claude-sdk：显式路径给版本 → 真比对；路径无效 → check-failed
  const sdkTmp = fs.mkdtempSync(path.join(process.cwd(), '.tmp', 'verchk-sdk-'));
  fs.writeFileSync(path.join(sdkTmp, 'sdk.mjs'), 'export default {};', 'utf8');
  fs.writeFileSync(path.join(sdkTmp, 'package.json'), JSON.stringify({ version: '0.3.9' }), 'utf8');
  const claudeSrc: AgentUpdateSource = {
    kind: 'npm',
    pkg: '@anthropic-ai/claude-agent-sdk',
    installedFrom: 'claude-sdk',
  };
  resetState();
  process.env.OPC_CLAUDE_SDK_PATH = sdkTmp;
  resetClaudeSdkCache();
  npmLatest['@anthropic-ai/claude-agent-sdk'] = '0.3.9';
  const sdkOk = await checkAgentUpdate({ id: 'claude', source: claudeSrc });
  ok(sdkOk.verdict === 'up-to-date' && sdkOk.installedVersion === '0.3.9', 'claude-sdk 分支读显式路径 package.json', JSON.stringify(sdkOk));
  // 未装分支用「有 sdk.mjs 无 package.json」的空夹具：定位命中但读不到版本，
  // 与本机是否装过全局 SDK 无关（确定性）
  const sdkEmpty = fs.mkdtempSync(path.join(process.cwd(), '.tmp', 'verchk-sdkmiss-'));
  fs.writeFileSync(path.join(sdkEmpty, 'sdk.mjs'), 'export default {};', 'utf8');
  process.env.OPC_CLAUDE_SDK_PATH = sdkEmpty;
  resetClaudeSdkCache();
  const sdkMiss = await checkAgentUpdate({ id: 'claude', source: claudeSrc, force: true });
  ok(sdkMiss.verdict === 'check-failed' && /SDK 本体/.test(sdkMiss.error ?? ''), '定位不到 SDK 版本 → check-failed（不装最新）', sdkMiss.error);
  resetClaudeSdkCache();
  try {
    fs.rmSync(sdkTmp, { recursive: true, force: true });
    fs.rmSync(sdkEmpty, { recursive: true, force: true });
  } catch { /* Windows 占用忽略 */ }
  try { fs.rmSync(sdkTmp, { recursive: true, force: true }); } catch { /* Windows 占用忽略 */ }

  // 磁盘落盘：OPC_DATA_DIR（temp-data-dir 指到的临时目录）下的 version-check.json。
  // 先落一次新检查再读：saveDisk 写的是**当前整张**缓存快照，前面的分段测试
  // 各自清过内存，直接读旧文件只会看到最后一段的 claude。
  resetState();
  npmLatest['@earendil-works/pi-coding-agent'] = '1.7.0';
  const diskCheck = await checkAgentUpdate({ id: 'pi', source: pi, statusVersion: '1.6.1' });
  eq(diskCheck.verdict, 'update-available', '落盘前先跑一次真实结论');
  const cacheFile = path.join(process.env.OPC_DATA_DIR ?? process.cwd(), 'version-check.json');
  ok(fs.existsSync(cacheFile), '检查结果落盘 version-check.json');
  const disk = JSON.parse(fs.readFileSync(cacheFile, 'utf8')) as { version: number; checks: Record<string, { verdict: string }> };
  eq(disk.version, 1, '磁盘结构版本 = 1');
  eq(disk.checks?.pi?.verdict, 'update-available', 'checks 映射带 pi 的结论（写读回环）');

  // updateForAgent：toInfo 消费的同步口径
  resetState();
  eq(updateForAgent('kimicli', undefined)?.verdict, 'no-source', '无源条目 toInfo 恒得 no-source');
  eq(updateForAgent('pi', { updateSource: pi }), undefined, '有源但首轮未回 → undefined（不装作已查）');
  __setVersionCheckStateForTest({ pi: { verdict: 'up-to-date', checkedAt: new Date().toISOString() } });
  eq(updateForAgent('pi', { updateSource: pi })?.verdict, 'up-to-date', '有缓存 → 原样给出');
  __setVersionCheckStateForTest({ qoder: null });
  eq(updateForAgent('qoder', { updateSource: pi }), undefined, '注入 null = 未查（不残留旧态）');
}

// ================= [3] 真服务端接线 =================
console.log('\n[3] 真服务端：/api/agents 每条带合法 update；重查路由对无源条目零外呼');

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

function killTree(child: ReturnType<typeof spawn> | undefined) {
  if (!child || child.exitCode != null) return;
  const pid = child.pid;
  if (!pid) return;
  if (process.platform === 'win32') {
    spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  } else {
    child.kill('SIGTERM');
  }
}

{
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  // 系统临时目录（C 盘），不要放仓库 .tmp：实测 E 盘上 node:sqlite 初始化会卡到
  // 90s 超时，而同一份服务端用 C 盘目录几秒就监听。夹具路径，不是产品行为。
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'verchk-server-'));
  const child = spawn('npx tsx server/index.ts', {
    cwd: process.cwd(),
    shell: true,
    windowsHide: true,
    env: { ...process.env, PORT: String(port), OPC_DATA_DIR: dataDir, NODE_OPTIONS: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout?.on('data', d => (log += String(d)));
  child.stderr?.on('data', d => (log += String(d)));

  let ready = false;
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline && !ready) {
    if (child.exitCode != null) break;
    try {
      const r = await fetch(`${base}/api/sessions`);
      if (r.ok) ready = true;
    } catch {
      await new Promise(r => setTimeout(r, 400));
    }
  }
    ok(ready, '[3] 服务端起来了（独立 OPC_DATA_DIR）');
    if (ready) {
      // 名册：无源条目**必须**带 update=no-source（确定性）；有源条目首轮检查
      // 可能还没回来（探测 5s 后才开始，npm 外呼更晚）——出现即形状必须合法
      const roster = (await (await fetch(`${base}/api/agents`)).json()) as {
        agents: Array<{ id: string; kind: string; update?: { verdict: string; source?: string; checkedAt?: string } }>;
      };
      const byId = new Map(roster.agents.map(a => [a.id, a]));
      ok(byId.size > 0, '[3] 名册非空');
      ok(byId.has('codex') && byId.has('pi') && byId.has('kimicli'), '[3] 有源与无源条目都在名册中');
      // 手写清单：有 `updateSource` 的条目（其余一律必须 no-source）。
      // 2026-12-13 接入 DevEco Code 时补 `deveco`（npm 包 @deveco/deveco-code）——
      // 漏改这里会让它被判成「无源条目却不报 no-source」。
      const sourced = ['pi', 'qoder', 'opencode', 'codex', 'claude', 'deveco'];
      let noSourceHonest = true;
      let noSourcePresent = true;
      let sourcedShapeValid = true;
      for (const a of roster.agents) {
        if (sourced.includes(a.id)) {
          if (a.update) {
            if (!(a.update.source ?? '').startsWith('npm ')) sourcedShapeValid = false;
            if (a.update.verdict === 'up-to-date' && !a.update.checkedAt) sourcedShapeValid = false;
          }
        } else {
          if (!('update' in a)) noSourcePresent = false;
          if (a.update?.verdict !== 'no-source') noSourceHonest = false;
        }
      }
      ok(noSourcePresent, '[3] 无源条目每条都带 update 字段（显式状态，不是缺省）');
      ok(noSourceHonest, '[3] 无源条目如实 no-source（不冒充已查/最新）');
      ok(sourcedShapeValid, '[3] 有源条目（若已回）形状合法（source 以 npm 开头；结论必带 checkedAt）');

      // 重查路由：无源条目 → 零外呼直接 no-source（确定性，不依赖网络）
      const t0 = Date.now();
      const recheck = (await (
        await fetch(`${base}/api/agents/kimicli/version-check`, { method: 'POST' })
      ).json()) as { update?: { verdict: string } };
      ok(recheck?.update?.verdict === 'no-source', '[3] 重查路由对无源条目返回 no-source', JSON.stringify(recheck));
      ok(Date.now() - t0 < 2000, '[3] 无源重查即时返回（零外呼）');
      const bad = await fetch(`${base}/api/agents/%2e%2e%2fevil/version-check`, { method: 'POST' });
      ok(bad.status === 400 || bad.status === 404, '[3] 路径穿越 id 被拒');
      const missing = await fetch(`${base}/api/agents/no-such-agent/version-check`, { method: 'POST' });
      eq(missing.status, 404, '[3] 不存在的 Agent 404');
    } else {
    ok(false, '[3] 服务端 90s 未就绪', log.slice(-800));
  }
  killTree(child);
  try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* 占用忽略 */ }
}

__resetVersionCheckForTest();
__setVersionFetchImplForTest(null);

if (failures.length) {
  console.error(`\n[vercheck] ✗ ${failures.length}/${total} 失败`);
  for (const f of failures) console.error('  - ' + f);
  process.exit(1);
}
console.log(`\n[vercheck] ✓ ${total}/${total} 全部通过`);
