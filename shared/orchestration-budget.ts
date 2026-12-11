/**
 * 编排预算的纯逻辑（M2）。
 *
 * 抽出来的理由和 `formatUsage` 一样：判据必须能被闸门直接 import 跑断言。
 * 埋在 `turn-runner` 里的话，闸门只能对着源码做字符串断言 —— 那种断言
 * 在函数搬家、改名、加一行注释时成批假红，而且证明不了「边界到底怎么判」。
 *
 * 这里不 import 任何 server 模块，前端/服务端/闸门都能用。
 */

export interface OrchestrationBudget {
  /** token 上限。null = 不设限（不是 0 —— 0 是「一分都不许花」） */
  budgetTokens: number | null;
  /** 金额上限（美元）。null = 不设限 */
  budgetCostUsd: number | null;
}

export interface OrchestrationSpend {
  tokens: number;
  costUsd: number;
}

export const NO_BUDGET: OrchestrationBudget = { budgetTokens: null, budgetCostUsd: null };

/**
 * 解析请求体里的 `budget`。
 *
 * 三态与仓库其它可选字段一致：
 *   - 缺省 / null / 空串 → 两项都 null（不设限）
 *   - 正数               → 原值（token 必须是整数）
 *   - 0 / 负数 / NaN     → **报错**，不静默当成「不设限」
 *
 * 最后一条是关键：用户把上限设成 0 的意思是「别再花钱了」，
 * 静默当成不设限，他会看到「明明设了 0 怎么还在花」。
 */
export function parseOrchestrationBudget(
  raw: unknown
):
  | { ok: true; value: OrchestrationBudget }
  | { ok: false; error: string } {
  const body =
    raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};

  const pick = (v: unknown): number | null | 'invalid' => {
    if (v === undefined || v === null || v === '') return null;
    const n = Number(v);
    if (!Number.isFinite(n) || n <= 0) return 'invalid';
    return n;
  };

  const tokens = pick(body.budgetTokens);
  if (tokens === 'invalid') return { ok: false, error: '预算 token 上限必须是正数' };
  if (tokens !== null && !Number.isInteger(tokens)) {
    return { ok: false, error: '预算 token 上限必须是整数' };
  }

  const cost = pick(body.budgetCostUsd);
  if (cost === 'invalid') return { ok: false, error: '预算金额上限必须是正数（美元）' };

  return { ok: true, value: { budgetTokens: tokens, budgetCostUsd: cost } };
}

/**
 * 是否已经触顶。返回一句人话原因，没触顶返回 null。
 *
 * 边界取 `>=`：上限 1000 token 的含义是「最多花 1000」，花到 1000 就该停，
 * 不是「可以再花一棒把 1000 用超」。
 *
 * 两个上限是**或**的关系：任一触顶即停。只卡 token 会漏掉按金额计费的通道，
 * 只卡金额会漏掉没有账单价的 ACP/CLI。
 */
export function budgetExceededReason(
  budget: OrchestrationBudget,
  spend: OrchestrationSpend
): string | null {
  if (budget.budgetTokens == null && budget.budgetCostUsd == null) return null;
  if (budget.budgetTokens != null && spend.tokens >= budget.budgetTokens) {
    return `已用 ${spend.tokens} token，达到上限 ${budget.budgetTokens}`;
  }
  if (budget.budgetCostUsd != null && spend.costUsd >= budget.budgetCostUsd) {
    return `已花费 $${spend.costUsd.toFixed(4)}，达到上限 $${budget.budgetCostUsd}`;
  }
  return null;
}
