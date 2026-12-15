/**
 * B1 块契约闸门：6 类原生旁流能力的开 / 增量 / 改 / 关 / 重放。
 *
 * ## 守的是什么
 *
 * 计划文档说要「新增 6 类事件 + 6 类块」，但 C2 已经用统一的
 * `capability` 事件与 `CapabilityBlock` 承载了 plan/mode/commands。
 * 再各造一套就是用户明令禁止的碎片化。所以这里守的是**收敛后**的契约：
 *   · 同一种原生旁流只有一个事件族、一个块型、一个渲染入口
 *   · 新增 kind 只加 kind，不动联合骨架
 *   · 流式 terminal 的开/增量/改/关在客户端 reducer 上可重放，
 *     且与服务端投影器得到同一个形状（断线重连不会看到另一种界面）
 *
 * 期望值用**手写清单**，源码派生只用来互校（§34：同源必然静默假绿）。
 *
 * 运行：npx tsx scripts/verify-block-contract.ts
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Block, RunEvent } from '../shared/blocks.js';

const failures: string[] = [];
let total = 0;
function ok(cond: boolean, label: string, detail?: string) {
  total += 1;
  if (cond) console.log(`  ✓ ${label}${detail ? ` — ${detail}` : ''}`);
  else {
    console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`);
    failures.push(detail ? `${label} —— ${detail}` : label);
  }
}
function eq(actual: unknown, expected: unknown, label: string) {
  total += 1;
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a === e) console.log(`  ✓ ${label}`);
  else {
    console.log(`  ✗ ${label}\n      实际: ${a}\n      期望: ${e}`);
    failures.push(label);
  }
}
function strip(src: string): string {
  return String(src)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');
}
const read = (p: string) => strip(fs.readFileSync(path.join(process.cwd(), p), 'utf8'));

// projector 间接 import 的配置模块会在加载时碰库：先指到临时目录
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opc-block-contract-'));
process.env.OPC_DATA_DIR = tmpDir;

/** 手写契约：B1 补齐的六类原生旁流。不许从被测模块派生 */
const HAND_KINDS = ['plan', 'commands', 'mode', 'compaction', 'terminal', 'diff'];

async function main() {
  const { applyRunEvent, sealOpenBlocks } = await import('../shared/blocks.js');
  const { RunProjector } = await import('../server/agents/projector.js');

  console.log('\n[1] 静态契约：一个事件族、一个块型、一个渲染入口');
  {
    const blocksSrc = read('shared/blocks.ts');
    const m = blocksSrc.match(/export type CapabilityKind\s*=([^;]+);/);
    const derived = m
      ? [...m[1]!.matchAll(/'([A-Za-z]+)'/g)].map(x => x[1]!).sort()
      : [];
    eq(derived, [...HAND_KINDS, 'contextUsage', 'subagent', 'checkpoint'].sort(),
      '1-1 CapabilityKind 手写清单与源码互校');

    const typesSrc = read('server/agents/types.ts');
    ok(/kind:\s*CapabilityKind/.test(typesSrc),
      '1-2 事件侧复用同一个 CapabilityKind（没有手抄镜像）');

    const viewSrc = read('src/components/CapabilityViews.tsx');
    for (const fn of ['PlanCard', 'ModeChip', 'CompactionNote', 'TerminalPane', 'DiffView']) {
      ok(viewSrc.includes(`function ${fn}`), `1-3 ${fn} 有专属语义视图`);
    }
    // 2026-12-15：命令字不再呈现在正文里（事件仍透传/落库，只有视图收口）
    ok(!/data-slash-command=/.test(viewSrc), '1-3b SlashPalette 已退役，命令字不再渲染');
    ok(!/type:\s*'(plan|mode|commands|terminal|diff|compaction)'/.test(blocksSrc),
      '1-4 没有给六类能力各造独立 Block（不碎片化）');
  }

  console.log('\n[2] 开 / 增量 / 改 / 关：服务端投影');
  const meta = {
    runId: 'r1', sessionId: 's1', messageId: 'm1', agentId: 'a1',
    // P2 能力档：没有 key 就没有 profile，observed 也就无从落点
    capabilities: { key: { engine: 'a1', gateway: 'local:cli' } },
  };
  const p = new RunProjector(meta);
  const wire: RunEvent[] = [];

  function push(ev: Parameters<typeof p.push>[0]) {
    for (const out of p.push(ev)) wire.push(out);
  }

  push({ type: 'init', sessionId: 's1' });
  // 六类一次性/流式块全部开出来
  for (const kind of HAND_KINDS) {
    push({ type: 'capability', kind, data: { marker: kind } });
  }
  const opened = p.snapshot() as Extract<RunEvent, { type: 'snapshot' }>;
  eq(opened.blocks.filter(b => b.type === 'capability').map(b => (b as any).kind).sort(),
    [...HAND_KINDS].sort(), '2-1 六类块都开出来了');

  // terminal 用稳定 id 单独开一个流式块
  push({
    type: 'capability', kind: 'terminal', blockId: 'term-1',
    data: { command: 'npm run build' }, state: 'streaming',
  });
  const openEv = wire.filter(e => e.type === 'block_open').at(-1) as any;
  ok(openEv?.block?.id === 'term-1' && openEv.block.state === 'streaming',
    '2-2 terminal 首次 open 带稳定 id 与 streaming 态');

  push({ type: 'capability_delta', blockId: 'term-1', delta: 'build 1\n' });
  push({ type: 'capability_delta', blockId: 'term-1', delta: 'build 2\n' });
  const deltaEvs = wire.filter(e => e.type === 'block_delta' && e.blockId === 'term-1') as any[];
  ok(deltaEvs.length === 2 && deltaEvs.every(e => e.channel === 'output'),
    '2-3 terminal 增量逐条下发（channel=output）');

  push({ type: 'capability_patch', blockId: 'term-1', patch: { exitCode: 0 } });
  const patchEv = wire.filter(e => e.type === 'block_patch' && e.blockId === 'term-1').at(-1) as any;
  eq(patchEv?.patch, { exitCode: 0 }, '2-4 退出码走 patch，不覆盖块型');

  push({ type: 'capability_close', blockId: 'term-1', state: 'done' });
  const closeEv = wire.filter(e => e.type === 'block_close' && e.blockId === 'term-1').at(-1) as any;
  ok(closeEv?.state === 'done', '2-5 close 到同一个 id 上');

  const terminal = p.snapshot().blocks.find(b => b.id === 'term-1') as any;
  eq(terminal?.data?.output, 'build 1\nbuild 2\n', '2-6 输出在块上逐字累积');
  eq(terminal?.data?.exitCode, 0, '2-7 退出码落在块 data');
  eq(terminal?.state, 'done', '2-8 终态落在块顶层（不进 data）');
  ok(!('exitCode' in (terminal ?? {})), '2-9 patch 没有把字段漏到块顶层');

  console.log('\n[3] 客户端 reducer 重放：与服务端投影同一个形状');
  {
    const client: Block[] = [];
    for (const ev of wire) applyRunEvent(client, ev);
    const serverBlocks = p.snapshot().blocks;
    eq(client, serverBlocks, '3-1 重放后块数组与服务端完全一致');

    const output = (client.find(b => b.id === 'term-1') as any)?.data?.output;
    eq(output, 'build 1\nbuild 2\n', '3-2 重放保留全部增量（中间态不丢）');

    // 再放一遍同一批事件：block_open 按 id 去重，不能堆出双份
    for (const ev of wire) applyRunEvent(client, ev);
    eq(client.length, serverBlocks.length, '3-3 重复重放不堆块（按 id 幂等）');
  }

  console.log('\n[4] 收口：没等到 close 的 terminal 不许永久转');
  {
    const p2 = new RunProjector(meta);
    p2.push({ type: 'capability', kind: 'terminal', blockId: 'term-2', data: {}, state: 'streaming' });
    const client: Block[] = [];
    const seal = p2.finish('ok');
    for (const ev of seal.closes) applyRunEvent(client, ev);
    ok(seal.closes.some(e => e.type === 'block_close' && (e as any).blockId === 'term-2'),
      '4-1 finish 给未收口的 terminal 补 close');

    const p3 = new RunProjector(meta);
    p3.push({ type: 'capability', kind: 'terminal', blockId: 'term-3', data: {}, state: 'streaming' });
    const local: Block[] = p3.snapshot().blocks;
    const changed = sealOpenBlocks(local);
    ok(changed && (local.find(b => b.id === 'term-3') as any)?.state === 'interrupted',
      '4-2 客户端 sealOpenBlocks 同步收口（A122 第四段绳）');
  }

  console.log('\n[5] observed：出现的旁流能力进事实档');
  {
    const seen = (p.snapshot() as any);
    void seen;
    const p4 = new RunProjector(meta);
    p4.push({ type: 'capability', kind: 'plan', data: {} });
    p4.push({ type: 'capability', kind: 'compaction', data: {} });
    p4.push({ type: 'capability', kind: 'contextUsage', data: { used: 1, size: 2 } });
    const end = p4.finish('ok').end as any;
    eq(end.capabilities?.observed, ['plan', 'compaction'],
      '5-1 observed 只数真正的旁流，不含 contextUsage');
  }

  // 临时目录里 db.ts 仍持有连接，Windows 上 rmSync 会 EBUSY；交给系统清理，
  // 不为了删一个 tmp 目录把闸门搞成偶发红（与 §22.3 同一个坑）。
}

await main();

if (failures.length > 0) {
  console.error(`\n[block-contract] ✗ ${failures.length}/${total} 失败`);
  for (const f of failures) console.error('  - ' + f);
  process.exit(1);
}
console.log(`\n[block-contract] ✓ ${total}/${total} 全绿`);
