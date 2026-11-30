/**
 * C5：子代理投影闸门（2026-11-30）。
 *
 * ## 守的是什么
 *
 * C2 把 ACP `subagent_update` 翻成 capability 块，C3 的 SubagentTrace 只显示
 * title/status。C5 要证明「父子层级 + 输入 + 输出 + 审批归属」四件事真的贯通：
 *   1. ACP flavor 抽 parentToolId / input / output，抽不到仍走 raw（A111）；
 *   2. Claude SDK 的 parent_tool_use_id 生成同款统一事件，不靠自研编排；
 *   3. 同一子代理的后续状态更新覆盖同一块（稳定 id），不堆出多行；
 *   4. 审批以子代理名义上浮，但 sessionId / agentId 仍是父线程的（不丢归属）。
 *
 * ## 假绿陷阱
 *
 *   - 只测 flavor 不测投影往返：块 id 每次变新 → 界面堆满重复子代理行。
 *   - 只测 UI 静态字符串：投影器没写 permission_request 的 subagent 字段照样绿。
 *   - 归属用前端回传：agentId 必须来自事件流，闸门直接读服务端 meta。
 *
 * 真退版本探针：删掉投影器的 subagent 派生 → 精确红；恢复 → 全绿。
 * 运行：npx tsx scripts/verify-subagent-view.ts
 */
import './lib/temp-data-dir.js';

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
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
  const d = detail === undefined ? '' : ` —— ${String(detail)}`;
  if (!cond) {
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

// ============= [0] 模块可加载 =============
console.log('\n[0] 模块可加载（防止整段跳过假绿）');
let acpMod: any, flavorMod: any, claudeMod: any, streamMod: any, traceMod: any;
try {
  acpMod = await import('../server/agents/adapters/acp.js');
  flavorMod = await import('../server/agents/adapters/acp-flavors.js');
  claudeMod = await import('../server/agents/adapters/claude-sdk.js');
  streamMod = await import('../server/agents/adapters/streamText.js');
  traceMod = await import('../shared/trace.js');
  ok(true, '0-0 全部模块可加载');
} catch (error) {
  ok(false, '0-0 全部模块可加载', (error as Error)?.message);
}

// ============= [1] ACP 原文抽取 =============
console.log('\n[1] ACP flavor：父子 / 输入 / 输出按原文抽取');
if (flavorMod && acpMod) {
  const { flavorFor } = flavorMod;
  const sub = flavorFor('hermes').extractSubagentUpdate?.({
    sessionUpdate: 'subagent_update',
    subagentId: 'sub-1',
    parentToolId: 't0',
    title: '审查改动',
    status: 'completed',
    input: { prompt: '读文件并审查' },
    output: '审查完毕',
  });
  eq(sub?.id, 'sub-1', '1-1 保留原生 subagentId');
  eq(sub?.parentToolId, 't0', '1-2 抽 parentToolId（C3 父子层级来源）');
  eq(sub?.title, '审查改动', '1-3 抽 title');
  eq(sub?.status, 'completed', '1-4 抽 status');
  eq(sub?.input, '{"prompt":"读文件并审查"}', '1-5 抽 input（结构化原文，非脑补）');
  eq(sub?.output, '审查完毕', '1-6 抽 output');

  // 没有这些字段时不编造
  const bare = flavorFor('hermes').extractSubagentUpdate?.({ subagentId: 'sub-2', status: 'started' });
  ok(bare && bare.input === undefined && bare.output === undefined, '1-7 原文没有输入输出时留空，不伪造', bare);
  ok(bare?.parentToolId === undefined, '1-8 原文没有父 id 时留空', bare);

  // A111：flavor 抽不出时退回 raw，不许静默丢
  const raw = acpMod.mapUpdate({ sessionUpdate: 'subagent_update', weird: 1 }, {
    extractSubagentUpdate: () => null,
    normalizeSessionUpdate: (u: any) => u,
  });
  eq(raw?.type, 'raw', '1-9 抽不出仍走 raw（A111 红线）');
  eq(raw?.channel, 'acp:subagent_update', '1-10 raw channel 标明原生类型');
} else {
  ok(false, '1-0 ACP 模块可用（防止整段跳过假绿）');
}

// ============= [2] Claude SDK 统一事件 =============
console.log('\n[2] Claude SDK：parent_tool_use_id → 同款统一事件（不自研编排）');
if (claudeMod && streamMod) {
  const { subagentEventsForClaude } = claudeMod;
  const { createSubagentTrackState } = streamMod;
  const state = createSubagentTrackState();
  const root = subagentEventsForClaude({
    type: 'tool', id: 'task-1', name: 'Task',
    input: { subagent_type: 'general-purpose', description: '审查改动', prompt: '读文件' },
  }, state);
  eq(root.length, 1, '2-0 主任务 Task 产生一条 capability');
  eq(root[0]?.type, 'capability', '2-1 事件类型是 capability');
  eq(root[0]?.kind, 'subagent', '2-2 kind 是 subagent');
  eq(root[0]?.data?.id, 'task-1', '2-3 id 用原生 tool id（稳定锚点）');
  eq(root[0]?.data?.title, '审查改动', '2-4 title 取原生 description');
  eq(root[0]?.data?.input, '{"subagent_type":"general-purpose","description":"审查改动","prompt":"读文件"}', '2-5 输入原文可见');
  ok(root[0]?.data?.parentToolId === undefined, '2-6 主任务不伪造父 id');

  const child = subagentEventsForClaude({
    type: 'tool', id: 'child-1', name: 'Bash', input: { command: 'ls' }, parentToolId: 'task-1',
  }, state, 'task-1');
  eq(child[0]?.data?.parentToolId, 'task-1', '2-7 子工具带父 id（层级来源）');
  eq(child[0]?.data?.title, 'Bash', '2-8 子行显示真实工具名');

  const done = subagentEventsForClaude({ type: 'tool_result', toolId: 'task-1', content: '审查完毕', isError: false }, state);
  eq(done[0]?.data?.status, 'completed', '2-9 Task 完成事件翻成 completed');
  eq(done[0]?.data?.output, '审查完毕', '2-10 输出可见');
  eq(done[0]?.data?.id, 'task-1', '2-11 完成事件沿用同一 id（覆盖而非新增行）');

  const unrelated = subagentEventsForClaude({ type: 'tool', id: 'plain-1', name: 'Read', input: { file_path: 'a' } }, state);
  eq(unrelated.length, 0, '2-12 普通工具不产子代理块（防止满屏假节点）');
} else {
  ok(false, '2-0 Claude SDK 模块可用（防止整段跳过假绿）');
}

// ============= [3] 投影往返 + 审批归属 =============
console.log('\n[3] 投影往返：稳定 id 覆盖 + 审批以子代理名义上浮');
{
  const { RunProjector } = await import('../server/agents/projector.js');
  const { applyRunEvent } = await import('../shared/blocks.js');
  const { peekPendingPermissionMeta } = await import('../server/agents/permissionMeta.js');
  const meta = {
    runId: 'r1', sessionId: 's-parent', messageId: 'm1', agentId: 'hermes',
    model: 'x', capabilities: { key: { engine: 'hermes', gateway: 'local:acp' }, declared: [] },
  };
  const p = new RunProjector(meta as any, () => 1000);
  p.push({ type: 'init', sessionId: 's-parent' } as any);
  const opened = p.push({
    type: 'capability', kind: 'subagent',
    data: { id: 'sub-1', parentToolId: 't0', title: '审查改动', status: 'running', input: '{"prompt":"读文件"}' },
  } as any) as any[];
  const childOpened = p.push({
    type: 'capability', kind: 'subagent',
    data: { id: 'sub-2', parentToolId: 'sub-1', title: 'Bash', status: 'running' },
  } as any) as any[];
  const updated = p.push({
    type: 'capability', kind: 'subagent',
    data: { id: 'sub-1', parentToolId: 't0', title: '审查改动', status: 'completed', output: '审查完毕' },
  } as any) as any[];
  const client: any[] = [];
  for (const ev of [...opened, ...childOpened, ...updated]) applyRunEvent(client, ev);
  const subBlocks = client.filter(b => b.type === 'capability' && b.kind === 'subagent');
  eq(subBlocks.length, 2, '3-1 同一 id 的状态更新覆盖原块，不堆重复行');
  eq(subBlocks[0]?.data?.status, 'completed', '3-2 客户端看到的是最新状态');
  eq(subBlocks[0]?.data?.output, '审查完毕', '3-3 客户端看到输出');
  eq(subBlocks[1]?.data?.parentToolId, 'sub-1', '3-4 子行父 id 保留（二级层级）');

  const permEvents = p.push({
    type: 'permission_request', requestId: 'req-1', toolUseId: 'sub-2',
    toolName: 'Bash', input: { command: 'ls' },
  } as any) as any[];
  const perm = permEvents.find(e => e.type === 'permission_request') as any;
  eq(perm?.subagent?.id, 'sub-1', '3-5 审批带子代理 id（从同一事件流派生）');
  eq(perm?.subagent?.title, '审查改动', '3-6 审批带子代理标题（以子代理名义上浮）');
  eq(perm?.sessionId ?? 's-parent', 's-parent', '3-7 会话归属仍是父线程');
  const stored = peekPendingPermissionMeta('req-1');
  eq(stored?.sessionId, 's-parent', '3-8 服务端 meta 的 sessionId 没被子代理改写');
  eq(stored?.agentId, 'hermes', '3-9 服务端 meta 的 agentId 没被子代理改写');
  eq((stored as any)?.subagentId, 'sub-1', '3-10 服务端 meta 记下子代理 id');
} 

// ============= [4] 派生函数与静态接线 =============
console.log('\n[4] 归属派生：单一出口 + 双份类型 + UI 挂载');
{
  const blocks = [
    { id: 'c1', type: 'capability', kind: 'subagent', data: { id: 'sub-1', title: '审查改动' } },
    { id: 'c2', type: 'capability', kind: 'subagent', data: { id: 'sub-2', parentToolId: 'sub-1', title: 'Bash' } },
  ];
  if (traceMod) {
    eq(traceMod.subagentAttributionFor(blocks as any, 'sub-2'), { id: 'sub-1', title: '审查改动' },
      '4-1 从子工具 id 派生出父子代理（唯一出口）');
    eq(traceMod.subagentAttributionFor(blocks as any, 'unknown'), null, '4-2 无归属时返回 null，不猜');
  } else ok(false, '4-0 trace 模块可用');

  const srvTypes = stripComments(read('server/agents/types.ts'));
  const sharedBlocks = stripComments(read('shared/blocks.ts'));
  const frontTypes = stripComments(read('src/types.ts'));
  ok(/subagent\??:\s*\{/.test(srvTypes), '4-3 服务端 AgentEvent 有 subagent 归属字段');
  ok(/subagent\??:\s*\{/.test(sharedBlocks), '4-4 RunEvent 有 subagent 归属字段');
  ok(/subagent\??:\s*\{/.test(frontTypes), '4-5 前端 PermissionRequest 有 subagent 归属字段');
  const chat = stripComments(read('src/components/ChatMessages.tsx'));
  ok(/<SubagentTrace/.test(chat), '4-6 聊天正文挂载 SubagentTrace');
  const trace = stripComments(read('src/components/SubagentTrace.tsx'));
  ok(/data-subagent-input/.test(trace) && /data-subagent-output/.test(trace), '4-7 子代理行展示输入与输出锚点');
  const card = stripComments(read('src/components/PermissionCard.tsx'));
  ok(/data-permission-subagent/.test(card), '4-8 审批卡显示子代理归属锚点');
}

if (failures.length) {
  console.error(`\n[subagent-view] ✗ ${failures.length}/${total} 失败`);
  for (const f of failures) console.error('  - ' + f);
  process.exit(1);
}
console.log(`\n[subagent-view] ✓ ${total}/${total} 全绿`);
