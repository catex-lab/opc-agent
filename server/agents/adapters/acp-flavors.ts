/**
 * ACP Flavor：纯净协议层与各家怪癖之间的隔离层（C2）。
 *
 * ## 为什么不直接 if (agentId)
 *
 * `adapters/acp.ts` 已经挂了 Hermes 与 DeepSeek Harness 两家，第三家进来时
 * 如果继续在 mapUpdate 里加分支，它会长成 T3 Code 那个 12k 行巨石的形状。
 * 参照 T3 Code 审查 §7-5：协议层只说标准话，每家差异放进一个 flavor 对象。
 * 编排层与 UI 永远只看到统一事件，不认识任何厂商名。
 *
 * ## 钩子语义
 *
 * - `normalizeSessionUpdate`：把非标准形状改成标准形状；返回 null = 这条不用管。
 * - `ignoreSessionUpdate`：明确要求丢的无主更新（丢之前仍走 raw，A111 一条不丢）。
 * - `extractContextUsage`：从 usage_update 抽 {used,size}；抽不出就退回 raw。
 * - `extractSubagentUpdate`：子代理层级信息；抽不出就退回 raw。
 * - `requiresSignIn` / `rewriteUserText`：错误归因与原生斜杠命令（预留接线位）。
 *
 * 默认 VANILLA 只做标准协议的事：**不按名字猜任何一家的特殊行为**。
 * 目前两家都用 vanilla + 自己的 id；真出现差异时只改这里，不动协议层。
 */
export type Json = Record<string, unknown>;

export interface AcpFlavor {
  readonly id: string;
  normalizeSessionUpdate?(update: Json): Json | null;
  ignoreSessionUpdate?(kind: string): boolean;
  extractContextUsage?(update: Json): { used: number; size: number } | null;
  extractSubagentUpdate?(update: Json): Json | null;
  requiresSignIn?(message: string): boolean;
  rewriteUserText?(text: string): string;
}

const numberOrNull = (v: unknown): number | null => {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

/**
 * C5：把协议原文里的输入/输出压成一行可读文本。
 *
 * 只认明确字段（input / output 等），没有就留 undefined —— 子代理界面上
 * 「未提供」是事实，编一段空字符串冒充输入则是假证据。
 */
const textField = (v: unknown): string | undefined => {
  if (typeof v === 'string' && v) return v;
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  if (v && typeof v === 'object') {
    try {
      const s = JSON.stringify(v);
      return s && s !== '{}' ? s : undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
};

export const VANILLA: AcpFlavor = {
  id: 'vanilla',
  normalizeSessionUpdate: update => update,
  ignoreSessionUpdate: () => false,
  extractContextUsage: update => {
    const used = numberOrNull(update.used);
    const size = numberOrNull(update.size);
    return used === null || size === null ? null : { used, size };
  },
  extractSubagentUpdate: update => {
    const parent = update.parentToolId ?? update.parent_tool_use_id ?? update.parentId;
    const input = textField(update.input ?? update.rawInput ?? update.prompt);
    const output = textField(update.output ?? update.message);
    return {
      id: String(update.subagentId ?? update.id ?? ''),
      status: String(update.status ?? 'unknown'),
      ...(update.title ? { title: String(update.title) } : {}),
      ...(typeof parent === 'string' && parent ? { parentToolId: parent } : {}),
      ...(input ? { input } : {}),
      ...(output ? { output } : {}),
    };
  },
  requiresSignIn: () => false,
  rewriteUserText: text => text,
};

const FLAVORS: Readonly<Record<string, AcpFlavor>> = {
  hermes: { ...VANILLA, id: 'hermes' },
  'deepseek-harness': { ...VANILLA, id: 'deepseek-harness' },
};

/** 没登记的 Agent 走 vanilla —— 不猜、不降级成「不支持」，只是按协议原文处理。 */
export function flavorFor(agentId: string): AcpFlavor {
  return FLAVORS[agentId] ?? VANILLA;
}
