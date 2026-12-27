/**
 * Agent 名单的统一排序（2026-12-21 设计走查 P1）。
 *
 * ## 为什么单独一个文件
 *
 * 同一份「Agent 该按什么顺序出现」原来在三处各写一套：
 *   · 通讯录：就绪优先 → 显示名 A–Z（中文按拼音）→ id 兜底；
 *   · 模型清单：按 `CATALOG_AGENTS` 的硬编码顺序；
 *   · 启动探测：直接沿用 `/api/agents` 的原序。
 * 三处同屏可见，用户看到的顺序不一致。收成一个纯函数，三处共用同一口径：
 *   **就绪（状态词为「在线」）优先 → 显示名 A–Z（`zh-Hans-CN`）→ id 兜底**。
 *
 * 判「就绪」用 `agentStatusViewOf().key === 'ready'` 而不是
 * `status.availability === 'ready'`：额度受限 / 未验证这类诊断事实会把
 * availability 覆盖成非在线（行尾已是橙字），排序必须与用户看到的词一致。
 */
import { agentStatusViewOf, type RegisteredAgent } from './types';

export interface AgentSortOptions<T> {
  /** 展示名（备注优先等由调用方在访问器里处理） */
  nameOf: (item: T) => string;
  /** 是否就绪（状态词为「在线」）；给了 rankOf 时可不传 */
  readyOf?: (item: T) => boolean;
  /** 更细的分档（数字越小越靠前）；模型清单用「已取到 → 尚未枚举 → 枚举失败」 */
  rankOf?: (item: T) => number;
  /** 同名时的稳定兜底键 */
  idOf: (item: T) => string;
}

/** 就绪/分档优先 → 名称 A–Z（不区分大小写、中文按拼音）→ id 兜底。 */
export function sortAgents<T>(items: readonly T[], opts: AgentSortOptions<T>): T[] {
  const { nameOf, rankOf, idOf } = opts;
  const rank = (item: T): number =>
    rankOf ? rankOf(item) : opts.readyOf ? (opts.readyOf(item) ? 0 : 1) : 1;
  return [...items].sort((a, b) => {
    const ra = rank(a);
    const rb = rank(b);
    if (ra !== rb) return ra - rb;
    const byName = nameOf(a).localeCompare(nameOf(b), 'zh-Hans-CN', { sensitivity: 'base' });
    if (byName !== 0) return byName;
    return idOf(a).localeCompare(idOf(b));
  });
}

/** 名册条目是否「就绪」—— 与通讯录行尾状态词同源。 */
export function agentReadyOf(
  agent: Pick<RegisteredAgent, 'kind' | 'status' | 'diagnostic'>
): boolean {
  return agentStatusViewOf(agent).key === 'ready';
}
