/**
 * Agent 子进程环境：**本应用的敏感变量与其他厂商的凭据绝不外传**。
 *
 * harness 主进程把 `OPC_LOCAL_TOKEN` 放进自己的 env，供 server 校验本机请求。
 * 但 CLI / ACP / 探测子进程是「跑用户 Agent 的不可信代码」——提示词注入、
 * 恶意脚本或被劫持的第三方 CLI 都能读自己的 env。若 token 或别家的 API Key 顺着
 * `...process.env` 传下去，对方就能直接调本机 API 或盗用别家凭据（P0-02 / P0-05）。
 *
 * 这里集中收口**所有**子进程的环境构造，分三档处理：
 *   1. 本应用的敏感变量（token / 更新信任锚 / CDP 端点）：无条件剔除，连显式传入也不保留；
 *   2. 厂商凭据变量（定义表声明的 authEnvs / credential / 自建 Key）：从宿主继承的一律剔除，
 *      只有 `allowCredentialEnv` 里列出的（即「该 Agent 自己的」）才允许透传或显式注入；
 *   3. 其余普通变量照常继承；`ELECTRON_RUN_AS_NODE` 只在调用方显式传入时保留
 *      （DSH / Trae 等 Electron 系 Agent 靠它把桌面 exe 当 node 跑）。
 *
 * ⚠️ 本模块**故意不 import 定义表 / 凭据模块**：它们的 import 链会拉起 DB，
 * 离线闸门 import 本模块时就会顺手打开用户真实的 data/chat.db（已有老坑）。
 * 厂商凭据变量名单因此静态维护，由 verify-hardening 闸门校验它与定义表同步。
 */
import { OPC_LOCAL_TOKEN_ENV } from '../shared/harness-protocol.js';

/**
 * 本应用自身的敏感变量：任何子进程都不传。
 *
 * - `OPC_LOCAL_TOKEN`：本机 API 鉴权令牌
 * - `OPC_UPDATE_*`：更新信任锚 / 暂存目录（见 electron/updater/config.ts）
 * - `OPC_CDP_ENDPOINT` / `OPC_CDP_TARGET`：调试端点（electron/cdp.ts 写进全局 env）
 */
export const ALWAYS_STRIP_ENV: readonly string[] = [
  OPC_LOCAL_TOKEN_ENV,
  'OPC_UPDATE_PUBLIC_KEY',
  'OPC_UPDATE_REPO',
  'OPC_UPDATE_MANIFEST_URL',
  'OPC_UPDATE_ALLOW_OVERRIDE',
  'OPC_UPDATE_STAGING_DIR',
  'OPC_CDP_ENDPOINT',
  'OPC_CDP_TARGET',
];

/**
 * 厂商凭据环境变量名（静态名单）。
 *
 * 与定义表（AGENT_DEFS + RETIRED_RAW_DEFS 的 authEnvs / credential.keyEnv /
 * credential.baseUrlEnv）保持一致，另有登录流专用的 CODEBUDDY_AUTH_TOKEN /
 * CLAUDE_CODE_OAUTH_TOKEN，以及「模型通道」注入会用到的 base_url 类变量
 * （ANTHROPIC_BASE_URL / ANTHROPIC_AUTH_TOKEN / OPENAI_BASE_URL /
 * CODEBUDDY_BASE_URL）—— 后者必须在这里，否则未勾选通道的 Agent 会原样继承
 * 宿主里的同名变量。新增 Agent 或凭据变量时必须同步这里 ——
 * verify-hardening 会拿定义表实际枚举结果做双向比对，漏一个就判红。
 */
export const PROVIDER_CREDENTIAL_ENV_NAMES: readonly string[] = [
  'AI_GATEWAY_API_KEY',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'ARK_API_KEY',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CODEBUDDY_API_KEY',
  'CODEBUDDY_AUTH_TOKEN',
  'CODEBUDDY_BASE_URL',
  'COPILOT_GITHUB_TOKEN',
  'CURSOR_API_KEY',
  'DASHSCOPE_API_KEY',
  'DEEPSEEK_API_KEY',
  'DOUBAO_API_KEY',
  'GEMINI_API_KEY',
  'GITHUB_TOKEN',
  'GLM_API_KEY',
  'GOOGLE_API_KEY',
  'GOOGLE_GEMINI_BASE_URL',
  'GROQ_API_KEY',
  'KIMI_API_KEY',
  'MISTRAL_API_KEY',
  'MOONSHOT_API_KEY',
  'NVIDIA_API_KEY',
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
  'OPENCODE_API_KEY',
  'OPENROUTER_API_KEY',
  'QODERCN_PERSONAL_ACCESS_TOKEN',
  'QODER_PERSONAL_ACCESS_TOKEN',
  'SENSENOVA_API_KEY',
  'XAI_API_KEY',
  'ZHIPU_API_KEY',
];

/** 自建 Agent 的 Key 变量名前缀（见 agents/customAgents.ts customKeyEnv） */
const CUSTOM_KEY_PREFIX = 'OPC_CUSTOM_KEY_';

/**
 * 模型通道写配置用的 Key 引用变量前缀（见 server/channel-writers.ts）。
 *
 * 对方配置文件里只写变量名、不写明文；明文 Key 仅在作用域命中的 Agent 子进程
 * env 里出现。前缀级剔除保证未勾选的 Agent 连宿主里恰好同名的变量也拿不到。
 */
const CHANNEL_KEY_PREFIX = 'OPC_CHANNEL_KEY_';

const PROVIDER_SET = new Set(PROVIDER_CREDENTIAL_ENV_NAMES);

/**
 * 动态凭据变量名：用户在「模型通道 → 工具 Key」里自定义的变量名（如 `MY_TOOL_KEY`）。
 *
 * 静态名单只能覆盖厂商常用名；工具 Key 的变量名是用户填的，必须登记进来才能
 * 在「没勾选的 Agent 进程里不出现」—— 否则宿主里恰好同名的变量会原样透传给
 * 所有子进程。由 `model-channels.ts` 在存储变更时调用 `setDynamicProviderEnvNames`。
 */
let dynamicProviderNames = new Set<string>();

export function setDynamicProviderEnvNames(names: readonly string[]): void {
  dynamicProviderNames = new Set(names.map(n => String(n).trim()).filter(Boolean));
}

export function isProviderCredentialEnvName(name: string): boolean {
  return (
    PROVIDER_SET.has(name) ||
    name.startsWith(CUSTOM_KEY_PREFIX) ||
    name.startsWith(CHANNEL_KEY_PREFIX) ||
    dynamicProviderNames.has(name)
  );
}

export interface AgentChildEnvOptions {
  /**
   * 该子进程所属 Agent 允许透传 / 显式注入的凭据变量名（即它自己声明的
   * authEnvs + credential.keyEnv + baseUrlEnv）。不在名单里的厂商 Key 一律剔除。
   */
  allowCredentialEnv?: readonly string[];
}

/**
 * 构造给 Agent 子进程用的 env。
 *
 * 叠加次序：process.env → 剔除敏感项 → 叠加 extra（调用方显式注入的值优先）→
 * 再次按 allow 名单收口（extra 里夹带的别家 Key 也会被剔除）。
 */
export function agentChildEnv(
  extra: Record<string, string | undefined> = {},
  opts: AgentChildEnvOptions = {}
): NodeJS.ProcessEnv {
  const allow = new Set(opts.allowCredentialEnv ?? []);
  const env: NodeJS.ProcessEnv = { ...process.env };

  // 1) 宿主继承的敏感项全部剔除
  for (const name of Object.keys(env)) {
    if (isProviderCredentialEnvName(name) && !allow.has(name)) delete env[name];
  }
  for (const name of ALWAYS_STRIP_ENV) delete env[name];

  // 2) 叠加调用方显式变量
  Object.assign(env, extra);

  // 3) 显式值再过一遍：别家 Key 不许借 extra 混进来；本应用敏感项无条件剔除
  for (const name of Object.keys(env)) {
    if (isProviderCredentialEnvName(name) && !allow.has(name)) delete env[name];
  }
  for (const name of ALWAYS_STRIP_ENV) delete env[name];

  // ⚠️ 只剔除「从宿主继承来的」ELECTRON_RUN_AS_NODE：调用方**显式**传入时必须保留——
  // DSH / Trae 等 Electron 系 Agent 正是靠它把桌面 exe 当 node 跑（少了就起 GUI：
  // DSH 会撞上正在运行的桌面版 user-data-dir 锁 → Unable to move the cache 0x5 → code=0 退出）。
  if (extra.ELECTRON_RUN_AS_NODE === undefined) delete env.ELECTRON_RUN_AS_NODE;

  return env;
}

/**
 * 厂商 SDK 专用：返回一个**覆盖层**（不是完整 env）。
 *
 * 腾讯 SDK 的 transport 是 `{ ...process.env, ...options.env }`（process-transport.js），
 * 自己合并 process.env，传完整 env 也没法删掉宿主里的敏感变量。它把 `undefined`
 * 视为「该变量不传给子进程」（Node spawn 同样忽略 undefined 值）——所以这里把
 * 宿主里需要剔除的每个变量显式置 undefined，再叠加该 Agent 允许的显式值。
 *
 * 返回类型写成 Record<string, string> 是为了兼容 SDK 的类型声明；运行时值可能
 * 是 undefined（这是有意为之，不要 `?? ''` 补空串——空串会真的传进子进程）。
 */
export function agentSdkEnvOverlay(
  extra: Record<string, string | undefined> = {},
  opts: AgentChildEnvOptions = {}
): Record<string, string> {
  const allow = new Set(opts.allowCredentialEnv ?? []);
  const overlay: Record<string, string | undefined> = {};

  // 宿主里存在的敏感项：显式置 undefined 抹掉
  for (const name of Object.keys(process.env)) {
    if (ALWAYS_STRIP_ENV.includes(name)) overlay[name] = undefined;
    else if (isProviderCredentialEnvName(name) && !allow.has(name)) overlay[name] = undefined;
  }
  // 显式值（只留允许的凭据变量 + 普通变量）
  for (const [name, value] of Object.entries(extra)) {
    if (ALWAYS_STRIP_ENV.includes(name)) continue;
    if (isProviderCredentialEnvName(name) && !allow.has(name)) continue;
    overlay[name] = value;
  }
  // 宿主继承的 ELECTRON_RUN_AS_NODE 也抹掉（显式传入的保留）
  if (extra.ELECTRON_RUN_AS_NODE === undefined && process.env.ELECTRON_RUN_AS_NODE !== undefined) {
    overlay.ELECTRON_RUN_AS_NODE = undefined;
  }
  return overlay as Record<string, string>;
}
