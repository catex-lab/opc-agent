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
 * - `supportsEphemeralProbeSession`：允许用临时会话探模型清单（默认 true）。
 * - `probeModelsViaCli`：比开会话便宜的 CLI 枚举；返回 null = 这条路不通。
 * - `extractModelsFromMeta`：`session/new` 里非标准字段的兜底抽取。
 *
 * 默认 VANILLA 只做标准协议的事：**不按名字猜任何一家的特殊行为**。
 * 目前两家都用 vanilla + 自己的 id；真出现差异时只改这里，不动协议层。
 */
export type Json = Record<string, unknown>;

/**
 * 一条「模型元信息」：flavor 钩子的产出形状。
 *
 * 刻意不是 `ModelRoute`：钩子只负责把厂商原文读出来，归一（provider 归属、
 * origin、去重）留给 `extractAcpModels` 一处做 —— 否则每家 flavor 各归一一次，
 * 同一份清单会长出几种形状。
 */
export interface AcpModelMeta {
  modelId: string;
  providerId?: string;
  name?: string;
  description?: string;
  /** 展示分组（厂商自己的 provider 分组名） */
  group?: string;
}

/** `probeModelsViaCli` 的入参：只给必要信息，不把适配器实例交给 flavor。 */
export interface AcpProbeContext {
  agentId: string;
  /** 解析到的可执行文件路径；null = 本机没找到 CLI */
  executable: string | null;
  /** 探测预算（默认 20s）；flavor 自己起的子进程也必须遵守 */
  timeoutMs: number;
}

export interface AcpFlavor {
  readonly id: string;
  normalizeSessionUpdate?(update: Json): Json | null;
  ignoreSessionUpdate?(kind: string): boolean;
  extractContextUsage?(update: Json): { used: number; size: number } | null;
  extractSubagentUpdate?(update: Json): Json | null;
  requiresSignIn?(message: string): boolean;
  rewriteUserText?(text: string): string;
  /**
   * 是否允许「起一个临时会话只为读模型清单」。
   *
   * 默认 true —— 只读、cwd=tmpdir、mcpServers=[]，不碰用户项目。
   * 若某家 flavor 的 session/new 有明显副作用（例如会写自家配置），置 false，
   * 探测就只能退回「复用常驻会话」或「CLI 枚举」，不会硬闯。
   */
  supportsEphemeralProbeSession?: boolean;
  /** CLI 枚举优先于开会话（便宜、不产生会话）；拿不到返回 null，由调用方降级。 */
  probeModelsViaCli?(ctx: AcpProbeContext): Promise<AcpModelMeta[] | null>;
  /** 从 `session/new` 的非标准字段里抽模型；标准 configOptions 由协议层统一处理。 */
  extractModelsFromMeta?(sessionResult: Json): AcpModelMeta[];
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
  /**
   * 鉴权失败的判据（协议层通用，不猜厂商）。
   *
   * 这个钩子原来恒 false、也没有调用方（预留位）。临时探测会话上线后它第一次
   * 真正生效：探测失败时据此把「需要登录」与「桥坏了」分开 —— 前者要引导用户
   * 登录，后者要报错，混成一句「获取失败」等于把两种药方搅成一句废话。
   *
   * 只认明确的鉴权字样：`401` / `unauthorized` / `authentication required` /
   * `not logged in`。不把「没找到可执行文件」「超时」误判成鉴权问题。
   */
  requiresSignIn: message =>
    /\b(401|unauthorized|unauthenticated|not authenticated|authentication required|auth required|please (?:log|sign)\s?in|not logged in|login required)\b/i
      .test(message ?? ''),
  rewriteUserText: text => text,
  supportsEphemeralProbeSession: true,
  // 默认不猜非标准字段：标准 configOptions / availableModels 已覆盖协议层能拿到的一切。
  extractModelsFromMeta: () => [],
};

const FLAVORS: Readonly<Record<string, AcpFlavor>> = {
  hermes: { ...VANILLA, id: 'hermes' },
  'deepseek-harness': { ...VANILLA, id: 'deepseek-harness' },
};

/** 没登记的 Agent 走 vanilla —— 不猜、不降级成「不支持」，只是按协议原文处理。 */
export function flavorFor(agentId: string): AcpFlavor {
  return FLAVORS[agentId] ?? VANILLA;
}
