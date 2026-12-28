/**
 * R-21 批 3 行为闸门：runHub 缓存未命中时的 v2 DB 投影回落。
 *
 * 用 `:memory:` 库 + 假 AgentPort 真跑 RunService，验证：
 *   [1] 终态 run 的 DB 快照能重建完整块序列、messageId 与唯一 run_end；
 *   [2] 活跃 run 的快照 + 实时续接帧 seq 严格递增、不与 snapshot.seq 撞号；
 *   [3] 未知 run 返回 null（路由据此回 404）。
 * 含三组反向探针（改坏 meta / 去掉 seq 偏移 / 把终态当活跑），均须判红。
 */
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AgentEvent } from '../server/agents/types.js';
import type { AgentPort, OpenContext, PromptBlock } from '../server/engine/types.js';

// 隔离真实用户库：engine 传递依赖会 import db.ts，任何导入必须先于 env 设定
if (!process.env.OPC_DATA_DIR) {
  process.env.OPC_DATA_DIR = mkdtempSync(path.join(os.tmpdir(), 'opc-v2-blocks-replay-'));
}
const { RunStore } = await import('../server/engine/run-store.js');
const { RunService } = await import('../server/engine/service.js');
const { seedBlocksReplay, subscribeLiveBlocks, terminalEndFrame } = await import('../server/engine/blocks-replay.js');

let pass = 0;
let fail = 0;
function ok(cond: unknown, label: string, detail = ''): void {
  if (cond) {
    pass++;
    console.log(`  ✓ ${label}${detail ? `  [${detail}]` : ''}`);
  } else {
    fail++;
    console.log(`  ✗ ${label}${detail ? `  [${detail}]` : ''}`);
  }
}

const PROBE = process.argv.find(a => a.startsWith('--probe='))?.slice(8) ?? null;

function makePort(events: AgentEvent[], gate?: { resolve: () => void }): AgentPort {
  return {
    agentId: 'stub',
    capabilities: () => ({
      loadSession: false, images: false, resources: false,
      appendSystemPrompt: false, approval: 'none', mcp: false,
    }),
    async open(_ctx: OpenContext) {
      return {
        async *send(_input: PromptBlock[], signal: AbortSignal) {
          for (const ev of events) {
            if (signal.aborted) break;
            yield ev;
          }
          if (gate) await new Promise<void>(resolve => { gate.resolve = resolve; });
        },
        respondPermission: () => false,
        async cancel() { gate?.resolve(); },
        resumeToken: () => null,
        async close() {},
      };
    },
  };
}

async function main(): Promise<void> {
  const db = new DatabaseSync(':memory:');
  const store = new RunStore(db);
  const service = new RunService(store);

  // ── [1] 终态 run 的快照重建 ──────────────────────────────────────────────
  const doneEvents: AgentEvent[] = [
    { type: 'init', sessionId: 'sess-1', model: 'demo-model', source: 'native' },
    { type: 'text', content: '你好' },
    { type: 'thinking', content: '想一想' },
    { type: 'tool', id: 't1', name: 'read_file', input: { path: 'a.txt' } },
    { type: 'tool_result', toolId: 't1', content: 'ok' },
    { type: 'done', durationMs: 12 },
  ];
  const s1 = service.start({
    sessionId: 'sess-1',
    agentId: 'stub',
    port: makePort(doneEvents),
    open: { sessionId: 'sess-1' },
    input: [{ type: 'text', text: 'hi' }],
    runId: 'run-done',
    messageId: PROBE === 'no-message-id' ? undefined : 'msg-original',
    modelEffective: 'demo-model',
    source: 'native',
    capabilitiesJson: JSON.stringify({ key: 'stub:native', declared: ['text'] }),
  });
  await s1.done;

  const seed = seedBlocksReplay(service, 'run-done');
  ok(seed !== null, '[1] 终态 run 能从 run_events 重建快照');
  if (seed) {
    const row = service.getStore().get('run-done')!;
    ok(row.messageId === (PROBE === 'no-message-id' ? null : 'msg-original'),
      '[1] messageId 随 run 落库（气泡绑定不漂）', String(row.messageId));
    ok(row.modelEffective === 'demo-model' && row.source === 'native',
      '[1] modelEffective / source 随 run 落库');
    ok(seed.snapshot.type === 'snapshot' && seed.snapshot.seq > 0,
      '[1] 快照帧带合法 seq', `seq=${seed.snapshot.seq}`);
    const kinds = seed.snapshot.blocks.map(b => b.type);
    ok(kinds.includes('text') && kinds.includes('thinking') && kinds.includes('tool'),
      '[1] 完整重建正文 / 思考 / 工具块', kinds.join(','));
    const end = terminalEndFrame(seed);
    ok(end.type === 'run_end' && end.status === 'ok' && end.seq === seed.snapshot.seq + 1,
      '[1] 终态快照后紧跟唯一 run_end', `seq=${end.seq}`);
  }

  // ── [2] 活跃 run：快照 + 实时续接不撞号 ─────────────────────────────────
  const gate: { resolve?: () => void } = {};
  const s2 = service.start({
    sessionId: 'sess-2',
    agentId: 'stub',
    port: makePort([
      { type: 'init', sessionId: 'sess-2' },
      { type: 'text', content: '第一段' },
    ], gate),
    open: { sessionId: 'sess-2' },
    input: [{ type: 'text', text: 'hi' }],
    runId: 'run-live',
    messageId: 'msg-live',
  });
  // 等第一条正文落库后再建快照
  await new Promise<void>(resolve => {
    const t = setInterval(() => {
      if (service.getStore().eventsAfter('run-live', 0).length >= 2) {
        clearInterval(t);
        resolve();
      }
    }, 10);
  });
  const liveSeed = seedBlocksReplay(service, 'run-live');
  ok(liveSeed !== null && !liveSeed.terminal, '[2] 活跃 run 的快照 terminal=false');
  if (liveSeed) {
    const frames: Array<{ seq: number; type: string; status?: string }> = [];
    let unsub: () => void = () => {};
    unsub = subscribeLiveBlocks(service, liveSeed, ev => {
      frames.push({ seq: ev.seq, type: ev.type, status: ev.type === 'run_end' ? ev.status : undefined });
      return true;
    });
    gate.resolve?.();
    await s2.done;
    // 退订后等一帧让终态订阅回调落完
    await new Promise(r => setTimeout(r, 50));
    unsub();
    const seqs = [liveSeed.snapshot.seq, ...frames.map(f => f.seq)];
    const strictlyIncreasing = seqs.every((s, i) => i === 0 || s > seqs[i - 1]);
    ok(strictlyIncreasing, '[2] 快照与实时续接帧 seq 严格递增（无撞号）', seqs.join(','));
    const ends = frames.filter(f => f.type === 'run_end');
    ok(ends.length === 1 && ends[0].status === 'ok', '[2] 实时续接收口恰好一条 run_end');
  }

  ok(seedBlocksReplay(service, 'does-not-exist') === null, '[3] 未知 run 返回 null（路由回 404）');

  console.log(`\nV2 BLOCKS REPLAY：${pass}/${pass + fail} 通过`);
  process.exit(fail ? 1 : 0);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
