import type { Message } from '../types';
import type { Block } from '../../shared/blocks';
import { formatHandledDurationText } from '../../shared/trace';

/**
 * 把一条助手消息的用量格式化成一行小字（P6 成本统计）。
 *
 * ## 为什么「没有数据」必须返回 null 而不是 `0 秒 · $0.00`
 *
 * 三个字段的语义不同、来源也不同（见 `server/agents/types.ts` 的 done 事件）：
 *   - 耗时：适配器自己量的，一定有
 *   - 费用：只有 SDK 适配器拿到平台账单价才有
 *   - token 数：ACP 只有这个，没有费用
 *
 * 所以「这条消息没有费用」和「这条消息花了 0 元」是两回事：前者是
 * 适配器没上报，后者是真的免费。显示 `$0.00` 会把前者伪装成后者，
 * 成本统计当场变成假数据。没有就是没有，整项省掉。
 *
 * ## 耗时段为什么走 formatHandledDurationText（2026-11-20）
 *
 * 这里原来手搓一位小数（`63.7s`），与消息头部的「已处理 1 分 36 秒」并存
 * 时像两种数据（A36 审查意见）。全站回合耗时已收口到 shared/trace 的统一
 * 出口（<1 分按秒、≥1 分分+秒），本行必须跟随。亚秒仍显示 ms —— 那是
 * 「毫秒级调用」的真实量级，秒以下没有更好的单位。
 *
 * 纯函数、不依赖 React —— 验证脚本可以直接 import 它跑断言。
 * locale 缺省 'zh'（界面主语言），旧断言脚本不传参也拿得到稳定输出。
 */
export function formatUsage(
  message: Pick<Message, 'durationMs' | 'cost' | 'tokens'>,
  locale: 'zh' | 'en' = 'zh'
): string | null {
  const parts: string[] = [];

  if (typeof message.durationMs === 'number' && message.durationMs > 0) {
    parts.push(
      message.durationMs < 1000
        ? `${message.durationMs}ms`
        : formatHandledDurationText(message.durationMs, locale) ?? ''
    );
  }

  if (typeof message.cost === 'number' && message.cost > 0) {
    // 正常按分显示；真金白银的小额（<$0.01）也要有所表示，
    // 否则一笔 $0.004 的调用会和「没花钱」看起来一模一样
    parts.push(message.cost < 0.01 ? '<$0.01' : `$${message.cost.toFixed(2)}`);
  }

  if (typeof message.tokens === 'number' && message.tokens > 0) {
    // 2026-12-03：加「本轮」前缀。同一条元信息行现在还要放**上下文占用**
    // （`上下文 1.5%`），两个 token 数字并排时，只写 `14.6k tokens` 会让人
    // 以为那是上下文总量 —— 一个说「这轮花了多少」，一个说「装了多少」，
    // 量级能差十倍。前缀是这一行里唯一能把两者分开的字。
    parts.push(`本轮 ${formatTokenCompact(message.tokens)}`);
  }

  return parts.length > 0 ? parts.join(' · ') : null;
}

/**
 * 紧凑 token 数：`14.6k` / `272k` / `1M`。
 *
 * 与 `formatUsage` 里的老写法（`12.3k tokens`）同一量级口径，但**不带单位词**：
 * 元信息行里已经有「本轮 / 上下文」两个前缀在说明这是什么，再缀 `tokens`
 * 就是三个词讲一件事。
 *
 * 三档进位规则（避免 `1000.0k` 这种没意义的写法）：
 *   - < 1000        → 原样
 *   - < 100000      → 一位小数（`14.6k`）
 *   - < 1000000     → 整数 k（`272k`）
 *   - ≥ 1000000     → M，< 10M 一位小数（`1.5M`），否则整数
 */
export function formatTokenCompact(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n >= 1_000_000) {
    const m = n / 1_000_000;
    return `${m >= 10 ? Math.round(m) : Number(m.toFixed(1))}M`;
  }
  if (n >= 1000) {
    const k = n / 1000;
    return `${k >= 100 ? Math.round(k) : Number(k.toFixed(1))}k`;
  }
  return String(Math.round(n));
}

/** 上下文占用的三档：中性 / 琥珀 / 警戒橙红 */
export type ContextLevel = 'normal' | 'warning' | 'danger';

export interface ContextUsageView {
  used: number;
  /** 只在拿到真实窗口上限时才有 */
  size?: number;
  /** 0–100，一位小数；没有分母时 undefined */
  percent?: number;
  level: ContextLevel;
  /** 元信息行里的片段：`上下文 1.5%` / `上下文 14.6k`（无分母） */
  label: string;
  /** 悬浮详情：完整数字 + 「非本轮消耗」的语义声明 */
  tooltip: string;
}

/**
 * 百分比文案：`1.5%` / `85%` / `100%`（不出现 `85.0%`）。
 *
 * M5：<0.1% 不写 `0%`。0.04% 与真的 0% 是两回事——前者「装了，只是很少」，
 * 后者「没装」。写 `0%` 等于把有数据说成没数据，和 formatUsage 对 `$0.00`
 * 的处理是同一条纪律。窗口极大（1M）而上下文很小时这一段并不罕见。
 */
function percentText(pct: number): string {
  if (pct >= 99.95) return '100%';
  if (pct > 0 && pct < 0.1) return '<0.1%';
  const one = pct.toFixed(1);
  return `${one.endsWith('.0') ? one.slice(0, -2) : one}%`;
}

/**
 * 把「上下文占用」格式化成元信息行的一个片段。
 *
 * ## 为什么没有分母时不画百分比
 *
 * 分母必须来自模型自己声明的窗口上限。拿不到就只报分子（`上下文 14.6k`）——
 * 一个猜出来的百分比会直接决定用户「要不要开新会话」，猜错比不显示更糟。
 *
 * ## 三档阈值（60 / 85）
 *
 * 60% 以下中性：大多数正常会话都在这段，染色只会让人天天看见警报。
 * 60–85% 琥珀：提醒但不打断。
 * 85% 以上警戒橙红：这时候压缩历史/新建会话已经该动手了，Tooltip 里直说。
 *
 * 阈值只影响**颜色**，不影响文案（`85%` 在哪个档都写 `85%`）。
 */
export function formatContextUsage(
  used: number,
  size?: number,
  locale: 'zh' | 'en' = 'zh'
): ContextUsageView | null {
  if (!Number.isFinite(used) || used <= 0) return null;

  const hasSize = typeof size === 'number' && Number.isFinite(size) && size >= used;
  const en = locale === 'en';

  if (!hasSize) {
    return {
      used,
      level: 'normal',
      label: en ? `context ${formatTokenCompact(used)}` : `上下文 ${formatTokenCompact(used)}`,
      tooltip: en
        ? `Context holds ${used.toLocaleString('en-US')} tokens (not this turn's usage). No window limit reported by the current model, so no percentage.`
        : `上下文已装 ${used.toLocaleString('zh-CN')} tokens（非本轮消耗）。当前模型没有声明窗口上限，因此不显示百分比。`,
    };
  }

  const pct = (used / size) * 100;
  const level: ContextLevel = pct >= 85 ? 'danger' : pct >= 60 ? 'warning' : 'normal';
  // M5：Tooltip 先给一眼可读的紧凑整串 `14.6k / 1M (1.5%)`，再给精确数字。
  // 两者都留——紧凑串用于快速判断量级，精确值用于核对；删任一个都会
  // 让「1M 上下文装了 14578」这类场景要么看不懂、要么没法核。
  const compact = `${formatTokenCompact(used)} / ${formatTokenCompact(size)} (${percentText(pct)})`;
  const head = en
    ? `Context ${compact} — ${used.toLocaleString('en-US')} / ${size.toLocaleString('en-US')} tokens, not this turn's usage.`
    : `上下文 ${compact} — ${used.toLocaleString('zh-CN')} / ${size.toLocaleString('zh-CN')} tokens，非本轮消耗。`;
  const hint =
    level === 'danger'
      ? en
        ? ' Close to the window limit — compact the history or start a new session.'
        : '接近窗口上限，建议压缩历史或新建会话。'
      : level === 'warning'
        ? en
          ? ' Past 60% of the window.'
          : '已用超过窗口的 60%。'
        : '';

  return {
    used,
    size,
    percent: pct,
    level,
    label: en ? `context ${percentText(pct)}` : `上下文 ${percentText(pct)}`,
    tooltip: `${head}${hint}`,
  };
}

/**
 * 从块序列里取**最后一条**上下文占用。
 *
 * 为什么取最后一条：一轮里可能多次上报（ACP 每次 `usage_update` 一条），
 * 只有最后一条描述「这一轮结束时装了多少」。取第一条会显示回合刚开始的数字，
 * 取最大值会在中途某次异常上报时永久偏高。
 *
 * 数据不完整（没有 used，或 used 不是正数）一律返回 null ——
 * 宁可这一行不显示，也不显示 `上下文 0%`。
 */
export function lastContextUsage(blocks: readonly Block[] | undefined): ContextUsageView | null {
  if (!blocks) return null;
  for (let i = blocks.length - 1; i >= 0; i--) {
    const b = blocks[i];
    if (!b || b.type !== 'capability' || b.kind !== 'contextUsage') continue;
    const used = Number(b.data.used);
    const rawSize = b.data.size;
    const size = typeof rawSize === 'number' ? rawSize : Number(rawSize);
    return formatContextUsage(used, Number.isFinite(size) ? size : undefined);
  }
  return null;
}
