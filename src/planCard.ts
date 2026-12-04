/**
 * 计划确认卡的数据契约与脚本编译（期二）。
 *
 * ## 为什么单独一个模块
 * 计划卡的价值在「确认前不发执行请求」——所以编辑、校验、编译必须全在前端
 * 纯函数里做完，服务端拿到的已经是确定的脚本。把契约集中在这里，闸门可以
 * 不启浏览器就把「删条目/换 Agent/改标题」的语义钉死，UI 只是这份契约的壳。
 *
 * ## 数据形态
 * 一条 PlanItem = 一个子任务：{ title, agentId, workDir?, note? }。
 * **刻意没有 dependsOn**：依赖第一版只作为 note 文案展示，不建 DAG
 * （编排模式仍从现有六种里选，见 PLAN-GROUP-WORKSPACE §4.2）。
 *
 * ## 安全口径
 * 脚本里的每个字符串都过 jsString()，防止用户在标题里写引号/换行把脚本
 * 语法打断——这是「用户自己写的东西」也要防爆的基本功，不是安全边界。
 */

export interface PlanItem {
  title: string;
  agentId: string;
  workDir?: string;
  note?: string;
}

/** 转义成 JSON 字符串字面量：既是合法 JS 字面量，又不会被注入换行/引号打断 */
function jsString(value: string): string {
  return JSON.stringify(value);
}

/** 去掉首尾空白；非字符串一律空串（编辑框可能给 undefined） */
function str(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * 清洗用户编辑后的条目。
 *
 * - 标题为空 → 丢弃（空条目不该进入执行）
 * - agentId 不在可用成员里 → 丢弃（脚本里 assign 一个不存在的 id 只会失败）
 * - 每个成员最多一条（与 leader 模式 parseLeaderPlan 的去重口径一致）
 * - workDir / note 只在非空时保留
 */
export function normalizePlanItems(
  raw: unknown,
  memberIds: readonly string[]
): PlanItem[] {
  if (!Array.isArray(raw)) return [];
  const allowed = new Set(memberIds);
  const seen = new Set<string>();
  const out: PlanItem[] = [];

  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const record = entry as Record<string, unknown>;
    const title = str(record.title);
    const agentId = str(record.agentId);
    if (!title || !agentId || !allowed.has(agentId) || seen.has(agentId)) continue;
    seen.add(agentId);

    const item: PlanItem = { title, agentId };
    const workDir = str(record.workDir);
    const note = str(record.note);
    if (workDir) item.workDir = workDir;
    if (note) item.note = note;
    out.push(item);
  }
  return out;
}

/** 一条任务的下发文案：把工作区和备注带进去，别让这些信息在编译中蒸发 */
export function planItemPrompt(item: PlanItem): string {
  const parts = [item.title];
  if (item.workDir) parts.push(`工作区：${item.workDir}`);
  if (item.note) parts.push(`备注：${item.note}`);
  return parts.join('\n');
}

/**
 * 把计划编译成 /api/workflow/run 可执行的脚本。
 *
 * 每条 assign 用 JSON.stringify 生成字面量，杜绝标题里的引号/换行破坏语法；
 * 不引入 dependsOn / Promise 链——所有条目并行（与 leader 模式一致）。
 * items 为空返回 null：调用方据此拦下「空计划确认」。
 */
export function compilePlanToScript(items: readonly PlanItem[]): string | null {
  if (items.length === 0) return null;
  const lines = [
    'export default async function run(ctx) {',
    `  const results = await Promise.all([`,
    ...items.map(item => `    ctx.assign(${jsString(item.agentId)}, ${jsString(planItemPrompt(item))}),`),
    '  ]);',
    '',
    '  ctx.note(' + jsString(`计划完成：${items.length} 个子任务`) + ');',
    '  return {',
    '    ok: results.every(r => !r.error),',
    '    summary: results.map(r => ({ agent: r.agentId, chars: r.text.length })),',
    '  };',
    '}',
    '',
  ];
  return lines.join('\n');
}

/**
 * 从成员列表生成初始计划（服务端 /api/workflow/plan 用）。
 * 机械拆成「每人一条」是刻意的：这是给用户改的草稿，不是替用户做决定。
 */
export function seedPlanFromMembers(
  memberIds: readonly string[],
  task: string
): PlanItem[] {
  const cleanTask = str(task);
  const seen = new Set<string>();
  const out: PlanItem[] = [];
  for (const id of memberIds) {
    const agentId = str(id);
    if (!agentId || seen.has(agentId)) continue;
    seen.add(agentId);
    out.push({
      title: cleanTask ? `${cleanTask}（${agentId}）` : `子任务：${agentId}`,
      agentId,
    });
  }
  return out;
}
