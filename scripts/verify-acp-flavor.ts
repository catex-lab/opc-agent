/**
 * C2：ACP Flavor 钩子 + 结构化投影闸门（2026-11-30）。
 *
 * ## 守的是什么
 *
 * A111 修好了「plan / usage / mode / availableCommands 被丢掉」，做法是全部走
 * raw 折叠 —— 一条不丢，但只是文本。C2 要把它们翻成**一等 Block**，同时：
 *   1. raw 旁路一条不许吞（未知变体仍进 raw，A111 红线）；
 *   2. `usage_update` 报的是**上下文占用**，绝不写成 `usage.tokens`（本轮消耗）
 *      或 cost（历史事故：12000 token 显示成 $12000）；
 *   3. 协议纯净层 + 每家 flavor 钩子，编排层不许 if(agentId)。
 *
 * ## 三个假绿陷阱（每条都有对应断言）
 *
 *   - 只测 mapUpdate 不测往返：投影器 / applyRunEvent 漏新块分支 → 流式中缺块。
 *   - usage 语义串味：把 used/size 映射成 usage.tokens，用例照样通过。
 *   - raw 被吞：新 case 抢走未知 update 后没有 raw，count/omitted 失真。
 *
 * 变体契约用**手写清单 + SDK 类型派生互校**（§34）：期望值不与被测对象同源。
 * T3 Code 审查 §7-5 只列 4 个钩子名，没有「11 变体」清单 —— 那个数字是错的。
 *
 * 运行：npx tsx scripts/verify-acp-flavor.ts
 */
import './lib/temp-data-dir.js';

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PROBE = process.argv.find(a => a.startsWith('--probe='))?.slice(8) ?? '';
const read = (rel: string) => {
  const p = path.join(ROOT, rel);
  return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '';
};
const stripComments = (s: string) =>
  s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

const failures: string[] = [];
let total = 0;
function ok(cond: boolean, label: string, detail?: unknown) {
  total++;
  if (!cond) {
    const d = detail === undefined ? '' : ` —— ${String(detail)}`;
    failures.push(label + d);
    console.log(`  ✗ ${label}${d}`);
  } else console.log(`  ✓ ${label}`);
}
function eq(actual: unknown, expected: unknown, label: string) {
  total++;
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) {
    failures.push(`${label}（实际 ${a}，期望 ${e}）`);
    console.log(`  ✗ ${label}\n      实际: ${a}\n      期望: ${e}`);
  } else console.log(`  ✓ ${label}`);
}

/** 手写契约：ACP SDK 的 SessionUpdate 变体（2026-11-30 实读，18 个） */
const HANDED_VARIANTS = [
  'user_message_chunk', 'agent_message_chunk', 'agent_thought_chunk',
  'tool_call', 'tool_call_update', 'plan', 'plan_update', 'plan_removed',
  'available_commands_update', 'current_mode_update', 'config_option_update',
  'session_info_update', 'usage_update', 'notice', 'compaction_update',
  'compaction_summary_chunk', 'subagent_update', 'session_message', 'session_message_chunk',
];
/** 手写契约：ACP 能翻出的 capability kind（B1 补 compaction） */
const CAPABILITY_KINDS = ['plan', 'commands', 'mode', 'contextUsage', 'subagent', 'compaction'];

let acpMod: Record<string, any> | null = null;
let flavorMod: Record<string, any> | null = null;
try {
  acpMod = (await import('../server/agents/adapters/acp.js')) as Record<string, any>;
  flavorMod = (await import('../server/agents/adapters/acp-flavors.js')) as Record<string, any>;
  ok(true, '0-0 模块可加载');
} catch (error) {
  ok(false, '0-0 模块可加载', (error as Error)?.message);
}

// ============= [1] 变体契约互校 =============
console.log('\n[1] 变体契约：手写清单 vs SDK 类型派生（互不同源）');
{
  const dts = read('node_modules/@agentclientprotocol/sdk/dist/schema/types.gen.d.ts');
  ok(dts.length > 0, '1-0 SDK 类型文件存在（防止 0 条假绿）');
  const derived = [...dts.matchAll(/sessionUpdate\??:\s*["']([a-z_]+)["']/g)].map(m => m[1]);
  const uniq = [...new Set(derived)];
  eq(uniq.slice().sort(), HANDED_VARIANTS.slice().sort(), '1-1 SDK 派生变体与手写契约一致（新增/删除都要改清单）');
  ok(uniq.length >= 18, '1-2 变体数量不缩水', uniq.length);
}

// ============= [2] mapUpdate 结构化投影 =============
console.log('\n[2] 结构化投影：五类能力事件翻成 CapabilityBlock 源事件');
if (acpMod && flavorMod) {
  const { mapUpdate } = acpMod;
  const { flavorFor, VANILLA } = flavorMod;
  const flavor = PROBE === 'no-flavor' ? VANILLA : flavorFor('hermes');
  const one = (update: Record<string, unknown>) => {
    const out = mapUpdate(update, flavor);
    return Array.isArray(out) ? out : out ? [out] : [];
  };
  const cap = (update: Record<string, unknown>) => one(update).filter((e: any) => e.type === 'capability');
  const kindOf = (update: Record<string, unknown>) => cap(update)[0]?.kind;

  eq(kindOf({ sessionUpdate: 'plan', entries: [{ content: '读文件' }] }), 'plan', '2-1 plan → capability(plan)');
  eq(kindOf({ sessionUpdate: 'plan_update', entries: [] }), 'plan', '2-2 plan_update → capability(plan)');
  eq(kindOf({ sessionUpdate: 'plan_removed' }), 'plan', '2-3 plan_removed → capability(plan)');
  eq(kindOf({ sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'review' }] }), 'commands', '2-4 available_commands_update → capability(commands)');
  eq(kindOf({ sessionUpdate: 'current_mode_update', currentModeId: 'plan' }), 'mode', '2-5 current_mode_update → capability(mode)');
  eq(kindOf({ sessionUpdate: 'subagent_update', subagentId: 's1', status: 'started' }), 'subagent', '2-6 subagent_update → capability(subagent)');
  // B1：上下文压缩是原生通知，原样翻成 capability，绝不算本轮消耗
  eq(kindOf({ sessionUpdate: 'compaction_update', trigger: 'threshold' }), 'compaction', '2-6b compaction_update → capability(compaction)');
  eq(kindOf({ sessionUpdate: 'compaction_summary_chunk', text: '摘要' }), 'compaction', '2-6c compaction_summary_chunk → capability(compaction)');
  ok(!one({ sessionUpdate: 'compaction_update', trigger: 'threshold' }).some((e: any) => e.type === 'usage'),
    '2-6d compaction 绝不产生 usage（本轮消耗）');

  const usage = one({ sessionUpdate: 'usage_update', used: 12000, size: 200000 });
  const ctx = usage.find((e: any) => e.type === 'capability' && e.kind === 'contextUsage');
  ok(Boolean(ctx), '2-7 usage_update → capability(contextUsage)');
  eq(ctx?.data?.used, 12000, '2-8 上下文占用原样带出 used');
  eq(ctx?.data?.size, 200000, '2-9 上下文占用原样带出 size');
  ok(!usage.some((e: any) => e.type === 'usage'), '2-10 usage_update 绝不产生 usage 事件（本轮消耗）');
  ok(!usage.some((e: any) => (e as any).cost !== undefined), '2-11 usage_update 绝不产生 cost');

  // 原有四类不许回归
  eq(one({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hi' } })[0]?.type, 'text', '2-12 正文仍走 text');
  eq(one({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '想' } })[0]?.type, 'thinking', '2-13 思考仍走 thinking');
  eq(one({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Bash', rawInput: {} })[0]?.type, 'tool', '2-14 工具调用仍走 tool');

  // A111：未知变体仍进 raw，一条不丢
  const unknownRaw = one({ sessionUpdate: 'vendor_specific_thing', hello: 1 });
  eq(unknownRaw[0]?.type, 'raw', '2-15 未知变体仍进 raw（A111 红线）');
  eq(unknownRaw[0]?.channel, 'acp:vendor_specific_thing', '2-16 raw channel 标明原生类型');
  eq(unknownRaw[0]?.payload?.hello, 1, '2-17 raw payload 原样保留');
  // 已结构化的变体也不能把原文吞掉：raw 旁路需要仍可产出
  const planRaw = one({ sessionUpdate: 'plan', entries: [] });
  ok(planRaw.length >= 1, '2-18 已结构化变体仍有事件产出（不许静默丢）');

  // flavor 钩子：normalize / ignore 真被调用
  ok(typeof flavor?.normalizeSessionUpdate === 'function', '2-19 flavor 有 normalizeSessionUpdate 钩子');
  ok(typeof flavor?.ignoreSessionUpdate === 'function', '2-20 flavor 有 ignoreSessionUpdate 钩子');
  ok(typeof flavor?.extractContextUsage === 'function', '2-21 flavor 有 extractContextUsage 钩子');
  ok(typeof flavorFor('hermes')?.id === 'string' && typeof flavorFor('deepseek-harness')?.id === 'string',
    '2-22 两家 ACP Agent 都有 flavor 分派');
} else {
  ok(false, '2-0 模块可用（防止整段跳过假绿）');
}

// ============= [3] 投影往返：block_open + applyRunEvent =============
console.log('\n[3] 投影往返：事件 → Block → 客户端应用路径');
{
  const { RunProjector } = await import('../server/agents/projector.js');
  const { applyRunEvent } = await import('../shared/blocks.js');
  const meta = {
    runId: 'r1', sessionId: 's1', messageId: 'm1', agentId: 'hermes',
    model: 'x', capabilities: { key: { engine: 'hermes', gateway: 'local:acp' }, declared: [] },
  };
  const p = new RunProjector(meta as any, () => 1000);
  p.push({ type: 'init', sessionId: 's1' } as any);
  const evs = p.push({ type: 'capability', kind: 'contextUsage', data: { used: 12000, size: 200000 } } as any) as any;
  ok(Array.isArray(evs), '3-0 投影器认识 capability 事件（返回事件数组）', evs);
  if (Array.isArray(evs)) {
    const opened = evs.filter((e: any) => e.type === 'block_open');
    ok(opened.length === 1, '3-1 投影器产出 block_open（不是只挂在服务端 blocks）');
    const block = opened[0]?.block;
    ok(block?.type === 'capability' && block?.kind === 'contextUsage', '3-2 块型与 kind 正确', block?.type);
    const client: any[] = [];
    for (const e of evs) applyRunEvent(client, e);
    ok(client.length === 1 && client[0]?.type === 'capability', '3-3 applyRunEvent 客户端路径也真的长出块');
  }

  // usage 语义：run_end 不被上下文占用污染
  const p2 = new RunProjector(meta as any, () => 1000);
  p2.push({ type: 'init', sessionId: 's1' } as any);
  p2.push({ type: 'capability', kind: 'contextUsage', data: { used: 12000, size: 200000 } } as any);
  const { end } = p2.finish('ok');
  const endAny = end as any;
  ok(!(endAny?.tokens === 12000 || endAny?.cost === 12000), '3-4 run_end 的 tokens/cost 没被 usage_update 污染', `tokens=${endAny?.tokens}`);
}

// ============= [4] 静态接线：四处必改 =============
console.log('\n[4] 静态接线：类型 / 投影 / 适配器 / 行为声明');
{
  const blocks = stripComments(read('shared/blocks.ts'));
  ok(blocks.length > 0 && /interface CapabilityBlock/.test(blocks), '4-1 shared/blocks.ts 定义 CapabilityBlock');
  const types = stripComments(read('server/agents/types.ts'));
  ok(types.length > 0 && /type: 'capability'/.test(types), '4-2 AgentEvent 有 capability 变体');
  const proj = stripComments(read('server/agents/projector.ts'));
  ok(proj.length > 0 && /case 'capability'/.test(proj), '4-3 投影器有 capability 分支');
  const acp = stripComments(read('server/agents/adapters/acp.ts'));
  for (const variant of HANDED_VARIANTS.filter(v =>
    ['plan', 'plan_update', 'plan_removed', 'available_commands_update', 'current_mode_update', 'usage_update', 'subagent_update', 'compaction_update', 'compaction_summary_chunk'].includes(v))) {
    ok(acp.length > 0 && new RegExp(`['"]${variant}['"]`).test(acp), `4-4 acp.ts 接线 ${variant}`);
  }
  // C1 的会话能力声明要跟着升级：这四项不再是 unknown
  const caps = stripComments(read('server/agents/adapters/acp.ts'));
  ok(caps.length > 0 && /contextUsage:\s*\{\s*state:\s*'supported'/.test(caps),
    '4-5 ACP 能力声明里 contextUsage 已升级为 supported');
}

// ============= [5] 渲染路径：不能被过程合并吞掉 =============
console.log('\n[5] 渲染路径：capability 块不许被 A36 轨迹合并吞掉');
{
  const { partitionMessageBlocks } = await import('../shared/partition.js');
  const toolBlock = { id: 't1', type: 'tool', name: 'Bash', status: 'completed' } as any;
  const capBlock = { id: 'c1', type: 'capability', kind: 'contextUsage', data: { used: 1, size: 2 } } as any;
  const segs = partitionMessageBlocks([toolBlock, capBlock]);
  ok(segs.some(s => s.kind === 'block' && s.block.type === 'capability'),
    '5-1 capability 块独立成段、不进过程段（切段时收口过程，绝不会并入轨迹被吞）');
  ok(segs.some(s => s.kind === 'trace' && s.blocks.length === 1 && s.blocks[0]!.id === 't1'),
    '5-2 工具块仍聚进过程段（capability 只收口，不打碎前后过程）');
  const chat = stripComments(read('src/components/ChatMessages.tsx'));
  ok(chat.length > 0 && /block\.type === 'capability'/.test(chat),
    '5-3 聊天正文有 capability 渲染分支（落库不等于可见）');
}

if (failures.length) {
  console.error(`\n[acp-flavor] ✗ ${failures.length}/${total} 失败`);
  for (const f of failures) console.error('  - ' + f);
  process.exit(1);
}
console.log(`\n[acp-flavor] ✓ ${total}/${total} 全绿`);
