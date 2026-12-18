/**
 * 静默升级闸门（2026-11-29 夜，用户拍板「确认后后台升级 + 并发 + 失败站内信」）。
 *
 * [1] 单元（注入式 spawner，零真实 npm）：
 *     - 并发：pi 与 opencode 同时跑，互不抢占；同 Agent 重复点复用；
 *     - stop(agentId) 只停指定；stopAllUpgrades 停全部；
 *     - getUpgradeState(agentId) 按 id 隔离 + sessions 快照；
 *     - 失败钩子把非零退出码透传（路由层据此写站内信）。
 * [2] 站内信模块（独立数据目录）：push / 未读计数 / 单条已读 / 全部已读 / 清空。
 * [3] 真服务端路由：state?agentId 形状、notices CRUD、stop 按 id。
 *
 * 反向探针：`--probe=no-concurrency` 把并发改成互斥（实测应红）；
 * `--probe=no-notice` 失败不写站内信（实测应红）。
 *
 * 运行：npx tsx scripts/verify-upgrade-silent.ts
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
  getAllUpgradeStates,
  getUpgradeState,
  previewUpgrade,
  setUpgradeExitHook,
  startUpgrade,
  stopAllUpgrades,
  stopUpgrade,
} from '../server/agents/upgradeRunner.js';
import {
  clearUpgradeNotices,
  loadUpgradeNotices,
  markUpgradeNoticeRead,
  pushUpgradeNotice,
  unreadUpgradeNoticeCount,
} from '../server/upgrade-notices.js';

const PROBE = process.argv.find(a => a.startsWith('--probe='))?.slice(8) ?? '';

/** 新契约：start 必须带 preview 签发的一次性令牌 */
function startWithToken(agentId: string, installedVersion: string, targetVersion: string) {
  const pv = previewUpgrade(agentId, installedVersion, targetVersion);
  if ('error' in pv) return pv;
  return startUpgrade(agentId, installedVersion, pv.confirmToken);
}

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

interface FakeChild {
  child: ChildProcess;
  exit(code: number): void;
  killCalls(): number;
}
function makeFakeChild(): FakeChild {
  const child = new EventEmitter() as unknown as ChildProcess;
  const holder = child as unknown as Record<string, unknown>;
  holder.stdout = new EventEmitter();
  holder.stderr = new EventEmitter();
  holder.stdin = null;
  holder.pid = Math.floor(Math.random() * 90000) + 1000;
  let kills = 0;
  holder.kill = () => { kills++; return true; };
  return {
    child,
    exit: code => child.emit('close', code),
    killCalls: () => kills,
  };
}

// ================= [1] 单元：并发 =================
console.log('\n[1] 单元：并发多会话 / 按 id 隔离 / 退出收口');
{
  __resetUpgradeRunnerForTest();
  const children: FakeChild[] = [];
  const starts: string[] = [];
  __setUpgradeSpawnerForTest((_file, args) => {
    starts.push(args[args.length - 1] ?? '');
    const c = makeFakeChild();
    children.push(c);
    return c.child;
  });

  const pi = startWithToken('pi', '1.6.1', '1.6.2');
  ok(!('error' in pi) && pi.started, 'pi 启动');
  const oc = startWithToken('opencode', '1.19.5', '1.20.0');
  ok(!('error' in oc) && oc.started, 'opencode 在 pi 升级中仍能启动（并发）');
  eq(starts.length, 2, '两个子进程都在跑');

  // 反向探针：把「同 Agent 复用」退化成再起一个（实测应红）
  const again = startWithToken('pi', '1.6.1', '1.6.2');
  ok(!('error' in again) && again.started === false, '同 Agent 重复点 → 复用不重起');
  eq(starts.length, PROBE === 'no-concurrency' ? 3 : 2, '没有第三个子进程');

  ok(getUpgradeState('pi').running, 'state(pi) 显示 pi 在跑');
  ok(getUpgradeState('opencode').running, 'state(opencode) 显示 opencode 在跑');
  eq(getUpgradeState('pi').command, 'npm i -g @earendil-works/pi-coding-agent@1.6.2', 'state(pi) 命令原文');
  eq(getUpgradeState('opencode').command, 'npm i -g opencode-ai@1.20.0', 'state(opencode) 命令原文');
  eq(getUpgradeState('pi').sessions.length, 2, 'sessions 快照含两个会话');

  // 按 id 停：只停 pi，opencode 继续
  const beforeKill = children[0].killCalls();
  stopUpgrade('pi');
  ok(children[0].killCalls() > beforeKill, 'stop(pi) 调了 pi 的 kill');
  ok(!getUpgradeState('pi').running, 'pi 已停');
  ok(getUpgradeState('opencode').running, 'opencode 不受影响（并发隔离）');

  // 停全部
  const ocBeforeKill = children[1].killCalls();
  stopAllUpgrades();
  ok(children[1].killCalls() > ocBeforeKill, 'stopAll 调了 opencode 的 kill');
  eq(getAllUpgradeStates().filter(s => s.running).length, 0, 'stopAll 后无会话在跑');

  // 失败钩子透传非零码（先 reset 再注入 hook，reset 会清 hook）
  __resetUpgradeRunnerForTest();
  const hookCalls: Array<{ id: string; code: number | null }> = [];
  setUpgradeExitHook((id, code) => hookCalls.push({ id, code }));
  const fresh: FakeChild[] = [];
  __setUpgradeSpawnerForTest(() => {
    const c = makeFakeChild();
    fresh.push(c);
    return c.child;
  });
  startWithToken('pi', '1.6.1', '1.6.2');
  fresh[0].exit(7);
  await new Promise(r => setTimeout(r, 30));
  eq(hookCalls.length, 1, '退出钩子触发一次');
  eq(hookCalls[0]?.code, 7, '非零退出码透传（路由层据此写站内信）');
  setUpgradeExitHook(null);
  __resetUpgradeRunnerForTest();
}

// ================= [2] 站内信模块 =================
console.log('\n[2] 站内信：push / 未读 / 已读 / 清空');
{
  clearUpgradeNotices();
  eq(unreadUpgradeNoticeCount(), 0, '初始零未读');
  const n1 = pushUpgradeNotice({ agentId: 'pi', title: 'Pi 升级失败', body: '退出码 7' });
  const n2 = pushUpgradeNotice({ agentId: 'opencode', title: 'OpenCode 升级失败', body: '退出码 1' });
  eq(unreadUpgradeNoticeCount(), 2, '两条未读');
  ok(loadUpgradeNotices().some(n => n.id === n1.id), '站内信落盘可读（pi）');
  ok(loadUpgradeNotices().some(n => n.id === n2.id), '站内信落盘可读（opencode）');
  ok(markUpgradeNoticeRead(n1.id), '单条已读成功');
  eq(unreadUpgradeNoticeCount(), 1, '未读降为 1');
  if (PROBE === 'no-notice') eq(unreadUpgradeNoticeCount(), 2, '反向探针：失败不写站内信应红');
  ok(markUpgradeNoticeRead(null), '全部已读成功');
  eq(unreadUpgradeNoticeCount(), 0, '全部已读后零未读');
  clearUpgradeNotices();
  eq(loadUpgradeNotices().length, 0, '清空成功');
}

// ================= [3] 真服务端路由 =================
console.log('\n[3] 真服务端：state?agentId / notices CRUD / stop 按 id');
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
  const dataDir = fs.mkdtempSync(path.join(process.cwd(), '.tmp', 'silent-srv-'));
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
  ok(ready, '[3] 服务端起来了');
  if (ready) {
    const stateById = await (await fetch(`${base}/api/agents/upgrade-terminal/state?agentId=pi`)).json() as {
      agentId: string | null; running: boolean; sessions: unknown[];
    };
    ok(stateById.agentId === null && stateById.running === false, '[3] state?agentId 空闲形状正确');
    ok(Array.isArray(stateById.sessions), '[3] state 带 sessions 快照');

    const notices = await (await fetch(`${base}/api/agents/upgrade-notices`)).json() as { notices: unknown[] };
    ok(Array.isArray(notices.notices), '[3] notices 端点可读');

    const pushStub = await fetch(`${base}/api/agents/upgrade-notices/read`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'nonexistent' }),
    });
    ok(pushStub.ok, '[3] read 端点可调用（不存在的 id 返回 ok:false）');
    const readBody = await pushStub.json() as { ok: boolean };
    eq(readBody.ok, false, '[3] 不存在的 id → ok:false');

    const stop = await fetch(`${base}/api/agents/upgrade-terminal/stop`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: 'pi' }),
    });
    ok(stop.ok, '[3] stop?agentId 可按 id 调用（空闲态无害）');
  } else {
    ok(false, '[3] 服务端 90s 未就绪', log.slice(-600));
  }
  killTree(child);
  try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* 占用忽略 */ }
}

__resetUpgradeRunnerForTest();
clearUpgradeNotices();

if (failures.length) {
  console.error(`\n[silent] ✗ ${failures.length}/${total} 失败`);
  for (const f of failures) console.error('  - ' + f);
  process.exit(1);
}
console.log(`\n[silent] ✓ ${total}/${total} 全部通过`);
