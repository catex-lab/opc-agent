/**
 * R-02 验证：排队中的一棒被停止后不得再启动（并发闸门可取消 + turn-runner 接线）。
 *
 * ## 为什么值得单独一个闸门
 *
 * 群聊广播 6 人、并发上限 3 时点「停止」：原先信号量（`waiters: Array<() => void>`）
 * 不认 AbortSignal，排队成员拿到名额后照常起进程、跑完整轮、落库，最终状态却被
 * 记成 `aborted` —— 用户以为停了，额度实际还在烧。三层都要打：
 *
 *   [1] 纯函数：`createConcurrencyGate` 的取消/名额/监听语义（确定性、不碰服务）；
 *   [2] 行为：信号已中止时 `createTurnRunner().runAgent()` 立刻返回 aborted，
 *       不建 run、不占 activeRuns（零副作用，不进 runAgentImpl）；
 *   [3] 源码契约：`turn-runner.ts` 的接线锚点（剥注释 + 锚行首/位置顺序），
 *       防止有人把闸门改回不可取消、或把起跑前复查删掉。
 *
 * ## 反向探针（人工执行，见文件末尾注释）
 *
 * 把 `turn-runner.ts` 里 `runAgent` 的 `gate.acquire(deps.signal)` 改回不传
 * signal / 或去掉 runAgentImpl 顶部早退 → [2][3] 必须变红。
 *
 * 运行：npx tsx scripts/verify-turn-runner-abort.ts
 */
// 必须先于所有 server/** import：把 OPC_DATA_DIR 指向临时目录，绝不触碰真实 data/
import './lib/temp-data-dir.js';
import fs from 'node:fs';
import path from 'node:path';
import { createConcurrencyGate } from '../server/concurrency-gate.js';
import { createTurnRunner } from '../server/turn-runner.js';

const ROOT = process.cwd();
const failures: string[] = [];
let total = 0;

function ok(cond: boolean, label: string, detail?: string) {
  total++;
  if (!cond) failures.push(detail ? `${label} —— ${detail}` : label);
}
function eq<T>(actual: T, expected: T, label: string) {
  total++;
  if (!Object.is(actual, expected)) {
    failures.push(`${label}\n      实际: ${JSON.stringify(actual)}\n      期望: ${JSON.stringify(expected)}`);
  }
}

/** 剥注释 + 锚行首（防注释里提到函数名造成假绿） */
function code(rel: string): string {
  const raw = fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');
  const out: string[] = [];
  let inBlock = false;
  for (const line of raw.split('\n')) {
    const t = line.trim();
    if (inBlock) {
      if (t.includes('*/')) inBlock = false;
      out.push('');
      continue;
    }
    if (t.startsWith('/*')) {
      if (!t.includes('*/')) inBlock = true;
      out.push('');
      continue;
    }
    if (t.startsWith('//')) {
      out.push('');
      continue;
    }
    out.push(line);
  }
  return out.join('\n');
}

const tick = () => new Promise(r => setTimeout(r, 0));

// ── [1] 纯函数：并发闸门的取消语义 ──────────────────────────────────
{
  // 1-1 上限 3：前 3 个直接拿名额，第 4 个进入排队
  const gate = createConcurrencyGate(3);
  const first = await Promise.all([gate.acquire(), gate.acquire(), gate.acquire()]);
  eq(first.every(Boolean), true, '闸门：前 3 个应直接拿到名额');
  eq(gate.activeCount(), 3, '闸门：占满后 active=3');
  eq(gate.pendingCount(), 0, '闸门：没人排队时 pending=0');

  let fourth: boolean | undefined;
  const ac4 = new AbortController();
  const p4 = gate.acquire(ac4.signal).then(v => { fourth = v; return v; });
  eq(gate.pendingCount(), 1, '闸门：第 4 个应进入排队');

  // 1-2 排队期间 abort：立刻 resolve(false)、不占名额、队列清空
  ac4.abort();
  const r4 = await p4;
  eq(r4, false, '闸门：排队中被取消应返回 false');
  eq(fourth, false, '闸门：取消后 promise 已落定');
  eq(gate.pendingCount(), 0, '闸门：取消后从队列摘除（pending=0）');
  eq(gate.activeCount(), 3, '闸门：取消的等待者不占名额（active 仍为 3）');

  // 1-3 释放一个名额：不会唤醒已取消者；下一个有效等待者拿到名额
  let fifth: boolean | undefined;
  const p5 = gate.acquire().then(v => { fifth = v; return v; });
  eq(gate.pendingCount(), 1, '闸门：第 5 个排队');
  gate.release();
  eq(await p5, true, '闸门：释放后下一个有效等待者拿到名额');
  eq(fifth, true, '闸门：等待者被唤醒为 true');
  eq(gate.activeCount(), 3, '闸门：名额守恒（释放 1 + 授予 1 = 3）');
  eq(gate.pendingCount(), 0, '闸门：队列已清空');

  // 1-4 已中止的信号直接拒绝，且不占名额
  const acDead = new AbortController();
  acDead.abort();
  eq(await gate.acquire(acDead.signal), false, '闸门：已中止的信号直接返回 false');
  eq(gate.activeCount(), 3, '闸门：已中止的申请不占名额');

  // 1-5 多余 release 不把 active 打成负数
  for (let i = 0; i < 5; i++) gate.release();
  eq(gate.activeCount(), 0, '闸门：多余 release 不会让 active 变负');

  // 1-6 不限并发：不排队，只看信号
  const free = createConcurrencyGate(0);
  eq(await free.acquire(), true, '闸门(不限)：未中止返回 true');
  eq(await free.acquire(acDead.signal), false, '闸门(不限)：已中止仍返回 false');
  eq(free.activeCount(), 0, '闸门(不限)：不记账');
}

// ── [1b] 取消的等待者不会被下一次 release 误唤醒 ─────────────────────
{
  const gate = createConcurrencyGate(1);
  eq(await gate.acquire(), true, '闸门顺序：占满 1 个名额');
  const acA = new AbortController();
  const acB = new AbortController();
  const pa = gate.acquire(acA.signal);
  const pb = gate.acquire(acB.signal);
  eq(gate.pendingCount(), 2, '闸门顺序：两个排队');
  acA.abort();
  eq(await pa, false, '闸门顺序：先排队的 A 被取消');
  eq(gate.pendingCount(), 1, '闸门顺序：队列只剩 B');
  gate.release();
  eq(await pb, true, '闸门顺序：释放名额应直接授予 B（跳过已取消的 A）');
  eq(gate.activeCount(), 1, '闸门顺序：名额守恒');
  eq(gate.pendingCount(), 0, '闸门顺序：队列清空');
}

// ── [2] 行为：信号已中止时 turn-runner 立即返回 aborted，零副作用 ────
{
  const ac = new AbortController();
  ac.abort();
  const runner = createTurnRunner({
    session: { id: 'r02-abort-test-session' },
    signal: ac.signal,
    maxConcurrency: 1,
    emitBlocks: () => {},
  });
  const res = await runner.runAgent('any-agent', 'hello', 'broadcast');
  eq(res.status, 'aborted', '行为：已中止信号下 runAgent 直接返回 aborted');
  eq(res.error, '已停止', '行为：aborted 带可读原因「已停止」');
  eq(res.text, '', '行为：aborted 不产生任何正文');
  eq(runner.activeRuns.size, 0, '行为：不得创建 run（activeRuns 为空）');
}

// ── [3] 源码契约：turn-runner 的接线锚点 ─────────────────────────────
{
  const src = code('server/turn-runner.ts');

  ok(/createConcurrencyGate\(deps\.maxConcurrency\)/.test(src), '契约：并发闸门按 maxConcurrency 创建');
  ok(!/\bacquireSlot\b/.test(src) && !/\breleaseSlot\b/.test(src), '契约：旧的不可取消 acquireSlot/releaseSlot 已移除');
  ok(
    /const granted = await gate\.acquire\(deps\.signal\)/.test(src),
    '契约：runAgent 用 deps.signal 申请名额（可取消）'
  );
  ok(
    /if \(!granted\) \{\s*\n\s*return \{ text: '', error: '已停止', status: 'aborted' \};/.test(src),
    '契约：未拿到名额（被取消）直接返回 aborted，不起进程'
  );

  // 起跑前复查必须在 runHub.create / startPortRun 之前（runAgentImpl 顶部早退）
  const implIdx = src.indexOf('const runAgentImpl = async');
  const guardIdx = src.indexOf('if (deps.signal.aborted)', implIdx);
  const hubCreateIdx = src.indexOf('runHub.create(runId)', implIdx);
  ok(implIdx > 0 && guardIdx > implIdx, '契约：runAgentImpl 存在起跑前 abort 早退');
  ok(
    guardIdx > 0 && hubCreateIdx > guardIdx,
    '契约：abort 早退位于 runHub.create 之前（中止的一棒不建 run/不发 run_start）'
  );
  const guardBlock = guardIdx > 0 ? src.slice(guardIdx, guardIdx + 140) : '';
  ok(
    guardBlock.includes("status: 'aborted'"),
    '契约：runAgentImpl 早退返回 aborted',
    guardBlock.replace(/\n/g, ' ')
  );

  // release 必须在 finally 里（任何路径都不漏名额）
  ok(/finally\s*\{\s*\n\s*gate\.release\(\);/.test(src), '契约：gate.release 在 finally 中（名额不漏）');
}

// ── 汇总 ─────────────────────────────────────────────────────────
console.log(`R-02 并发闸门与排队取消断言：${total - failures.length}/${total} 通过`);
if (failures.length) {
  console.log('\n✗ 失败项：');
  for (const f of failures) console.log(`  · ${f}`);
  process.exit(1);
}
console.log('✓ 排队中的一棒被停止后不再启动；名额会计与接线锚点均符合预期');
