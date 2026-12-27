/**
 * 闸门：升级代管 runner（2026-11-29 用户拍板「一键代跑升级」）。
 *
 * [1] 单元（注入式 spawner，零真实 npm）：守卫拒绝（无源 / vendor / 脚本安装，
 *     每条拒绝都带原因）、命令拼装（双线 alt 选包）、全局单会话、输出尾巴、
 *     退出钩子（含非零码）、stop 中止。
 * [2] 真服务端：upgrade-terminal 路由守卫——无源/vendor/脚本安装一律 400 带原因，
 *     非法 id 400、不存在 404；**绝不真起 npm**（起 npm 的成功路径由 UI 闸门
 *     的夹具服务端模拟）。
 *
 * 「代跑例外」的边界断言在这里钉死：install.method !== 'npm' 一律拒绝。
 *
 * 运行：npx tsx scripts/verify-upgrade-runner.ts
 */
import './lib/temp-data-dir.js';

import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import {
  __resetUpgradeRunnerForTest,
  __setUpgradeClockForTest,
  __setUpgradeSpawnerForTest,
  __setUpgradeTimeoutForTest,
  getUpgradeState,
  inferNpmPrefix,
  previewUpgrade,
  setUpgradeExitHook,
  startUpgrade,
  stopUpgrade,
  verifyUpgradeOutcome,
  type UpgradeExitMeta,
} from '../server/agents/upgradeRunner.js';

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

/** 可编程的假子进程：EventEmitter 伪装 ChildProcess 的最小操作面 */
interface FakeChild {
  child: ChildProcess;
  emitOut(text: string): void;
  exit(code: number): void;
  killCalls(): number;
}

function makeFakeChild(): FakeChild {
  const child = new EventEmitter() as unknown as ChildProcess;
  const stdout = new EventEmitter();
  const stderr = new EventEmitter();
  const holder = child as unknown as Record<string, unknown>;
  holder.stdout = stdout;
  holder.stderr = stderr;
  holder.stdin = null;
  let killCalls = 0;
  holder.kill = () => {
    killCalls++;
    return true;
  };
  return {
    child,
    emitOut: (text: string) => stdout.emit('data', Buffer.from(text)),
    exit: (code: number) => child.emit('close', code),
    killCalls: () => killCalls,
  };
}

function resetRunner() {
  __resetUpgradeRunnerForTest();
}

/** 新契约：start 必须带 preview 签发的一次性令牌；命令钉到确切版本 */
function startWithToken(agentId: string, installedVersion: string, targetVersion: string) {
  const pv = previewUpgrade(agentId, installedVersion, targetVersion);
  if ('error' in pv) return pv;
  return startUpgrade(agentId, installedVersion, pv.confirmToken);
}

// ================= [1] 单元（注入式） =================
console.log('\n[1] 单元：守卫 / 命令拼装 / 单会话 / 输出 / 退出钩子 / 中止');
{
  // 注入必须在任何守卫测试**之前**：守卫回归时宁可断言红，绝不在真机上起 npm
  resetRunner();
  let spawnCalls: Array<{ file: string; args: string[]; env?: NodeJS.ProcessEnv }> = [];
  const children: FakeChild[] = [];
  __setUpgradeSpawnerForTest((file, args, env) => {
    spawnCalls.push({ file, args, env });
    const c = makeFakeChild();
    children.push(c);
    return c.child;
  });

  // 守卫：三条拒绝各带原因
  const noSrc = startUpgrade('kimicli');
  ok('error' in noSrc && /升级来源/.test(noSrc.error), '无源 → 拒绝带原因', 'error' in noSrc ? noSrc.error : '');
  const vendor = startUpgrade('codex');
  ok('error' in vendor && /发版/.test(vendor.error), 'vendor 型 → 拒绝（随 OPC 发版）', 'error' in vendor ? vendor.error : '');
  const script = startUpgrade('qoder');
  ok('error' in script && /script/.test(script.error) && /官方渠道/.test(script.error), '脚本安装 → 拒绝（npm 升级不生效于已装副本）', 'error' in script ? script.error : '');
  eq(spawnCalls.length, 0, '三条守卫零 spawn（拒绝路径绝不拉进程）');

  const pi = startWithToken('pi', '1.6.1', '1.6.2');
  ok(!('error' in pi) && pi.started, 'pi 可启动');
  eq(pi && !('error' in pi) ? pi.command : '', 'npm i -g @earendil-works/pi-coding-agent@1.6.2', 'pi 命令原文（主包）');
  eq(spawnCalls[0]?.file, 'npm.cmd', 'Windows 用 npm.cmd（win32 实测环境）');
  eq(JSON.stringify(spawnCalls[0]?.args), JSON.stringify(['i', '-g', '@earendil-works/pi-coding-agent@1.6.2']), 'npm 参数逐字');

  // preview：确认区的命令原文契约（不拉进程）
  stopUpgrade();
  const spawnCountBeforePreview = spawnCalls.length;
  const pv = previewUpgrade('pi', '1.6.1', '1.6.2');
  ok('command' in pv && pv.command === 'npm i -g @earendil-works/pi-coding-agent@1.6.2', 'preview 给命令原文', 'command' in pv ? pv.command : '');
  eq(spawnCalls.length, spawnCountBeforePreview, 'preview 零 spawn');
  const pvVendor = previewUpgrade('codex', undefined, '1.0.0');
  ok('error' in pvVendor && /发版/.test(pvVendor.error), 'preview 同源守卫（vendor）', 'error' in pvVendor ? pvVendor.error : '');
  stopUpgrade();

  stopUpgrade();
  resetRunner();
  spawnCalls = [];
  children.length = 0;
  __setUpgradeSpawnerForTest((file, args) => {
    spawnCalls.push({ file, args });
    const c = makeFakeChild();
    children.push(c);
    return c.child;
  });

  // 双线：已装 2.x → alt 包；1.x → 主包
  const oc2 = startWithToken('opencode', '2.2.7', '2.3.0');
  eq(oc2 && !('error' in oc2) ? oc2.command : '', 'npm i -g @opencode/cli@2.3.0', '已装 2.x 升级 alt 包');
  stopUpgrade();
  const oc1 = startWithToken('opencode', '1.19.5', '1.20.0');
  eq(oc1 && !('error' in oc1) ? oc1.command : '', 'npm i -g opencode-ai@1.20.0', '已装 1.x 升级主包');
  stopUpgrade();

  // claude：2026-12-27 改回 CLI 通道后升级对象是 @anthropic-ai/claude-code（CLI 本体）
  const claude = startWithToken('claude', '2.1.357', '2.1.358');
  eq(claude && !('error' in claude) ? claude.command : '', 'npm i -g @anthropic-ai/claude-code@2.1.358', 'claude 升级 claude-code CLI');
  stopUpgrade();

  // 单会话 + 输出 + 退出钩子
  resetRunner();
  spawnCalls = [];
  children.length = 0;
  const hookCalls: Array<{ id: string; code: number | null }> = [];
  setUpgradeExitHook((id, code) => hookCalls.push({ id, code }));
  __setUpgradeSpawnerForTest((file, args, env) => {
    spawnCalls.push({ file, args, env });
    const c = makeFakeChild();
    children.push(c);
    return c.child;
  });

  const first = startWithToken('pi', '1.6.1', '1.6.2');
  ok(!('error' in first) && first.started, '首启成功');
  eq(getUpgradeState().running, true, '会话进入 running');
  children[0].emitOut('added 1 package in 12s');
  ok(getUpgradeState().output.includes('added 1 package'), '输出尾巴捕获 stdout');
  const again = startWithToken('pi', '1.6.1', '1.6.2');
  ok(!('error' in again) && again.started === false, '同 Agent 运行中再点 → 不重起（复用会话）');
  eq(spawnCalls.length, 1, '没有第二个子进程');

  children[0].exit(0);
  await new Promise(r => setTimeout(r, 50));
  eq(getUpgradeState().running, false, '退出后 running=false');
  eq(getUpgradeState().exitCode, 0, '退出码 0');
  eq(hookCalls.length, 1, '退出钩子被调');
  eq(hookCalls[0]?.id, 'pi', '钩子带 agentId');
  eq(hookCalls[0]?.code, 0, '钩子带退出码');

  // 非零码同样通知钩子（复检逻辑自己决定要不要跑）
  const second = startWithToken('pi', '1.6.1', '1.6.2');
  ok(!('error' in second) && second.started, '退出后可再次启动');
  children[1].exit(1);
  await new Promise(r => setTimeout(r, 50));
  eq(hookCalls[1]?.code, 1, '非零退出码透传钩子');

  // 中止
  const third = startWithToken('pi', '1.6.1', '1.6.2');
  ok(!('error' in third) && third.started, '三启成功');
  const beforeKill = children[2].killCalls();
  stopUpgrade();
  ok(children[2].killCalls() > beforeKill, 'stop 调 kill');
  eq(getUpgradeState().running, false, 'stop 后 running=false');
  setUpgradeExitHook(null);
}

// ================= [1b] 确认令牌 / 版本锁定 / env 收口 =================
console.log('\n[1b] 确认令牌 / 版本锁定 / env 收口');
{
  resetRunner();
  const calls: Array<{ args: string[]; env?: NodeJS.ProcessEnv }> = [];
  const kids: FakeChild[] = [];
  __setUpgradeSpawnerForTest((_file, args, env) => {
    calls.push({ args, env });
    const c = makeFakeChild();
    kids.push(c);
    return c.child;
  });
  // 宿主夹具：token + 别家 Key + CDP
  const savedEnv: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries({
    OPC_LOCAL_TOKEN: 'tok-upgrade',
    OPC_CDP_ENDPOINT: 'http://127.0.0.1:9222',
    OPENAI_API_KEY: 'probe-openai-upgrade-1234567890',
  })) {
    savedEnv[k] = process.env[k];
    process.env[k] = v;
  }
  try {
    // 无令牌 → 拒绝且不 spawn
    const noToken = startUpgrade('pi', '1.6.1');
    ok('error' in noToken && /令牌/.test(noToken.error), '无令牌 → 拒绝带原因', 'error' in noToken ? noToken.error : '');
    eq(calls.length, 0, '无令牌零 spawn');

    // 令牌绑定 agentId：拿 pi 的令牌去 start opencode 必须拒
    const pv = previewUpgrade('pi', '1.6.1', '1.6.2');
    ok(!('error' in pv) && /^[0-9a-f]{48}$/.test(pv.confirmToken), 'preview 签发一次性令牌（48 hex）');
    ok(!('error' in pv) && pv.command === 'npm i -g @earendil-works/pi-coding-agent@1.6.2', '★ 命令钉到确切版本，不是 @latest');
    if ('error' in pv) throw new Error('preview failed');
    const wrongAgent = startUpgrade('opencode', '1.19.5', pv.confirmToken);
    ok('error' in wrongAgent && /不匹配/.test(wrongAgent.error), '令牌与 Agent 不匹配 → 拒绝', 'error' in wrongAgent ? wrongAgent.error : '');
    eq(calls.length, 0, '令牌不匹配零 spawn');

    // 一次性：同一令牌成功一次后，再用必须拒
    const pv2 = previewUpgrade('pi', '1.6.1', '1.6.2');
    if ('error' in pv2) throw new Error('preview2 failed');
    const okStart = startUpgrade('pi', '1.6.1', pv2.confirmToken);
    ok(!('error' in okStart) && okStart.started, '有效令牌 → 启动成功');
    eq(calls.length, 1, '成功路径 spawn 一次');
    eq(JSON.stringify(calls[0]?.args), JSON.stringify(['i', '-g', '@earendil-works/pi-coding-agent@1.6.2']), 'npm 参数钉到确切版本');
    const reuse = startUpgrade('pi', '1.6.1', pv2.confirmToken);
    ok('error' in reuse && /无效|已使用/.test(reuse.error), '★ 令牌一次性：重复使用被拒', 'error' in reuse ? reuse.error : '');
    eq(calls.length, 1, '重复使用零新增 spawn');
    stopUpgrade();

    // 令牌过期（注入时钟，不真等 2 分钟）
    const base = Date.now();
    __setUpgradeClockForTest(() => base);
    const pvExp = previewUpgrade('pi', '1.6.1', '1.6.2');
    if ('error' in pvExp) throw new Error('previewExp failed');
    __setUpgradeClockForTest(() => base + 10 * 60 * 1000);
    const expired = startUpgrade('pi', '1.6.1', pvExp.confirmToken);
    ok('error' in expired && /过期/.test(expired.error), '★ 令牌过期 → 拒绝', 'error' in expired ? expired.error : '');
    eq(calls.length, 1, '过期令牌零 spawn');
    __setUpgradeClockForTest(null);

    // 令牌与命令不符：预览按 1.x 选主包，start 时已装版本变成 2.x（选 alt 包）→ 命令不一致
    const pvMain = previewUpgrade('opencode', '1.19.5', '1.20.0');
    if ('error' in pvMain) throw new Error('previewMain failed');
    const mismatch = startUpgrade('opencode', '2.2.7', pvMain.confirmToken);
    ok('error' in mismatch && /不一致/.test(mismatch.error), '★ 令牌与重算命令不一致 → 拒绝', 'error' in mismatch ? mismatch.error : '');
    eq(calls.length, 1, '命令不一致零 spawn');

    // env 收口：注入的 spawner 收到的是净化后的 env
    ok(calls[0]?.env && !('OPC_LOCAL_TOKEN' in calls[0].env) && !('OPC_CDP_ENDPOINT' in calls[0].env),
      '★ 升级子进程 env 不含本机 token / CDP 端点');
    ok(calls[0]?.env && !('OPENAI_API_KEY' in calls[0].env),
      '★ 升级子进程 env 不含厂商 Key（npm lifecycle 脚本读不到）');
  } finally {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    resetRunner();
  }
}

// ================= [1c] 安装前缀 / 退出核对 / 超时 / 中止 =================
console.log('\n[1c] 安装前缀与探测对齐 / 退出核对 / 超时 / 中止');
{
  // 反推 npm 前缀：Windows 前缀根有 node_modules；无 node_modules 推不出 → null
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'opc-prefix-'));
  try {
    fs.mkdirSync(path.join(tmp, 'node_modules'));
    const fakeBin = path.join(tmp, 'pi.cmd');
    fs.writeFileSync(fakeBin, '');
    eq(inferNpmPrefix(fakeBin), tmp, '有 node_modules 的前缀根可反推');
    const other = path.join(tmp, 'other');
    fs.mkdirSync(other);
    const otherBin = path.join(other, 'pi.cmd');
    fs.writeFileSync(otherBin, '');
    eq(inferNpmPrefix(otherBin), null, '无 node_modules 的目录推不出前缀');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  ok(verifyUpgradeOutcome({ targetVersion: '1.12.0', afterVersion: '1.12.0' }).ok, '版本达到目标 → 成功');
  ok(!verifyUpgradeOutcome({ targetVersion: '1.12.0', afterVersion: '1.10.0' }).ok, '版本未变 → 失败');
  ok(verifyUpgradeOutcome({ targetVersion: '1.12.0', afterVersion: '1.12.1' }).ok, '超过目标 → 成功');
  ok(!verifyUpgradeOutcome({ targetVersion: '1.12.0', afterVersion: undefined }).ok, '无版本号 → 失败');

  // prefix 进命令原文与 spawn 参数（与探测到的 binaryPath 对齐）
  resetRunner();
  const pfx = 'C:\\Users\\demo\\hermes\\node';
  const pvP = previewUpgrade('pi', '1.10.0', '1.12.0', pfx);
  ok(
    'command' in pvP && pvP.command === `npm i -g --prefix ${pfx} @earendil-works/pi-coding-agent@1.12.0`,
    'preview 带 --prefix 命令原文',
    'command' in pvP ? pvP.command : ''
  );
  const pvNull = previewUpgrade('pi', '1.10.0', '1.12.0', null);
  ok('error' in pvNull && /npm 全局前缀/.test(pvNull.error), '推不出前缀 → 拒绝代跑', 'error' in pvNull ? pvNull.error : '');
  const calls2: string[][] = [];
  const kids2: FakeChild[] = [];
  __setUpgradeSpawnerForTest((_f, args) => {
    calls2.push(args);
    const c = makeFakeChild();
    kids2.push(c);
    return c.child;
  });
  if ('error' in pvP) throw new Error('prefix preview failed');
  const st = startUpgrade('pi', '1.10.0', pvP.confirmToken);
  ok(!('error' in st) && st.started, '带前缀启动成功');
  eq(
    JSON.stringify(calls2[0]),
    JSON.stringify(['i', '-g', '--prefix', pfx, '@earendil-works/pi-coding-agent@1.12.0']),
    'npm 参数含 --prefix'
  );
  stopUpgrade();

  // 超时：到点杀进程，退出钩子带 timedOut
  resetRunner();
  __setUpgradeTimeoutForTest(30);
  const metas: Array<{ id: string; code: number | null; meta: UpgradeExitMeta }> = [];
  setUpgradeExitHook((id, code, meta) => metas.push({ id, code, meta }));
  const kids3: FakeChild[] = [];
  __setUpgradeSpawnerForTest(() => {
    const c = makeFakeChild();
    kids3.push(c);
    return c.child;
  });
  const t1 = startWithToken('pi', '1.10.0', '1.12.0');
  ok(!('error' in t1) && t1.started, '超时用例启动');
  await new Promise(r => setTimeout(r, 80));
  ok(kids3[0].killCalls() > 0, '超时后调 kill');
  ok(getUpgradeState('pi').output.includes('升级超时'), '输出写明升级超时');
  kids3[0].exit(-1);
  await new Promise(r => setTimeout(r, 20));
  eq(metas.length, 1, '超时退出钩子触发一次');
  ok(metas[0]?.meta?.timedOut === true, '退出钩子带 timedOut 标记');

  // 用户中止：退出钩子带 cancelled（路由据此不写失败站内信）
  resetRunner();
  const metas2: Array<{ meta: UpgradeExitMeta }> = [];
  setUpgradeExitHook((_id, _code, meta) => metas2.push({ meta }));
  const kids4: FakeChild[] = [];
  __setUpgradeSpawnerForTest(() => {
    const c = makeFakeChild();
    kids4.push(c);
    return c.child;
  });
  const c1 = startWithToken('pi', '1.10.0', '1.12.0');
  ok(!('error' in c1) && c1.started, '中止用例启动');
  stopUpgrade('pi');
  kids4[0].exit(-1073741510);
  await new Promise(r => setTimeout(r, 20));
  ok(metas2[0]?.meta?.cancelled === true, '用户中止 → 退出钩子带 cancelled');
  setUpgradeExitHook(null);
  __resetUpgradeRunnerForTest();
}

// ================= [2] 真服务端路由守卫 =================
console.log('\n[2] 真服务端：upgrade-terminal 路由守卫（绝不真起 npm）');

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
  const dataDir = fs.mkdtempSync(path.join(process.cwd(), '.tmp', 'upgrd-server-'));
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
  ok(ready, '[2] 服务端起来了');
  if (ready) {
    const post = async (agentId: string) => {
      const r = await fetch(`${base}/api/agents/upgrade-terminal/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agentId }),
      });
      return { status: r.status, body: (await r.json().catch(() => ({}))) as { error?: string } };
    };
    const noSrc = await post('kimicli');
    ok(noSrc.status === 400 && /升级来源/.test(noSrc.body.error ?? ''), '[2] 无源 400 + 原因', noSrc.body.error);
    const vendor = await post('codex');
    ok(vendor.status === 400 && /发版/.test(vendor.body.error ?? ''), '[2] vendor 400 + 原因', vendor.body.error);
    // 刻意不 POST 脚本安装条目（qoder）：该守卫在单元段已注入式覆盖；真服务端
    // 段无法注入 spawner，一旦该守卫回归这里会在真机上起 npm——构造上禁止。
    const bad = await fetch(`${base}/api/agents/upgrade-terminal/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: '../evil' }),
    });
    ok(bad.status === 400 || bad.status === 404, '[2] 路径穿越 id 被拒');
    const missing = await post('no-such-agent');
    eq(missing.status, 404, '[2] 不存在的 Agent 404');
    // 有效可升级条目但不带确认令牌 → 400 且不执行（服务端确认校验）
    const noToken = await post('pi');
    ok(noToken.status === 400 && /令牌/.test(noToken.body.error ?? ''), '[2] 无确认令牌 400 + 原因', noToken.body.error);
    const pvVendor = await fetch(`${base}/api/agents/upgrade-terminal/preview?agentId=codex`);
    ok(pvVendor.status === 400 && /发版/.test(((await pvVendor.json().catch(() => ({}))) as { error?: string }).error ?? ''),
      '[2] preview 同源守卫（vendor 400 + 原因）');
    const state = (await (await fetch(`${base}/api/agents/upgrade-terminal/state`)).json()) as {
      running: boolean;
      agentId: string | null;
      command: string | null;
      output: string;
    };
    ok(
      typeof state.running === 'boolean' && state.agentId === null && state.command === null && typeof state.output === 'string',
      '[2] state 端点形状完整（守卫全部拒绝后仍是空闲态）',
      JSON.stringify(state)
    );
    eq(state.running, false, '[2] 全程没有真起 npm（守卫都拒了）');
  } else {
    ok(false, '[2] 服务端 90s 未就绪', log.slice(-800));
  }
  killTree(child);
  try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* 占用忽略 */ }
}

__resetUpgradeRunnerForTest();

if (failures.length) {
  console.error(`\n[upgrade] ✗ ${failures.length}/${total} 失败`);
  for (const f of failures) console.error('  - ' + f);
  process.exit(1);
}
console.log(`\n[upgrade] ✓ ${total}/${total} 全部通过`);
