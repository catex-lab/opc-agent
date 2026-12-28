/**
 * R-20 行为闸门：SDK 子 Agent 的实时增量事件与父子关联。
 *
 * 喂假 SDK 消息给 `mapSdkMessage()`，再过 `RunProjector` 与 `buildTrace/deriveFlowNodes`：
 *   [1] 子流 `text_delta` / `thinking_delta` 实时产出事件并带 parentToolId
 *   [2] 子流 `message_start` 不清主流进度；主流/子流整条 assistant 各不翻倍
 *   [3] 投影器把 parentToolId 落到 text/thinking/tool 块；老事件仍平铺
 *   [4] 嵌套轨迹：带 parentToolId 的 thinking 归到父级 Task 容器下
 *   [5] 源码契约：sdk.ts 与 claude-sdk.ts 都已去掉子流跳过、共用 stateFor
 *
 * 反向探针（手工改源码验证变红后恢复）：
 *   · 恢复 `if (isSubAgent) return 'continue'` → [1]/[3] 变红
 *   · 让子流复用主流状态 → [2] 翻倍断言变红
 *   · 去掉投影器 parentToolId 透传 → [3]/[4] 变红
 *
 * 判据：末行 `SUBAGENT-STREAM EXIT=0`。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AsyncQueue } from '../server/agents/channel.js';
import { mapSdkMessage } from '../server/agents/adapters/sdk.js';
import { RunProjector, type RunMeta } from '../server/agents/projector.js';
import { buildTrace, deriveFlowNodes } from '../shared/trace.js';
import type { AgentEvent, SendContext } from '../server/agents/types.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let pass = 0;
const failures: string[] = [];

function say(label: string, ok: boolean, detail?: string): void {
  if (ok) pass += 1;
  else failures.push(label + (detail ? ` — ${detail}` : ''));
  console.log(`  ${ok ? '✓' : '✗'} ${label}${detail ? ' — ' + detail : ''}`);
}

const ctx: SendContext = { sessionId: 's-sub', prompt: 'go', cwd: process.cwd() };
const meta: RunMeta = { runId: 'r-sub', sessionId: 's-sub', messageId: 'm-sub', agentId: 'mock' };

function drain(q: AsyncQueue<AgentEvent>): AgentEvent[] {
  const items = (q as unknown as { items: AgentEvent[] }).items;
  return items.splice(0, items.length);
}

function feed(
  st: Parameters<typeof mapSdkMessage>[3],
  q: AsyncQueue<AgentEvent>,
  msgs: Array<Record<string, unknown>>
): AgentEvent[] {
  const out: AgentEvent[] = [];
  for (const m of msgs) {
    mapSdkMessage(m, ctx, q, st);
    out.push(...drain(q));
  }
  return out;
}

const streamEvent = (event: Record<string, unknown>, parentToolId?: string): Record<string, unknown> => ({
  type: 'stream_event',
  ...(parentToolId ? { parent_tool_use_id: parentToolId } : {}),
  event,
});

const textDelta = (index: number, text: string): Record<string, unknown> => ({
  type: 'content_block_delta',
  index,
  delta: { type: 'text_delta', text },
});

const thinkDelta = (index: number, thinking: string): Record<string, unknown> => ({
  type: 'content_block_delta',
  index,
  delta: { type: 'thinking_delta', thinking },
});

const assistantText = (text: string, parentToolId?: string): Record<string, unknown> => ({
  type: 'assistant',
  ...(parentToolId ? { parent_tool_use_id: parentToolId } : {}),
  message: { content: [{ type: 'text', text }] },
});

function main(): void {
// ── [1] 子流增量实时可见 + 带 parentToolId ─────────────────────────────────
console.log('\n[1] 子流增量实时产出且带 parentToolId');
const st1 = { stream: undefined } as Parameters<typeof mapSdkMessage>[3];
const q1 = new AsyncQueue<AgentEvent>();
const ev1 = feed(st1, q1, [
  streamEvent({ type: 'message_start' }),
  streamEvent(textDelta(0, '主流开场'), undefined),
  streamEvent({ type: 'message_start' }, 'tool-1'),
  streamEvent(thinkDelta(0, '子代理思考'), 'tool-1'),
  streamEvent(textDelta(1, '子代理正文'), 'tool-1'),
]);

const subText = ev1.filter(e => e.type === 'text' && 'parentToolId' in e && e.parentToolId === 'tool-1');
const subThink = ev1.filter(e => e.type === 'thinking' && 'parentToolId' in e && e.parentToolId === 'tool-1');
say(
  '子流 text_delta 实时产出且带 parentToolId=tool-1',
  subText.length === 1 && subText[0].type === 'text' && subText[0].content === '子代理正文',
  JSON.stringify(subText)
);
say(
  '子流 thinking_delta 实时产出且带 parentToolId=tool-1',
  subThink.length === 1 && subThink[0].type === 'thinking' && subThink[0].content === '子代理思考',
  JSON.stringify(subThink)
);
say(
  '主流增量不带 parentToolId（老语义不变）',
  ev1.some(e => e.type === 'text' && !('parentToolId' in e) && e.content === '主流开场'),
  JSON.stringify(ev1.map(e => e.type))
);

// ── [2] 主流与子流各自独立去重，互不翻倍 ───────────────────────────────────
console.log('\n[2] 子流 message_start 不清主流；两条流各自去重');
const st2 = { stream: undefined } as Parameters<typeof mapSdkMessage>[3];
const q2 = new AsyncQueue<AgentEvent>();
const ev2 = feed(st2, q2, [
  streamEvent({ type: 'message_start' }),
  streamEvent(textDelta(0, 'Hello ')),
  // 子流自己的 message_start 在中途到达，绝不能清掉主流进度
  streamEvent({ type: 'message_start' }, 'tool-1'),
  streamEvent(textDelta(0, 'world'), 'tool-1'),
  assistantText('Hello world'), // 主流整条：增量已推 'Hello '，应只补 ' world'
  assistantText('world', 'tool-1'), // 子流整条：增量已推 'world'，应不重复
]);

const mainTotal = ev2
  .filter(e => e.type === 'text' && !('parentToolId' in e))
  .map(e => (e as { content: string }).content)
  .join('');
const subTotal = ev2
  .filter(e => e.type === 'text' && 'parentToolId' in e && e.parentToolId === 'tool-1')
  .map(e => (e as { content: string }).content)
  .join('');
say('主流正文不翻倍（增量 + 整条 = Hello world）', mainTotal === 'Hello world', JSON.stringify(mainTotal));
say('子流正文不翻倍（增量 + 整条 = world）', subTotal === 'world', JSON.stringify(subTotal));

// ── [3] 投影器把 parentToolId 落到块上 ─────────────────────────────────────
console.log('\n[3] RunProjector 透传 parentToolId 到 text/thinking/tool 块');
const projector = new RunProjector(meta, () => 1_700_000_000_000);
// 真实顺序：父级 Task 工具先开，子流事件随后到达
projector.push({ type: 'tool', id: 'tool-1', name: 'Task' });
for (const ev of [...ev1, ...ev2]) projector.push(ev);
projector.push({ type: 'thinking', content: '主流思考' });

const blocks = projector.blockList;
const parented = blocks.filter(b => 'parentToolId' in b && b.parentToolId === 'tool-1');
const textWithParent = parented.filter(b => b.type === 'text');
const thinkWithParent = parented.filter(b => b.type === 'thinking');
const flatText = blocks.filter(b => b.type === 'text' && !('parentToolId' in b));
say(
  '子流 text 块带 parentToolId',
  textWithParent.length >= 2,
  `count=${textWithParent.length}`
);
say(
  '子流 thinking 块带 parentToolId',
  thinkWithParent.length >= 1,
  `count=${thinkWithParent.length}`
);
say('无 parentToolId 的主流派正文块仍平铺', flatText.length >= 1, `count=${flatText.length}`);

// ── [4] 嵌套轨迹 ──────────────────────────────────────────────────────────
console.log('\n[4] 嵌套轨迹：带 parentToolId 的子步骤归到父级 Task 容器');
const items = buildTrace(blocks);
// deriveFlowNodes 的契约：输入是「顶层条目 + 带 parentToolId 的顶层子步骤」。
// 把 buildTrace 挂到 nested 的子步骤展开成顶层，验证两条 nesting 路径都正确。
const flowItems = [...items, ...items.flatMap(it => it.nested)];
const { nodes, leaves } = deriveFlowNodes(flowItems);
const node = nodes.find(n => n.id === 'tool-1');
say('父级 Task 容器存在', !!node, `nodes=${nodes.map(n => n.id).join(',')}`);
const taskItem = items.find(it => it.kind === 'tool' && it.block?.toolId === 'tool-1');
say(
  'buildTrace 把子流 thinking 挂到父 Task 行下',
  !!taskItem && taskItem.nested.some(c => c.kind === 'thinking' && c.thinking?.parentToolId === 'tool-1'),
  taskItem ? `nested=${taskItem.nested.map(c => c.kind).join(',')}` : '-'
);
say(
  'deriveFlowNodes 归到父级容器 children',
  !!node && node.children.some(c => c.kind === 'thinking' && c.thinking?.parentToolId === 'tool-1'),
  node ? `children=${node.children.map(c => c.kind).join(',')}` : '-'
);
say(
  '无 parent 的顶层步骤仍在 leaves（不误吞）',
  leaves.some(l => l.kind === 'thinking' && !l.thinking?.parentToolId),
  `leaves=${leaves.map(l => `${l.kind}:${l.thinking?.parentToolId ?? '-'}`).join(',')}`
);

// ── [5] 源码契约 ──────────────────────────────────────────────────────────
console.log('\n[5] 源码契约：两个 SDK 适配器共用状态分流');
const sdk = fs.readFileSync(path.join(ROOT, 'server/agents/adapters/sdk.ts'), 'utf8');
const claude = fs.readFileSync(path.join(ROOT, 'server/agents/adapters/claude-sdk.ts'), 'utf8');
const streamText = fs.readFileSync(path.join(ROOT, 'server/agents/adapters/streamText.ts'), 'utf8');
const strip = (s: string): string => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
say('sdk.ts 不再跳过子 Agent stream_event', !/if\s*\(isSubAgent\)\s*return\s*'continue'/.test(strip(sdk)));
say('claude-sdk.ts 不再跳过子 Agent stream_event', !/if\s*\(m\.parent_tool_use_id\)\s*return\s*'continue'/.test(strip(claude)));
say('streamText.ts 提供 stateFor 状态分流', /export function stateFor\b/.test(strip(streamText)));
say('两个适配器都调用 stateFor', strip(sdk).includes('stateFor(') && strip(claude).includes('stateFor('));

console.log('');
if (failures.length) {
  console.log(`✗ ${failures.length} 项失败：`);
  for (const f of failures) console.log(`   · ${f}`);
  console.log(`SUBAGENT-STREAM EXIT=1（通过 ${pass}，失败 ${failures.length}）`);
  process.exitCode = 1;
  return;
}
console.log(`✓ 全部通过（${pass} 项）`);
console.log('SUBAGENT-STREAM EXIT=0');
}

main();
