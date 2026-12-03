import type { AgentEvent } from './types';

/**
 * 「上下文占用」的唯一合成出口（2026-12-03）。
 *
 * ## 这个数是什么、不是什么
 *
 * `contextUsage` 回答的是「**此刻这个会话的上下文里装了多少 token**」，
 * 分母是模型的窗口上限。它**不是**本轮消耗：本轮消耗是 `usage.tokens`
 * （输入+输出，跨多次工具调用累加），两者量级能差十倍，混用会让
 * 「花了 14.6k」和「上下文装了 900k」变成同一个数字。
 *
 * ## 为什么必须是「最后一次请求」的输入侧
 *
 * 各家 SDK 在回合结束时给的 usage 是**整轮累计**（Claude 的 `result.usage`
 * 是这轮所有 API 调用的求和，Codex 的 `turn.completed.usage` 同理）。
 * 一轮里只要有两次工具调用，`cache_read_input_tokens` 就会被算两遍 ——
 * 一个真实占用 10 万 token 的会话能算出 80 万，分母 100 万时直接显示
 * 「已用 80%」并亮红灯。**假分子和假分母一样有毒**，所以：
 *
 *   - `used` 只认**最后一次**请求的输入侧：`input + cache_creation + cache_read`；
 *   - **不加** `output`（输出是下一轮才进上下文的）；
 *   - **不跨轮累加**。
 *
 * ## 为什么没有 size 就不发 size
 *
 * 沿用 ACP `usage_update` 的原则：分母必须来自模型自己声明的窗口上限
 * （models.dev 的 `limit.context` / codex 的 `context_window` / pi 的
 * context 列）。拿不到就只发 `used`，前端显示「上下文 14.6k」而**不画
 * 百分比、不画进度条** —— 没有分母的进度条只能靠猜，猜出来的百分比
 * 会直接决定用户「要不要开新会话」这个动作。
 */

export interface ContextUsageParts {
  /** 最后一次请求的输入侧 token（**不含** output） */
  inputTokens?: number;
  /** Anthropic 系的 prompt cache 写入量，属于输入侧 */
  cacheCreationTokens?: number;
  /** Anthropic 系的 prompt cache 读取量，属于输入侧 */
  cacheReadTokens?: number;
  /** 当前模型的上下文窗口上限；来源必须是模型自己声明的 */
  size?: number;
}

export interface ContextUsage {
  used: number;
  /** 只有拿到真实上限才有这个字段 */
  size?: number;
}

/** 非负整数才收；负数 / NaN / 字符串一律当 0（宁可少算，不算出负数） */
function pos(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0;
}

/**
 * 合成上下文占用。三个输入侧字段全为 0 时返回 `null` ——
 * 「没拿到」和「占用 0 token」是两件事，后者不存在（至少有个系统提示词）。
 */
export function buildContextUsage(parts: ContextUsageParts): ContextUsage | null {
  const used = pos(parts.inputTokens) + pos(parts.cacheCreationTokens) + pos(parts.cacheReadTokens);
  if (used <= 0) return null;

  const size = pos(parts.size);
  // 分母比分子还小 ⇒ 那个 size 不可能是这个模型的窗口（多半是切过模型、
  // 或者目录里的元数据过期）。宁可不给分母，也不给一个「已用 180%」的假进度。
  if (size <= 0 || size < used) return { used };
  return { used, size };
}

/**
 * 包成 capability 事件。
 *
 * `data` 里**只放** used/size：投影器原样透传，任何额外的 cost / tokens
 * 字段都会在界面上被当成成本数据读（12000 token 显示成 $12000 的旧坑）。
 */
export function contextUsageEvent(usage: ContextUsage): AgentEvent {
  return {
    type: 'capability',
    kind: 'contextUsage',
    data: usage.size ? { used: usage.used, size: usage.size } : { used: usage.used },
  };
}
