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
import path from 'node:path';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import {
  __resetUpgradeRunnerForTest,
  __setUpgradeSpawnerForTest,
  getUpgradeState,
  previewUpgrade,
  setUpgradeExitHook,
  startUpgrade,
  stopUpgrade,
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

// ================= [1] 单元（注入式） =================
console.log('\n[1] 单元：守卫 / 命令拼装 / 单会话 / 输出 / 退出钩子 / 中止');
{
  // 注入必须在任何守卫测试**之前**：守卫回归时宁可断言红，绝不在真机上起 npm
  resetRunner();
  let spawnCalls: Array<{ file: string; args: string[] }> = [];
  const children: FakeChild[] = [];
  __setUpgradeSpawnerForTest((file, args) => {
    spawnCalls.push({ file, args });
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

  const pi = startUpgrade('pi', '1.6.1');
  ok(!('error' in pi) && pi.started, 'pi 可启动');
  eq(pi && !('error' in pi) ? pi.command : '', 'npm i -g @earendil-works/pi-coding-agent@latest', 'pi 命令原文（主包）');
  eq(spawnCalls[0]?.file, 'npm.cmd', 'Windows 用 npm.cmd（win32 实测环境）');
  eq(JSON.stringify(spawnCalls[0]?.args), JSON.stringify(['i', '-g', '@earendil-works/pi-coding-agent@latest']), 'npm 参数逐字');

  // preview：确认区的命令原文契约（不拉进程）
  stopUpgrade();
  const spawnCountBeforePreview = spawnCalls.length;
  const pv = previewUpgrade('pi', '1.6.1');
  ok('command' in pv && pv.command === 'npm i -g @earendil-works/pi-coding-agent@latest', 'preview 给命令原文', 'command' in pv ? pv.command : '');
  eq(spawnCalls.length, spawnCountBeforePreview, 'preview 零 spawn');
  const pvVendor = previewUpgrade('codex');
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
  const oc2 = startUpgrade('opencode', '2.2.7');
  eq(oc2 && !('error' in oc2) ? oc2.command : '', 'npm i -g @opencode/cli@latest', '已装 2.x 升级 alt 包');
  stopUpgrade();
  const oc1 = startUpgrade('opencode', '1.19.5');
  eq(oc1 && !('error' in oc1) ? oc1.command : '', 'npm i -g opencode-ai@latest', '已装 1.x 升级主包');
  stopUpgrade();

  // claude：升级对象是 SDK 本体（updateSource.pkg），不是 CLI 伴生件
  const claude = startUpgrade('claude', '0.3.316');
  eq(claude && !('error' in claude) ? claude.command : '', 'npm i -g @anthropic-ai/claude-agent-sdk@latest', 'claude 升级 SDK 本体');
  stopUpgrade();

  // 单会话 + 输出 + 退出钩子
  resetRunner();
  spawnCalls = [];
  children.length = 0;
  const hookCalls: Array<{ id: string; code: number | null }> = [];
  setUpgradeExitHook((id, code) => hookCalls.push({ id, code }));
  __setUpgradeSpawnerForTest((file, args) => {
    spawnCalls.push({ file, args });
    const c = makeFakeChild();
    children.push(c);
    return c.child;
  });

  const first = startUpgrade('pi', '1.6.1');
  ok(!('error' in first) && first.started, '首启成功');
  eq(getUpgradeState().running, true, '会话进入 running');
  children[0].emitOut('added 1 package in 12s');
  ok(getUpgradeState().output.includes('added 1 package'), '输出尾巴捕获 stdout');
  const again = startUpgrade('pi', '1.6.1');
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
  const second = startUpgrade('pi', '1.6.1');
  ok(!('error' in second) && second.started, '退出后可再次启动');
  children[1].exit(1);
  await new Promise(r => setTimeout(r, 50));
  eq(hookCalls[1]?.code, 1, '非零退出码透传钩子');

  // 中止
  const third = startUpgrade('pi', '1.6.1');
  ok(!('error' in third) && third.started, '三启成功');
  const beforeKill = children[2].killCalls();
  stopUpgrade();
  ok(children[2].killCalls() > beforeKill, 'stop 调 kill');
  eq(getUpgradeState().running, false, 'stop 后 running=false');
  setUpgradeExitHook(null);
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
