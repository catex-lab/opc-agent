/**
 * M5-1：待授权卡必须按 runId 收敛，不能只按 sessionId。
 *
 * ## 要证明的事
 *
 * 同一会话同时跑两轮（「立即发送」打断重做 / 群聊多成员并行）时，
 * 先结束的那一轮**不许**把后一轮还在等的卡一起摘掉 —— 卡没了、服务端
 * 还在等答复，用户点「允许」时那边已经没人接，且界面上完全看不出。
 *
 * 场景（全部在同一个 store 单例里顺序跑）：
 *   1. s1/r1 与 s1/r2 两张卡 → 结束 r1 → 只剩 r2
 *   2. s1 的卡缺 runId（老服务端）→ 结束 r1 时仍按会话级摘掉（不许变成僵尸卡）
 *   3. 别的会话（s2/r2）永远不受影响
 *
 * ## 反向探针
 *
 * 静态：把 `it.runId !== runId` 这行判断从源码里去掉，判定必须变红。
 *
 * 运行：npx tsx scripts/verify-m5-permission-run-scope.ts
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
// 静态导入：动态 `await import()` 在 tsx 下会拿到另一个模块实例，
// push 与 getSnapshot 不在同一份 items 上（本轮实测：断言全空、[3] 假绿）。
import { push, markSessionEnded, getSnapshot } from '../src/permissions/permissionStore.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const failures: string[] = [];
let total = 0;

function ok(cond: boolean, label: string, detail?: string) {
  total++;
  if (!cond) failures.push(detail ? `${label} —— ${detail}` : label);
}

// push / markSessionEnded / getSnapshot 已在文件顶部静态导入

function req(requestId: string, sessionId: string) {
  return {
    requestId,
    toolUseId: `tu-${requestId}`,
    toolName: 'Bash',
    input: {},
    sessionId,
    timestamp: Date.now(),
  };
}

const ids = () => getSnapshot().items.map(i => i.request.requestId).sort();

// ---- 1. 同会话两轮：只摘本轮 ----
push(req('r1-card', 's1'), 'single', Date.now(), 'run-1');
push(req('r2-card', 's1'), 'single', Date.now(), 'run-2');
ok(ids().join(',') === 'r1-card,r2-card', '[1] 两张卡都入队', ids().join(','));

markSessionEnded('s1', 'run-1');
ok(ids().join(',') === 'r2-card', '[2] 结束 run-1 只摘它自己的卡，run-2 的卡还在', ids().join(','));

// ---- 2. 缺 runId 的卡按会话级收敛（不许变成僵尸卡）----
push(req('legacy-card', 's1'), 'single', Date.now());
markSessionEnded('s1', 'run-2');
ok(
  !ids().includes('legacy-card'),
  '[3] 缺 runId 的卡在会话收尾时仍被摘掉（不伪造 runId 的代价可控）',
  ids().join(','),
);

// ---- 3. 别的会话不受影响 ----
push(req('s2-card', 's2'), 'single', Date.now(), 'run-9');
markSessionEnded('s1', 'run-1');
ok(ids().includes('s2-card'), '[4] 收尾 s1 不动 s2 的卡', ids().join(','));

// ---- 4. 静态契约 + 反向探针 ----
const srcPath = path.join(ROOT, 'src/permissions/permissionStore.ts');
const src = fs.readFileSync(srcPath, 'utf8');
ok(/it\.runId !== runId/.test(src), '[5] 源码里有「跨轮不摘」的判断');
ok(
  /export function markSessionEnded\(sessionId: string, runId\?: string\)/.test(src),
  '[6] markSessionEnded 接受可选 runId（向后兼容老调用方）',
);

const mutated = src.replace(/\s*if \(runId && it\.runId && it\.runId !== runId\) continue;/, '');
ok(mutated !== src, '[7] 反向探针：变异确实删掉了那行判断', '正则没匹配上，探针无效');
ok(
  !/it\.runId !== runId/.test(mutated),
  '[8] 反向探针：删掉判断后 [5] 会变红（证明断言真的会失败）',
);

console.log(`\n${'='.repeat(60)}`);
if (failures.length) {
  console.log(`✗ ${failures.length}/${total} 条失败：`);
  for (const f of failures) console.log(`  · ${f}`);
  process.exitCode = 1;
} else {
  console.log(`✓ ${total}/${total} 全部通过（含反向探针）`);
}
