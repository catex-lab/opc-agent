/**
 * 会话控制能力（C1）—— 「这个宿主能不能做到某件事」的唯一口径。
 *
 * ## 与 `shared/capabilities.ts` 不是一回事
 *
 * 那份是**过程能力**：这一轮真的吐出了 thinking / tool / usage 哪些事件。
 * 这份是**会话控制能力**：能否中途插话、回滚、分叉、投影子代理、拿到 plan、
 * 读上下文占用、切模式、接 MCP、注入指令。
 *
 * 两者同名近义，混起来就会出现「看到 thinking 块就以为能回滚」的假绿。
 * 所以字段不复用、键集不交叉，`contextUsage` 也不得被算成成本能力
 * （ACP 报的是上下文占用，本轮 `usage.tokens` 是消耗，语义不同）。
 *
 * ## 三态，不给布尔
 *
 * `supported` / `unsupported` / `unknown` + 人话原因。
 * 关键防御：**裸 `true` 一律归为 unknown** —— 硬编码 true 是假控件的源头，
 * 界面据此画出来的按钮点下去什么也不会发生。拿不到证据就说不知道。
 *
 * 能力由适配层按自己手里的运行时对象声明（SDK 是否真有该参数、协议是否
 * 真发了该事件、扩展表是否真有挂载方式），不按名字猜。
 */
export type SessionCapability =
  | 'steer'
  | 'rollback'
  | 'fork'
  | 'subagent'
  | 'plan'
  | 'contextUsage'
  | 'mode'
  | 'commands'
  | 'compaction'
  | 'diff'
  | 'terminal'
  | 'mcp'
  | 'injection';

/** 稳定顺序：按「对会话的侵入性」从轻到重，UI 与闸门共用 */
export const SESSION_CAPABILITIES: readonly SessionCapability[] = [
  'steer',
  'rollback',
  'fork',
  'subagent',
  'plan',
  'contextUsage',
  'mode',
  // B1：原生旁流四件套。拿不到证据就 unknown —— 不按 Agent 名字猜。
  'commands',
  'compaction',
  'diff',
  'terminal',
  'mcp',
  'injection',
];

export type CapabilityState = 'supported' | 'unsupported' | 'unknown';

/** 证据来自哪里。UI 可以把来源一并说出口，避免「谁说的」不明。 */
export type CapabilitySource = 'runtime' | 'protocol' | 'extension' | 'unverified';

export interface CapabilityDecl {
  state: CapabilityState;
  /** 人话原因。unknown / unsupported 必填；supported 也建议写清依据。 */
  reason: string;
  source: CapabilitySource;
}

export type SessionCapabilities = Record<SessionCapability, CapabilityDecl>;

/**
 * 适配层传进来的形状故意宽松：允许只给三态字符串、只给对象、给裸布尔。
 * 宽松是为了让「错误形状」在归一函数里被**显式降级**，而不是在调用点抛异常
 * 或悄悄透传到界面变成假控件。
 */
export type CapabilityInput = Partial<
  Record<SessionCapability, CapabilityState | CapabilityDecl | boolean | null | undefined>
>;

const REASONS = {
  missing: '尚未从运行时协商得到该能力的证据',
  bareBoolean: '只拿到布尔值，不构成可信证据，按未知处理',
  malformed: '声明形状无法识别，按未知处理',
  invalidState: '声明的能力状态不在三态之内，按未知处理',
} as const;

function isDecl(value: unknown): value is CapabilityDecl {
  if (!value || typeof value !== 'object') return false;
  const v = value as Partial<CapabilityDecl>;
  return v.state === 'supported' || v.state === 'unsupported' || v.state === 'unknown';
}

function isState(value: unknown): value is CapabilityState {
  return value === 'supported' || value === 'unsupported' || value === 'unknown';
}

/**
 * 把局部声明补全成完整键集。
 *
 * 不合法的取值一律降为 unknown 并给出原因 —— 宁可界面显示「未知」，
 * 也不能让一个 `true` 变成用户以为能按的按钮。
 */
export function normalizeSessionCapabilities(input: CapabilityInput = {}): SessionCapabilities {
  const out = {} as SessionCapabilities;
  for (const key of SESSION_CAPABILITIES) {
    const raw = input?.[key];
    if (isDecl(raw)) {
      out[key] = {
        state: raw.state,
        reason: typeof raw.reason === 'string' && raw.reason.trim().length > 0
          ? raw.reason
          : raw.state === 'supported' ? '已由适配层确认可用' : REASONS.malformed,
        source: raw.source ?? 'unverified',
      };
    } else if (isState(raw)) {
      out[key] = {
        state: raw,
        reason: raw === 'supported' ? '已由适配层确认可用' : REASONS.missing,
        source: 'unverified',
      };
    } else if (typeof raw === 'boolean') {
      // 这是整份契约最重要的防线：布尔不能表述「不知道」，因此不能当能力值用。
      out[key] = { state: 'unknown', reason: REASONS.bareBoolean, source: 'unverified' };
    } else {
      out[key] = {
        state: 'unknown',
        reason: raw == null ? REASONS.missing : REASONS.invalidState,
        source: 'unverified',
      };
    }
  }
  return out;
}

/** 只有明确 supported 才许画可用控件；unknown / unsupported 一律 false。 */
export function canUse(caps: SessionCapabilities | undefined, key: SessionCapability): boolean {
  return caps?.[key]?.state === 'supported';
}

/** 能力原因的唯一出口：UI 直接显示它，不许自己按类型猜理由。 */
export function capabilityReason(caps: SessionCapabilities | undefined, key: SessionCapability): string {
  return caps?.[key]?.reason ?? REASONS.missing;
}

/** UI 标签。中英各一份放在 shared，避免详情弹窗与整页各写一套。 */
export const SESSION_CAPABILITY_META: Record<SessionCapability, { zh: string; en: string }> = {
  steer: { zh: '中途插话', en: 'Steer' },
  rollback: { zh: '会话回滚', en: 'Rollback' },
  fork: { zh: '分支续跑', en: 'Fork' },
  subagent: { zh: '子代理', en: 'Subagent' },
  plan: { zh: '计划事件', en: 'Plan' },
  contextUsage: { zh: '上下文占用', en: 'Context usage' },
  mode: { zh: '模式切换', en: 'Mode' },
  commands: { zh: '命令表', en: 'Commands' },
  compaction: { zh: '上下文压缩', en: 'Compaction' },
  diff: { zh: '结构化改动', en: 'Diff' },
  terminal: { zh: '终端输出', en: 'Terminal' },
  mcp: { zh: 'MCP 接入', en: 'MCP' },
  injection: { zh: '指令注入', en: 'Instruction injection' },
};
