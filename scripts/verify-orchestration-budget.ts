/**
 * 编排预算熔断 + 台账（M2）。
 *
 * ## 这个闸门守什么
 *
 *   A. 解析：缺省 = 不设限；0 / 负数 / 非整数 token **必须报错**（不静默当不限）
 *   B. 判据：token 与金额是「或」；边界取 `>=`（花到上限就停，不是再花一棒）
 *   C. 持久化：预算可保存/覆盖；台账可写入、可 SUM、可按条数截断
 *   D. 接线：每一棒起进程前查预算；流水线收到触顶直接收口；群路由标 blocked；
 *      界面有预算输入与台账面板
 *
 * ## 为什么 B 段要单独钉 `>=`
 *
 * 如果实现写成 `>`，上限 1000 时会允许再跑一棒把花费顶到 1200 —— 用户设的
 * 「最多 1000」变成了「至少 1000」。这个差别在代码里只有一个字符，
 * 在账单上是一个数量级，所以两侧都要断言（999 不停 / 1000 停）。
 *
 * 运行：npx tsx scripts/verify-orchestration-budget.ts
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

const failures: string[] = [];
const checks = { total: 0 };

function ok(cond: boolean, label: string, detail?: string) {
  checks.total++;
  if (!cond) failures.push(detail ? `${label} —— ${detail}` : label);
}

function eq<T>(actual: T, expected: T, label: string) {
  checks.total++;
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) failures.push(`${label}\n      实际: ${a}\n      期望: ${e}`);
}

function src(rel: string): string {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

/** 剥注释，避免「注释里写了预算」被当成实现（与其它闸门同一套纪律） */
function stripComments(code: string): string {
  return code
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1');
}

async function main() {
  const mod = await import(
    pathToFileURL(path.join(ROOT, 'shared', 'orchestration-budget.ts')).href
  );
  const { parseOrchestrationBudget, budgetExceededReason } = mod as {
    parseOrchestrationBudget: (raw: unknown) =>
      | { ok: true; value: { budgetTokens: number | null; budgetCostUsd: number | null } }
      | { ok: false; error: string };
    budgetExceededReason: (
      b: { budgetTokens: number | null; budgetCostUsd: number | null },
      s: { tokens: number; costUsd: number }
    ) => string | null;
  };

  // ================================================ A. 解析
  console.log('\n[A] parseOrchestrationBudget：缺省=不限，0/负数/小数必须报错');
  eq(parseOrchestrationBudget(undefined), { ok: true, value: { budgetTokens: null, budgetCostUsd: null } }, 'A-1 缺省 → 两项都不限');
  eq(parseOrchestrationBudget({}), { ok: true, value: { budgetTokens: null, budgetCostUsd: null } }, 'A-2 空对象 → 两项都不限');
  eq(
    parseOrchestrationBudget({ budgetTokens: 5000, budgetCostUsd: 1.5 }),
    { ok: true, value: { budgetTokens: 5000, budgetCostUsd: 1.5 } },
    'A-3 正常值原样返回'
  );
  eq(parseOrchestrationBudget({ budgetTokens: '2000' }).ok, true, 'A-4 数字字符串可解析（表单输入）');
  ok(!parseOrchestrationBudget({ budgetTokens: 0 }).ok, 'A-5 token=0 必须报错（不能静默当成不限）');
  ok(!parseOrchestrationBudget({ budgetTokens: -5 }).ok, 'A-6 负数必须报错');
  ok(!parseOrchestrationBudget({ budgetTokens: 1.5 }).ok, 'A-7 token 非整数必须报错');
  ok(!parseOrchestrationBudget({ budgetCostUsd: 0 }).ok, 'A-8 金额=0 必须报错');
  ok(!parseOrchestrationBudget({ budgetCostUsd: 'abc' }).ok, 'A-9 非数字必须报错');
  eq(parseOrchestrationBudget({ budgetTokens: '' }), { ok: true, value: { budgetTokens: null, budgetCostUsd: null } }, 'A-10 空串 = 清空上限');

  // ================================================ B. 判据与边界
  console.log('\n[B] budgetExceededReason：或关系 + 边界 >= + 未超不停');
  eq(budgetExceededReason({ budgetTokens: null, budgetCostUsd: null }, { tokens: 9e9, costUsd: 9e9 }), null, 'B-1 没设上限 → 永远不停');
  eq(budgetExceededReason({ budgetTokens: 1000, budgetCostUsd: null }, { tokens: 999, costUsd: 0 }), null, 'B-2 差 1 token → 不停（边界是 >= 不是 >）');
  ok(budgetExceededReason({ budgetTokens: 1000, budgetCostUsd: null }, { tokens: 1000, costUsd: 0 }) !== null, 'B-3 正好到上限 → 停');
  ok(budgetExceededReason({ budgetTokens: 1000, budgetCostUsd: null }, { tokens: 1001, costUsd: 0 }) !== null, 'B-4 超过上限 → 停');
  eq(budgetExceededReason({ budgetTokens: null, budgetCostUsd: 1 }, { tokens: 0, costUsd: 0.99 }), null, 'B-5 金额差一点 → 不停');
  ok(budgetExceededReason({ budgetTokens: null, budgetCostUsd: 1 }, { tokens: 0, costUsd: 1 }) !== null, 'B-6 金额到上限 → 停');
  ok(
    budgetExceededReason({ budgetTokens: 100, budgetCostUsd: 1 }, { tokens: 0, costUsd: 2 }) !== null,
    'B-7 或关系：金额超了即使 token 没超也停'
  );
  ok(
    budgetExceededReason({ budgetTokens: 100, budgetCostUsd: 1 }, { tokens: 200, costUsd: 0 }) !== null,
    'B-8 或关系：token 超了即使金额没超也停'
  );
  ok(
    /1000/.test(budgetExceededReason({ budgetTokens: 1000, budgetCostUsd: null }, { tokens: 1000, costUsd: 0 }) ?? ''),
    'B-9 原因里带出实际数字（用户要知道差多少）'
  );

  // ================================================ C. 持久化（临时库）
  console.log('\n[C] 临时库真读写：预算保存/覆盖 + 台账 SUM + 条数截断');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opc-orch-budget-'));
  process.env.OPC_DATA_DIR = dir;
  const db = (await import(pathToFileURL(path.join(ROOT, 'server', 'db.ts')).href)) as any;
  const now = new Date().toISOString();
  const session = db.createSession({
    id: 'sess-verify-budget', title: 't', model: '', agent_id: null, sdk_session_id: null,
    kind: 'group', agent_ids: '["a"]', orchestration: 'dispatch', cwd: null,
    reasoning_effort: null, scenario_id: null, system_prompt: null,
    created_at: now, updated_at: now,
  });
  eq(db.getOrchestrationBudget(session.id), { budgetTokens: null, budgetCostUsd: null }, 'C-1 没配过 → 两项 null');
  db.saveOrchestrationBudget(session.id, { budgetTokens: 1000, budgetCostUsd: 0.5 });
  eq(db.getOrchestrationBudget(session.id), { budgetTokens: 1000, budgetCostUsd: 0.5 }, 'C-2 保存后读回');
  db.saveOrchestrationBudget(session.id, { budgetTokens: 2000, budgetCostUsd: null });
  eq(db.getOrchestrationBudget(session.id), { budgetTokens: 2000, budgetCostUsd: null }, 'C-3 覆盖（含清空金额）');
  db.insertOrchestrationLedger({ id: 'l1', session_id: session.id, run_id: 'r1', member_id: 'm1', stage_id: 's1', agent_id: 'a', phase: 'stage', status: 'ok', tokens: 300, cost_usd: 0.1, duration_ms: 1200 });
  db.insertOrchestrationLedger({ id: 'l2', session_id: session.id, run_id: 'r2', member_id: null, stage_id: null, agent_id: 'a', phase: 'work', status: 'error', tokens: null, cost_usd: null, duration_ms: null });
  eq(db.getOrchestrationSpend(session.id), { tokens: 300, costUsd: 0.1 }, 'C-4 台账 SUM 忽略 null 行');
  eq(db.listOrchestrationLedger(session.id).length, 2, 'C-5 明细条数');
  eq(db.listOrchestrationLedger(session.id, 1).length, 1, 'C-6 limit 生效（面板只拉最近 N 条）');

  // 反向探针：换一个会话必须从 0 开始，SUM 不能串会话
  const other = db.createSession({
    id: 'sess-verify-budget-2', title: 't2', model: '', agent_id: null, sdk_session_id: null,
    kind: 'group', agent_ids: '["a"]', orchestration: 'dispatch', cwd: null,
    reasoning_effort: null, scenario_id: null, system_prompt: null,
    created_at: now, updated_at: now,
  });
  eq(db.getOrchestrationSpend(other.id), { tokens: 0, costUsd: 0 }, 'C-7 反向探针：另一个会话的累计必须为 0');

  // ================================================ D. 接线
  console.log('\n[D] 接线：起进程前查预算 / 流水线收口 / 群路由 blocked / 界面入口');
  const runner = stripComments(src('server/turn-runner.ts'));
  ok(/budgetReason\(\)/.test(runner), 'D-1 执行层有预算判据');
  ok(
    runner.indexOf('budgetReason()') < runner.indexOf('const messageId = randomUUID()'),
    'D-2 判据在**建消息/起进程之前**（否则已经花了钱才拦）'
  );
  ok(/isBudgetExceeded/.test(runner), 'D-3 TurnRunner 暴露触顶状态给调用方');
  // 2026-12-12：⑦ 后每一棒走同事务的「台账 + 回滚点」落库，
  // 旧的单表写入已移除；钉住新出口，避免以后有人退回单表写入而断言还绿。
  ok(/db\.insertLedgerAndCheckpoint\(/.test(runner), 'D-4 每一棒写台账（与回滚点同事务）');

  const pipeline = stripComments(src('server/pipeline.ts'));
  ok(/budgetExceeded/.test(pipeline), 'D-5 流水线识别预算触顶');
  ok(
    pipeline.indexOf('budgetExceeded') < pipeline.indexOf('judgeStage(stage, runs, deps)'),
    'D-6 触顶判断在 judgeStage 之前（否则会走退回重试，白跑）'
  );

  const groupRoute = stripComments(fs.readdirSync('server/routes/chat')
    .map(f => src('server/routes/chat/' + f)).concat(src('server/routes/chat.ts')).join('\n'));
  ok(/isBudgetExceeded\(\)/.test(groupRoute), 'D-7 群路由读取触顶状态');
  ok(/'blocked'/.test(groupRoute), 'D-8 触顶把任务标成 blocked（不是 stopped）');

  const sessionsRoute = stripComments(src('server/routes/sessions.ts'));
  ok(/orchestration-ledger/.test(sessionsRoute), 'D-9 台账读取端点存在');
  ok(/parseOrchestrationBudget/.test(sessionsRoute), 'D-10 配置路由复用同一份解析');

  const dialog = stripComments(src('src/components/GroupOrchestrationDialog.tsx'));
  ok(/data-orch-budget-tokens/.test(dialog), 'D-11 界面有 token 上限输入');
  ok(/data-orch-budget-cost/.test(dialog), 'D-12 界面有金额上限输入');
  ok(/data-orch-ledger/.test(dialog), 'D-13 界面有台账面板');
  ok(/orchestration-ledger/.test(dialog), 'D-14 台账面板真的拉那个端点');

  // ================================================ 汇总
  console.log(`\n结果：${checks.total - failures.length}/${checks.total} 通过`);
  if (failures.length > 0) {
    console.log('\n失败项：');
    for (const f of failures) console.log(`  ✗ ${f}`);
    process.exitCode = 1;
  } else {
    console.log('全部通过');
  }
}

main().catch(err => {
  console.error('闸门自身异常：', err);
  process.exitCode = 1;
});
