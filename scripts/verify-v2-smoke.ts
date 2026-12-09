/**
 * V2 真机前预检：把真机验收里「可自动观测」的两块先跑掉。
 *
 * 真机验收清单（E:\aiapp\opc\真机验收执行清单-20261209.html）里，V8 与 V4
 * 有一部分不需要真 Agent/凭据也能验——那就是基础设施层的两个承诺：
 *   · V8：点停止后 5 秒内，Agent 的**整棵进程树**都清理干净（不是只杀父）；
 *   · V4：连接断开后任务照跑，用 after=N 重连拿到完整且不重复的历史。
 *
 * 真机仍要验「真 Agent 接进来行为一致」；本脚本只保证「底座没坏」，
 * 免得真机跑一半发现是基础设施的问题，浪费 60 分钟长任务的时间窗。
 *
 * 全部用真子进程 + 假 HTTP 服务 + :memory: 库，不碰用户 data/、不发真模型请求。
 *
 * 用法：`npx tsx scripts/verify-v2-smoke.ts [--only=tree|reconnect|probe]`
 * 判据：末行 `V2-SMOKE EXIT=0`。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import type { AgentEvent } from '../server/agents/types.js';
import { RunStore } from '../server/engine/run-store.js';
import { RunService } from '../server/engine/service.js';
import { supervise } from '../server/engine/supervisor.js';
import { killProcessTree } from '../server/agents/probe.js';
import type { AgentPort, OpenContext, PortSession, PromptBlock } from '../server/engine/types.js';

let pass = 0;
const failures: string[] = [];
function say(label: string, ok: boolean, detail?: string): void {
  if (ok) pass += 1;
  else failures.push(label + (detail ? ` — ${detail}` : ''));
  console.log(`  ${ok ? '✓' : '✗'} ${label}${detail ? ' — ' + detail : ''}`);
}

const ONLY = (process.argv.find(a => a.startsWith('--only=')) ?? '').slice('--only='.length);
const want = (s: string): boolean => !ONLY || ONLY === s;

// 闸门绝不读写用户真实的 data/chat.db
process.env.OPC_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'opc-v2smoke-'));

const settle = async (rounds = 2): Promise<void> => {
  for (let i = 0; i < rounds; i += 1) await new Promise<void>(r => setImmediate(r));
};
const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

/** PID 是否还活着（signal 0 不发实际信号，只探测） */
function pidAlive(pid: number | undefined): boolean {
  if (!pid || !Number.isInteger(pid)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** 轮询等进程消失，返回是否在给定时限内死透 */
async function waitGone(pid: number | undefined, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!pidAlive(pid)) return true;
    await sleep(100);
  }
  return !pidAlive(pid);
}

// ════════════════════════════════════════════════════════════════════════════
// [1] V8：停止后整棵进程树清理干净
// ════════════════════════════════════════════════════════════════════════════

/**
 * 一个会 spawn 真子进程树的端口。send() 逐行把 stdout 翻成 text 事件；
 * cancel() 走真实 killProcessTree —— 与 CliPort 的清理握手同一条路径。
 */
class TreePort implements AgentPort {
  readonly agentId = 'fake-tree';
  private child: ChildProcessWithoutNullStreams | null = null;
  cancels = 0;

  capabilities() {
    return { loadSession: false, images: false, resources: false, appendSystemPrompt: false, approval: 'none' as const, mcp: false };
  }

  async open(): Promise<PortSession> {
    const self = this;
    return {
      async *send(_input: PromptBlock[], signal: AbortSignal): AsyncIterable<AgentEvent> {
        const dir = process.env.V2SMOKE_TREE_DIR!;
        const fake = path.resolve(process.cwd(), 'scripts/fixtures/fake-tree-agent.mjs');
        const c = spawn(process.execPath, [fake], {
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
          env: { ...process.env, FAKE_TREE_DIR: dir },
        });
        self.child = c;
        c.stdout?.setEncoding('utf8');
        const q: AgentEvent[] = [];
        let resolve: (() => void) | null = null;
        const push = (ev: AgentEvent): void => {
          q.push(ev);
          resolve?.();
          resolve = null;
        };
        c.stdout?.on('data', (chunk: string) => {
          for (const line of chunk.split('\n')) {
            if (!line.trim()) continue;
            try {
              push(JSON.parse(line) as AgentEvent);
            } catch {
              /* 忽略非事件行 */
            }
          }
        });
        const onAbort = (): void => push({ type: 'note', text: 'aborted', level: 'warn' });
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
        try {
          for (;;) {
            while (q.length) yield q.shift()!;
            if (signal.aborted) return;
            await new Promise<void>(r => { resolve = r; });
          }
        } finally {
          signal.removeEventListener('abort', onAbort);
        }
      },
      respondPermission: () => false,
      async cancel(): Promise<void> {
        self.cancels += 1;
        killProcessTree(self.child?.pid);
      },
      resumeToken: () => null,
      async close(): Promise<void> {
        killProcessTree(self.child?.pid);
      },
    };
  }
}

async function sectionTree(): Promise<void> {
  console.log('\n[1] V8：停止后 5 秒内整棵进程树清理干净');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opc-v2-tree-'));
  process.env.V2SMOKE_TREE_DIR = dir;
  const pidFile = path.join(dir, 'pids.json');

  const db = new DatabaseSync(':memory:');
  const store = new RunStore(db);
  const port = new TreePort();
  const open: OpenContext = { sessionId: 's-tree', cwd: process.cwd() };
  const started = supervise(
    port,
    open,
    [{ type: 'text', text: 'go' }],
    {
      onEvent: ev => {
        if (ev.type === 'text') {
          // 等到假 agent 把 PID 写出来才知道该杀谁
        }
      },
    },
    { idleMs: 10 * 60_000 }
  );

  // 等 PID 文件出现（父进程已 spawn 孙进程）
  let pids: { parent: number; grandchild: number } | null = null;
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline && !pids) {
    if (fs.existsSync(pidFile)) {
      try {
        pids = JSON.parse(fs.readFileSync(pidFile, 'utf8')) as typeof pids;
      } catch {
        /* 还没写完 */
      }
    }
    if (!pids) await sleep(100);
  }
  say('假 agent 已启动并 spawn 孙进程', !!pids && pidAlive(pids.parent) && pidAlive(pids.grandchild),
    pids ? `parent=${pids.parent} grandchild=${pids.grandchild}` : 'no pids.json');
  if (!pids) {
    started.cancel();
    return;
  }

  const t0 = Date.now();
  started.cancel();
  const outcome = await Promise.race([
    started.done,
    sleep(8_000).then(() => null),
  ]);
  const elapsed = Date.now() - t0;
  say('取消后 run 进入 cancelled', outcome?.state === 'cancelled', `${outcome?.state}/${outcome?.errorClass ?? '-'}`);
  say('supervisor 调到了端口 cancel', port.cancels >= 1, `cancels=${port.cancels}`);
  say('停止在 5 秒内收口', elapsed <= 5_000, `elapsed=${elapsed}ms`);

  const parentGone = await waitGone(pids.parent, 5_000);
  const grandGone = await waitGone(pids.grandchild, 5_000);
  say('父进程已死', parentGone, `pid=${pids.parent}`);
  say('孙进程也已死（进程树清理，不是只杀父）', grandGone, `pid=${pids.grandchild}`);
  void store;
}

// ════════════════════════════════════════════════════════════════════════════
// [2] V4：断开后用 after=N 重连，历史完整不重复
// ════════════════════════════════════════════════════════════════════════════

/** 可控端口：一条条吐事件，由测试驱动节奏（模拟长任务） */
class PacedPort implements AgentPort {
  readonly agentId = 'paced';
  private emit: ((ev: AgentEvent) => void) | null = null;
  private finished = false;
  capabilities() {
    return { loadSession: false, images: false, resources: false, appendSystemPrompt: false, approval: 'none' as const, mcp: false };
  }
  push(ev: AgentEvent): void { this.emit?.(ev); }
  finish(): void { this.finished = true; this.emit?.({ type: 'done' }); }
  async open(): Promise<PortSession> {
    const self = this;
    return {
      async *send(): AsyncIterable<AgentEvent> {
        const q: AgentEvent[] = [];
        let wake: (() => void) | null = null;
        self.emit = ev => { q.push(ev); wake?.(); wake = null; };
        for (;;) {
          while (q.length) yield q.shift()!;
          if (self.finished) return;
          await new Promise<void>(r => { wake = r; });
        }
      },
      respondPermission: () => false,
      async cancel(): Promise<void> { self.finish(); },
      resumeToken: () => null,
      async close(): Promise<void> {},
    };
  }
}

async function sectionReconnect(): Promise<void> {
  console.log('\n[2] V4：断线重连后历史完整、不重复');
  const db = new DatabaseSync(':memory:');
  const store = new RunStore(db);
  const service = new RunService(store, { idleMs: 10 * 60_000 });
  const port = new PacedPort();
  const started = service.start({
    sessionId: 's-reconnect',
    agentId: 'paced',
    port,
    open: { sessionId: 's-reconnect', cwd: process.cwd() },
    input: [{ type: 'text', text: 'go' }],
  });
  await settle();

  // 断线前产出 A/B/C 三条（seq 应为 1/2/3）
  port.push({ type: 'text', content: 'A' });
  port.push({ type: 'text', content: 'B' });
  port.push({ type: 'text', content: 'C' });
  await settle();
  const afterFirst = store.eventsAfter(started.runId, 0);
  say('断线前的三条都落库', afterFirst.length >= 3, `n=${afterFirst.length}`);
  const lastSeqBeforeDisconnect = afterFirst[afterFirst.length - 1]?.seq ?? 0;

  // 模拟断线：前端带着「已收到 seq=2」接回来，只应补 seq>2 的（即 C），
  // 不能把 A/B 再发一遍——重复帧会让正文翻倍（老 runHub 踩过这个坑）。
  const replayed: number[] = [];
  const texts: string[] = [];
  const unsubscribe = service.subscribe(started.runId, 2, msg => {
    if (msg.kind === 'event') {
      replayed.push(msg.seq);
      if (msg.event.type === 'text') texts.push(msg.event.content);
    }
  });
  say('重连回放只给 after=N 之后的事件', replayed.every(s => s > 2), `seqs=${replayed.join(',')}`);
  say('重连补齐了断点后的 C，没有重发 A/B',
    texts.includes('C') && !texts.includes('A') && !texts.includes('B'), `texts=${texts.join(',')}`);
  unsubscribe();

  // 断线期间继续产出，任务不中止
  port.push({ type: 'text', content: 'D' });
  await settle();
  say('退订后任务仍在跑（断开不中止）', service.isLive(started.runId));
  const afterDisconnect = store.eventsAfter(started.runId, lastSeqBeforeDisconnect);
  say('断线期间的事件照常落库', afterDisconnect.some(e => e.event.type === 'text' && e.event.content === 'D'));

  // 再重连一次：从 D 之前接回，断言不重复
  const second: number[] = [];
  const unsub2 = service.subscribe(started.runId, lastSeqBeforeDisconnect, msg => {
    if (msg.kind === 'event') second.push(msg.seq);
  });
  say('二次重连 seq 严格递增（无重复帧）',
    second.every((s, i) => i === 0 || s > second[i - 1]), `seqs=${second.join(',')}`);
  unsub2();

  port.finish();
  const outcome = await Promise.race([started.done, sleep(5_000).then(() => null)]);
  say('任务最终正常完成', outcome?.state === 'completed', `${outcome?.state}`);
}

// ════════════════════════════════════════════════════════════════════════════
// [3] 反向探针：真退版本
// ════════════════════════════════════════════════════════════════════════════

function sectionProbe(): void {
  console.log('\n[3] 反向探针：去掉 supervisor 的端口取消 → [1] 必须判红');
  const supPath = path.resolve(process.cwd(), 'server/engine/supervisor.ts');
  const original = fs.readFileSync(supPath, 'utf8');
  const anchor = 'await s.cancel();';
  if (!original.includes(anchor)) {
    say('探针锚点存在（supervisor 改动后本段必须同步更新）', false, anchor);
    return;
  }
  const mutated = original.replace(anchor, '// [probe] 端口取消被退化');
  let restored = false;
  const restore = (): void => {
    if (restored) return;
    fs.writeFileSync(supPath, original, 'utf8');
    restored = fs.readFileSync(supPath, 'utf8') === original;
  };
  process.once('exit', restore);
  try {
    fs.writeFileSync(supPath, mutated, 'utf8');
    const child = spawnSync(process.execPath, ['--import', 'tsx', fileURLToPath(import.meta.url), '--only=tree'], {
      cwd: process.cwd(),
      encoding: 'utf8',
      timeout: 60_000,
      env: { ...process.env, OPC_V2SMOKE_PROBE_CHILD: '1' },
    });
    const out = `${child.stdout ?? ''}${child.stderr ?? ''}`;
    say('探针有效：不调端口 cancel 后 [1] 真变红',
      child.status !== 0 && /✗ supervisor 调到了端口 cancel/.test(out), `exit=${child.status}`);
    say('探针只在目标处退化（不是整段跑不起来）',
      /假 agent 已启动并 spawn 孙进程/.test(out), out.slice(0, 80).replace(/\n/g, ' '));
  } finally {
    restore();
    process.removeListener('exit', restore);
  }
  say('supervisor.ts 已逐字节还原', restored);
}

async function main(): Promise<void> {
  console.log('=== V2 真机前预检（真子进程 + 假服务 + :memory:）===');
  if (want('tree')) await sectionTree();
  if (want('reconnect')) await sectionReconnect();
  if (want('probe')) sectionProbe();
  console.log('');
  if (failures.length) {
    console.log(`✗ ${failures.length} 项失败：`);
    for (const f of failures) console.log(`   · ${f}`);
    console.log(`V2-SMOKE EXIT=1（通过 ${pass}，失败 ${failures.length}）`);
    process.exitCode = 1;
    return;
  }
  console.log(`✓ 全部通过（${pass} 项）`);
  console.log('V2-SMOKE EXIT=0');
}

void main();
