/**
 * 「模型通道」契约：协议、作用域、21 家 Agent 的同步分档与资格判定。
 *
 * 纯类型 + 纯函数，不 import server/ 或 src/，供服务端注入、前端界面与离线闸门共用。
 *
 * 设计依据：`API-KEY-CHANNEL-DESIGN-V2-2026-12-22.md` §四 17→21 家分档表（2026-12-24 四家 ACP 转正并入）。
 * 三条硬规矩：
 *   1. 作用域即白名单：没勾选的 Agent 拿不到通道的 Key 与 base_url；
 *   2. 协议是筛选器：通道声明的协议决定它能喂给谁，不匹配就置灰并写明原因；
 *   3. 不能同步的如实置灰，不假装成功 —— 原因码由界面翻译成文案。
 */

export type ChannelProtocol = 'chat' | 'anthropic' | 'responses';

export const CHANNEL_PROTOCOLS: readonly ChannelProtocol[] = ['chat', 'anthropic', 'responses'];

/**
 * 能力阶段。默认 `1` 是为了把第一期的分档断言冻结成回归基线；
 * 当前产品（写配置已落地）一律显式传 `CURRENT_CHANNEL_PHASE`。
 */
export type ChannelPhase = 1 | 2;
export const CURRENT_CHANNEL_PHASE: ChannelPhase = 2;

export function isChannelProtocol(value: unknown): value is ChannelProtocol {
  return value === 'chat' || value === 'anthropic' || value === 'responses';
}

export function protocolLabel(protocol: ChannelProtocol): string {
  switch (protocol) {
    case 'chat':
      return 'Chat Completions';
    case 'anthropic':
      return 'Anthropic';
    case 'responses':
      return 'Responses';
  }
}

/** 作用域：默认「指定且为空选」；「全部」必须显式打开（界面先弹风险提示）。 */
export interface ChannelScope {
  mode: 'all' | 'selected';
  agents: string[];
}

/**
 * 同步方式：
 * - inject      环境变量注入（仅 OPC 内生效）
 * - launch-arg  启动参数注入（仅 OPC 内生效；写配置在第二期）
 * - write-file  写对方配置文件（OPC + CLI 都能用；第二期落地）
 * - unsupported 不代填，只能去它自家设置
 */
export type ChannelMethod = 'inject' | 'launch-arg' | 'write-file' | 'unsupported';

/** 不能勾选 / 不能同步的原因码（界面按码翻译，不拼字符串） */
export type ChannelReason =
  | 'protocol-mismatch'
  | 'gemini-only'
  | 'write-file-phase2'
  | 'no-byok'
  | 'own-wizard'
  | 'no-channel'
  | 'managed-models';

/** 标注码（界面按码翻译成芯片/说明） */
export type ChannelNote =
  | 'opc-only'
  | 'unverified-env'
  | 'billing-warning'
  | 'launch-arg-phase2';

export interface ChannelAgentTarget {
  agentId: string;
  /** 规范展示名（与定义表 descriptor.name 一致） */
  name: string;
  method: ChannelMethod;
  /**
   * 能喂给这个 Agent 的通道协议。`undefined` = 未限定（写配置类）。
   * 空数组 = 任何通用通道都不匹配（Antigravity 只认 Gemini 格式）。
   */
  protocols?: readonly ChannelProtocol[];
  /** 0 = 不支持；1 = 第一期可用；2 = 第二期（写配置文件） */
  phase: 0 | 1 | 2;
  /**
   * 第二阶段额外开放写配置路（仅 Codex 用）：第一期它走 launch-arg，
   * 第二期同一条通道还能写进对方配置文件，范围从「仅 OPC 内」升到「OPC + CLI」。
   */
  writeFile?: boolean;
  /** phase 0（unsupported）或协议永远不匹配时的原因码 */
  reason?: ChannelReason;
  note?: ChannelNote;
  /** 注入时写入的 Key 变量名 */
  envKeys?: readonly string[];
  /** 注入时写入的 base_url 变量名 */
  baseUrlEnv?: string;
}

/**
 * 21 家分档（顺序与定义表一致）。
 *
 * 第一期可用（3 家）：
 *   - WorkBuddy / Claude Code：环境变量注入，仅 OPC 内
 *   - Codex：启动参数（`-c openai_base_url`），仅 OPC 内；写配置让 CLI 也能用放第二期
 * 第二期落地（9+4=13 家写配置文件目标，其中 Antigravity 仅 Gemini 不开放通用协议）：OpenCode / DevEco Code /
 *   Hermes / DeepSeek Harness / Pi / Antigravity / Kimi Code CLI / Grok Build / Qwen Code，
 *   2026-12-24 新增 Copilot CLI / CodeBuddy Code / MiMo Code / MiniMax Code 四家
 *   （Qwen Code 原第一期走 OPENAI_* 注入，实测 1.0.0-preview.2 完全忽略这些
 *   env —— 改写 `~/.qwen/settings.json` 受管 `providers` 段；apiKey 为全体系
 *   唯一明文特例，见 channel-writers qwen 分支注释）
 * 不能同步（5 家）：Cursor CLI / Qoder / Qoder CN / ZCode / Devin CLI
 */
export const CHANNEL_AGENT_TARGETS: readonly ChannelAgentTarget[] = [
  {
    agentId: 'workbuddy',
    name: 'WorkBuddy',
    method: 'inject',
    protocols: ['chat'],
    phase: 1,
    envKeys: ['CODEBUDDY_API_KEY'],
    baseUrlEnv: 'CODEBUDDY_BASE_URL',
    note: 'unverified-env',
  },
  {
    agentId: 'codex',
    name: 'Codex',
    method: 'launch-arg',
    protocols: ['responses'],
    phase: 1,
    envKeys: ['OPENAI_API_KEY'],
    baseUrlEnv: 'OPENAI_BASE_URL',
    writeFile: true,
    note: 'launch-arg-phase2',
  },
  {
    agentId: 'opencode',
    name: 'OpenCode',
    method: 'write-file',
    protocols: ['chat', 'anthropic'],
    phase: 2,
  },
  {
    agentId: 'deveco',
    name: 'DevEco Code',
    method: 'write-file',
    protocols: ['chat'],
    phase: 2,
  },
  {
    agentId: 'claude',
    name: 'Claude Code',
    method: 'inject',
    protocols: ['anthropic'],
    phase: 1,
    envKeys: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'],
    baseUrlEnv: 'ANTHROPIC_BASE_URL',
    note: 'billing-warning',
  },
  {
    agentId: 'hermes',
    name: 'Hermes',
    method: 'write-file',
    protocols: ['chat', 'anthropic'],
    phase: 2,
  },
  {
    agentId: 'deepseek-harness',
    name: 'DeepSeek Harness',
    method: 'write-file',
    protocols: ['chat', 'anthropic'],
    phase: 2,
  },
  {
    agentId: 'cursor',
    name: 'Cursor CLI',
    method: 'unsupported',
    phase: 0,
    reason: 'no-byok',
  },
  {
    agentId: 'qoder',
    name: 'Qoder',
    method: 'unsupported',
    phase: 0,
    reason: 'own-wizard',
  },
  {
    agentId: 'qoder-cn',
    name: 'Qoder CN',
    method: 'unsupported',
    phase: 0,
    reason: 'own-wizard',
  },
  {
    agentId: 'zcode',
    name: 'ZCode',
    method: 'unsupported',
    phase: 0,
    reason: 'no-channel',
  },
  {
    agentId: 'pi',
    name: 'Pi',
    method: 'write-file',
    protocols: ['chat', 'anthropic'],
    phase: 2,
  },
  {
    agentId: 'antigravity',
    name: 'Antigravity',
    method: 'write-file',
    protocols: [],
    phase: 2,
    reason: 'gemini-only',
  },
  {
    agentId: 'kimicli',
    name: 'Kimi Code CLI',
    method: 'write-file',
    protocols: ['chat', 'anthropic'],
    phase: 2,
  },
  {
    agentId: 'qwen',
    name: 'Qwen Code',
    method: 'write-file',
    protocols: ['chat'],
    phase: 2,
  },
  {
    agentId: 'grok',
    name: 'Grok Build',
    method: 'write-file',
    protocols: ['chat', 'responses'],
    phase: 2,
  },
  {
    agentId: 'devin-cli',
    name: 'Devin CLI',
    method: 'unsupported',
    phase: 0,
    reason: 'managed-models',
  },
  // 2026-12-24 四家 ACP-first 接入并进分档表（顺序与定义表一致）：
  // - Copilot CLI：写 ~/.copilot/providers.json，apiKeyCommand 引用 OPC_CHANNEL_KEY_*（支持 chat/responses）
  // - CodeBuddy Code：写 ~/.codebuddy/models.json 声明模型 + 运行时注入 CODEBUDDY_API_KEY/BASE_URL
  // - MiMo Code：写 ~/.config/mimocode/mimocode.jsonc，{env:VAR} 引用（严格 schema 不放顶层元数据）
  // - MiniMax Code：写 ~/.minimax/config.yaml，仅 anthropic 协议（其 apiKey 明文只认字面量，同 qwen 特例）
  {
    agentId: 'copilot-cli',
    name: 'GitHub Copilot CLI',
    method: 'write-file',
    protocols: ['chat', 'responses'],
    phase: 2,
  },
  {
    agentId: 'codebuddy-code',
    name: 'CodeBuddy Code',
    method: 'write-file',
    protocols: ['chat'],
    phase: 2,
    envKeys: ['CODEBUDDY_API_KEY'],
    baseUrlEnv: 'CODEBUDDY_BASE_URL',
  },
  {
    agentId: 'mimo-code',
    name: 'MiMo Code',
    method: 'write-file',
    protocols: ['chat'],
    phase: 2,
  },
  {
    agentId: 'minimax-code',
    name: 'MiniMax Code',
    method: 'write-file',
    protocols: ['anthropic'],
    phase: 2,
  },
];

const TARGET_BY_ID = new Map(CHANNEL_AGENT_TARGETS.map(t => [t.agentId, t]));

export function channelTarget(agentId: string): ChannelAgentTarget | undefined {
  return TARGET_BY_ID.get(agentId);
}

export interface ChannelEligibility {
  /** 当前通道能否勾选同步给这个 Agent */
  selectable: boolean;
  /** 不能勾选时的原因码 */
  reason?: ChannelReason;
  /** 勾选后实际生效范围 */
  scope?: 'opc-only' | 'opc-and-cli';
  via?: ChannelMethod;
}

/** 协议筛选：空数组 = 任何通用通道都进不去；未声明 = 不限制。 */
function protocolMatches(
  target: ChannelAgentTarget,
  protocols: readonly ChannelProtocol[]
): ChannelEligibility | null {
  if (target.protocols && target.protocols.length === 0) {
    return { selectable: false, reason: target.reason ?? 'protocol-mismatch' };
  }
  if (target.protocols && !protocols.some(p => target.protocols!.includes(p))) {
    return { selectable: false, reason: 'protocol-mismatch' };
  }
  return null;
}

/**
 * 资格判定（纯函数）。
 *
 * - 不支持的（phase 0 / unsupported）→ 置灰，原因取 target.reason；
 * - 写配置文件类：`phase < 2` 时置灰写明「第二期提供」；`phase = 2` 时按协议筛选，
 *   命中即 `opc-and-cli` / `write-file`；
 * - Codex 特殊：第一期已是 launch-arg（仅 OPC 内），第二期叠加写配置路，
 *   仍只认 Responses 协议，命中后范围升级为 `opc-and-cli`；
 * - 注入 / 启动参数类 → 协议匹配才可勾选，否则 protocol-mismatch；
 * - Antigravity 这类只认 Gemini 的：protocols 为空数组，永远按 gemini-only 置灰。
 *
 * `phase` 不传时为 1 —— 第一期的分档断言据此冻结；当前产品一律传
 * `CURRENT_CHANNEL_PHASE`，避免「闸门绿了但界面还没开放」的假绿。
 */
export function agentChannelEligibility(
  target: ChannelAgentTarget,
  protocols: readonly ChannelProtocol[],
  phase: ChannelPhase = 1
): ChannelEligibility {
  const writesAtThisPhase =
    (target.method === 'write-file' || target.writeFile === true) && phase >= 2;
  if (writesAtThisPhase) {
    const mismatch = protocolMatches(target, protocols);
    if (mismatch) return mismatch;
    return { selectable: true, scope: 'opc-and-cli', via: 'write-file' };
  }
  if (target.method === 'unsupported') {
    return { selectable: false, reason: target.reason ?? 'no-byok' };
  }
  if (target.method === 'write-file') {
    return { selectable: false, reason: target.reason ?? 'write-file-phase2' };
  }
  const mismatch = protocolMatches(target, protocols);
  if (mismatch) return mismatch;
  return {
    selectable: true,
    scope: 'opc-only',
    via: target.method,
  };
}

/** 当前通道协议下，所有可勾选的 Agent id（按分档表顺序）。 */
export function channelEligibleAgents(
  protocols: readonly ChannelProtocol[],
  phase: ChannelPhase = 1
): string[] {
  return CHANNEL_AGENT_TARGETS
    .filter(t => agentChannelEligibility(t, protocols, phase).selectable)
    .map(t => t.agentId);
}

/**
 * 生效作用域：`all` → 当前协议下全部可勾选 Agent；`selected` → 勾选列表与可勾选集合的交集。
 * 服务端注入与界面「已选 N 个 Agent」都走这一个函数，避免两处各算一份。
 */
export function effectiveScopeAgents(
  protocols: readonly ChannelProtocol[],
  scope: ChannelScope,
  phase: ChannelPhase = 1
): string[] {
  const eligible = channelEligibleAgents(protocols, phase);
  if (scope.mode === 'all') return eligible;
  return eligible.filter(id => scope.agents.includes(id));
}

/** 通道是否对该 Agent 生效（注入前的唯一判据）。 */
export function channelAppliesTo(
  channel: { protocols: readonly ChannelProtocol[]; scope: ChannelScope },
  agentId: string,
  phase: ChannelPhase = 1
): boolean {
  return effectiveScopeAgents(channel.protocols, channel.scope, phase).includes(agentId);
}
