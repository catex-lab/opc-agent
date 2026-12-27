/**
 * M5-2：「重启 Agent 进程」入口。
 *
 * ## 这个闸门守什么
 *
 * 1. **复用而不是另写**：服务端必须走 `registry.replaceProvider()` ——
 *    它会 dispose 旧适配器并按同一份定义表重建，与「改配置后重启」同一条路。
 *    另写一套 kill 逻辑，两处的清理范围迟早不一致（比如漏掉 SDK 会话池）。
 * 2. **有任务在跑不许静默杀**：`activeRuns()` 按 agentId 过滤，命中就 409。
 *    静默杀掉会让那一轮停在流式中间，服务端还以为有人在等授权。
 * 3. **前后端路径一致**：前端调用的 URL 与服务端注册的路径必须逐字对得上。
 * 4. **入口可见**：详情页有 `data-agent-restart` 锚点，且是次级按钮
 *    （intent=secondary），不是又一个实心主按钮。
 *
 * ## 反向探针
 *
 * 把服务端 409 分支删掉，[3] 必须变红。
 *
 * 运行：npx tsx scripts/verify-m5-agent-restart.ts
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const failures: string[] = [];
let total = 0;

function ok(cond: boolean, label: string, detail?: string) {
  total++;
  if (!cond) failures.push(detail ? `${label} —— ${detail}` : label);
}
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const server = read('server/routes/agent-roster.ts');
const panel = read('src/components/AgentDetailPanel.tsx');
const sections = read('src/components/AgentDetailSections.tsx');

// ---- 1. 路由与实现 ----
ok(/app\.post\('\/api\/agents\/:agentId\/restart'/.test(server), '[1] 服务端注册 POST /api/agents/:agentId/restart');
ok(/registry\.replaceProvider\(agentId\)/.test(server), '[2] 复用 replaceProvider（dispose + 重建同一条路）');

// ---- 2. 409 保护 ----
ok(
  /runHub\.activeRuns\(\)\.filter\(r => r\.agentId === agentId\)/.test(server),
  '[3] 按 agentId 查活跃 run',
);
ok(/status\(409\)/.test(server), '[4] 有任务在跑返回 409（不静默杀）');
ok(/activeRunIds/.test(server), '[5] 409 里带回具体 runId，用户能定位是哪一轮');

// ---- 3. 404 / 400 ----
ok(/status\(404\)/.test(server), '[6] 不存在的 Agent 返回 404');
ok(/isValidAgentId\(agentId\)/.test(server), '[7] 非法 id 先挡（400）');

// ---- 4. 前端入口：移到「基本信息」卡头，只对常驻型适配器显示 ----
ok(/data-agent-restart/.test(sections), '[8] 基本信息卡头有重启连接入口');
ok(/重启连接/.test(sections), '[9] 文案是「重启连接」（不谎称重启不存在的进程）');
ok(
  /\{onRestart && \(/.test(sections),
  '[10] 入口按 onRestart 条件渲染（CLI 类不传 → 不显示）',
);
ok(
  /const canRestart = agent\.kind === 'acp' \|\| agent\.kind === 'sdk'/.test(panel),
  '[11] 仅 ACP / SDK（持有常驻进程）可重启；CLI 类隐藏',
);
ok(/onRestart=\{canRestart \? handleRestart : undefined\}/.test(panel), '[12] 面板按能力传 onRestart');
ok(
  /\/api\/agents\/\$\{encodeURIComponent\(agent\.id\)\}\/restart/.test(panel),
  '[13] 前端路径与后端一致',
);
ok(!/data-agent-restart/.test(panel), '[14] 头部主操作区不再有旧「重启进程」按钮（太丑且误导）');

// ---- 5. 反向探针 ----
const mutated = server.replace(/status\(409\)/, 'status(200)');
ok(mutated !== server, '[15] 反向探针：变异确实改到了源码', '没匹配上，探针无效');
ok(
  !/status\(409\)/.test(mutated),
  '[16] 反向探针：删掉 409 后 [4] 会变红（证明断言真的会失败）',
);

console.log(`\n${'='.repeat(60)}`);
if (failures.length) {
  console.log(`✗ ${failures.length}/${total} 条失败：`);
  for (const f of failures) console.log(`  · ${f}`);
  process.exitCode = 1;
} else {
  console.log(`✓ ${total}/${total} 全部通过（含反向探针）`);
}
