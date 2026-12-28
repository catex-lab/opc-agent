/**
 * 模型通道 · 写配置文件框架（第二期，设计文档 §三/§四/§五）。
 *
 * 五条硬规矩（缺一即假功能）：
 *   1. Key 本体默认不落对方文件：只写变量名引用 `OPC_CHANNEL_KEY_<SHORTID>`，
 *      明文 Key 仅存于 OPC 加密存储 + 作用域内 Agent 子进程 env；
 *      唯二经二进制/真机双向核实的明文特例是 Qwen Code 与 MiniMax Code
 *      （两家 CLI 的 apiKey 均只认字面量、拒绝 env 占位符，且目录本就是其凭据目录）；
 *   2. 写前备份：目标文件已存在则整文件复制到 `.opc-channel-backups/`，
 *      并记录写后快照；删除时若未被用户改动，直接整文件回滚备份（一字节不动）；
 *   3. 只写受管区：TOML 走 `# >>> OPC MODEL CHANNEL <id> BEGIN/END` 标记段，
 *      YAML/JSON/JSONC 走 `__opcChannels[id]` 元数据 + `opc-<id>` 独有键，
 *      段外/键外内容不改；
 *   4. 回读校验：写后重新读盘并断言受管区存在、变量名引用正确、不含明文 Key；
 *      失败立即从备份回滚并抛错；
 *   5. 删除即精确还原：只摘除对应通道的受管区，其他通道与用户内容不受影响。
 *
 * 授权由路由层把关（未带 authorizeWriteFiles 一律拒绝），本模块只处理「已授权的写」。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import YAML from 'yaml';
import { dataDirPath } from './paths.js';
import type { ChannelProtocol } from '../shared/model-channel.js';
import {
  managedKey,
  hasMarkedSection,
  parseJsonConfig,
  readOpcMeta,
  stripManagedFromJson,
  stripMarkedSection,
  stringifyJsonConfig,
  upsertMarkedSection,
  writeOpcMeta,
  type MarkPlacement,
} from './channel-writer-formats.js';

export type WriterFormat = 'toml' | 'yaml' | 'jsonc' | 'json';

export interface WriterSpec {
  agentId: string;
  /** 默认相对用户主目录的文件路径 */
  configPath: string;
  /** 沙箱/覆盖环境变量已设置时，文件相对该变量的路径（各家口径不同，必须逐家写清） */
  overridePath: string;
  /** 沙箱/覆盖环境变量 */
  homeEnv: string;
  /** Windows 下用户配置根的默认来源 */
  winRoot: 'userprofile' | 'localappdata' | 'appdata';
  /** POSIX 下用户配置根的默认来源 */
  posixRoot: 'home';
  format: WriterFormat;
  protocols: readonly ChannelProtocol[];
  /** 配置里引用密钥环境变量的写法；`qwen-literal` = 特例明文（见 renderManagedContent qwen 分支） */
  refStyle:
    | 'toml-env-key'
    | 'toml-api-key-env'
    | 'jsonc-brace-env'
    | 'json-dollar-env'
    | 'yaml-dollar-brace'
    | 'yaml-apiKeyEnv'
    | 'gemini-env'
    | 'qwen-literal'
    | 'copilot-apikey-cmd'
    | 'codebuddy-models-file'
    | 'minimax-literal';
}

/**
 * 九家写配置目标（顺序与分档表一致；Antigravity 仅 Gemini 格式，通用三协议恒不命中）。
 * 与 `shared/model-channel.ts` 的 `CHANNEL_AGENT_TARGETS` 的 agentId 一一对应。
 */
export const CHANNEL_WRITER_SPECS: readonly WriterSpec[] = [
  {
    agentId: 'codex', configPath: '.codex/config.toml', overridePath: 'config.toml', homeEnv: 'CODEX_HOME',
    winRoot: 'userprofile', posixRoot: 'home', format: 'toml',
    protocols: ['responses'], refStyle: 'toml-env-key',
  },
  {
    agentId: 'opencode', configPath: '.config/opencode/opencode.jsonc', overridePath: 'opencode.jsonc', homeEnv: 'OPENCODE_CONFIG_DIR',
    winRoot: 'userprofile', posixRoot: 'home', format: 'jsonc',
    protocols: ['chat', 'anthropic'], refStyle: 'jsonc-brace-env',
  },
  {
    agentId: 'deveco', configPath: '.config/deveco/deveco.jsonc', overridePath: 'deveco.jsonc', homeEnv: 'DEVECO_CONFIG_DIR',
    winRoot: 'userprofile', posixRoot: 'home', format: 'jsonc',
    protocols: ['chat'], refStyle: 'jsonc-brace-env',
  },
  {
    agentId: 'pi', configPath: '.pi/agent/models.json', overridePath: 'models.json', homeEnv: 'PI_CODING_AGENT_DIR',
    winRoot: 'userprofile', posixRoot: 'home', format: 'json',
    protocols: ['chat', 'anthropic'], refStyle: 'json-dollar-env',
  },
  {
    agentId: 'kimicli', configPath: '.kimi-code/config.toml', overridePath: 'config.toml', homeEnv: 'KIMI_CODE_HOME',
    winRoot: 'userprofile', posixRoot: 'home', format: 'toml',
    protocols: ['chat', 'anthropic'], refStyle: 'toml-api-key-env',
  },
  {
    agentId: 'hermes', configPath: '.hermes/config.yaml', overridePath: 'config.yaml', homeEnv: 'HERMES_HOME',
    winRoot: 'localappdata', posixRoot: 'home', format: 'yaml',
    protocols: ['chat', 'anthropic'], refStyle: 'yaml-dollar-brace',
  },
  {
    /* DSH 的 settings.yaml 是早期一次性导入格式（导入后改名 settings.yaml.imported），
       家目录是 $DSH_HOME / ~/.dsh（不是 %APPDATA%\dsh）。当前真实生效的是 profile
       覆盖层 `profiles/acp/cordis.patch.yml`（顶层 YAML 数组、按 id: llm-pi-ai 合并
       config.providers）——2026-12-29 实测 DSH ACP session/new 的模型选项只来自
       cordis.patch.yml / bundle 配置，不读 %APPDATA%\dsh\settings.yaml。 */
    agentId: 'deepseek-harness', configPath: '.dsh/profiles/acp/cordis.patch.yml', overridePath: 'profiles/acp/cordis.patch.yml', homeEnv: 'DSH_HOME',
    winRoot: 'userprofile', posixRoot: 'home', format: 'yaml',
    protocols: ['chat', 'anthropic'], refStyle: 'yaml-apiKeyEnv',
  },
  {
    agentId: 'grok', configPath: '.grok/config.toml', overridePath: 'config.toml', homeEnv: 'GROK_HOME',
    winRoot: 'userprofile', posixRoot: 'home', format: 'toml',
    protocols: ['chat', 'responses'], refStyle: 'toml-env-key',
  },
  {
    agentId: 'antigravity', configPath: '.gemini/antigravity-cli/settings.json', overridePath: 'settings.json', homeEnv: 'ANTIGRAVITY_CONFIG_DIR',
    winRoot: 'userprofile', posixRoot: 'home', format: 'json',
    protocols: [], refStyle: 'gemini-env',
  },
  {
    agentId: 'qwen', configPath: '.qwen/settings.json', overridePath: 'settings.json', homeEnv: 'QWEN_CONFIG_DIR',
    winRoot: 'userprofile', posixRoot: 'home', format: 'json',
    protocols: ['chat'], refStyle: 'qwen-literal',
  },
  // 2026-12-24 四家 ACP 转正新增写配置（路径均本机实测；override 环境变量均为对方原生覆盖变量）
  {
    agentId: 'copilot-cli', configPath: '.copilot/providers.json', overridePath: 'providers.json', homeEnv: 'COPILOT_HOME',
    winRoot: 'userprofile', posixRoot: 'home', format: 'json',
    protocols: ['chat', 'responses'], refStyle: 'copilot-apikey-cmd',
  },
  {
    agentId: 'codebuddy-code', configPath: '.codebuddy/models.json', overridePath: 'models.json', homeEnv: 'CODEBUDDY_CONFIG_DIR',
    winRoot: 'userprofile', posixRoot: 'home', format: 'json',
    protocols: ['chat'], refStyle: 'codebuddy-models-file',
  },
  {
    agentId: 'mimo-code', configPath: '.config/mimocode/mimocode.jsonc', overridePath: 'config/mimocode.jsonc', homeEnv: 'MIMOCODE_HOME',
    winRoot: 'userprofile', posixRoot: 'home', format: 'jsonc',
    protocols: ['chat'], refStyle: 'jsonc-brace-env',
  },
  {
    agentId: 'minimax-code', configPath: '.minimax/config.yaml', overridePath: 'config.yaml', homeEnv: 'MINIMAX_DATA_DIR',
    winRoot: 'userprofile', posixRoot: 'home', format: 'yaml',
    protocols: ['anthropic'], refStyle: 'minimax-literal',
  },
];

const SPEC_BY_ID = new Map(CHANNEL_WRITER_SPECS.map(s => [s.agentId, s]));
export function writerSpecOf(agentId: string): WriterSpec | undefined {
  return SPEC_BY_ID.get(agentId);
}

/** 通道稳定注入变量名（明文 Key 只经此变量进入子进程）。 */
export function channelRefEnvName(channelId: string): string {
  return `OPC_CHANNEL_KEY_${channelId.replace(/^ch-/, '').toUpperCase().replace(/[^A-Z0-9]/g, '')}`;
}

/**
 * 通道模型在某个 Agent 下的**完整引用 ID**（路线 A 单一数据源）。
 *
 * 写配置类各家 CLI 把通道模型挂在受管 provider `opc-<channelId>` 命名空间下，
 * 会话里必须存「CLI 自己枚举出来的完整引用」才能命中受管 provider；与
 * `renderManagedContent()` 共用 `managedKey()`，杜绝「写配置一种格式、菜单下发
 * 另一种格式」再次分叉（真机只读枚举逐家钉死）：
 *   - opencode / deveco / kimicli / qwen：`opc-<channelId>/<model>`（provider/model；
 *     qwen `--list-models` 实测输出 `model (opc-<id>/<model>)`，全引用与裸名都能命中，
 *     统一用全引用与其它家对齐）；
 *   - grok：`opc-<channelId>-<model>`（`grok models` 实测连字符）；
 *   - 注入类（workbuddy / claude）与其它的裸名：直接打到 baseUrl，无 provider 前缀。
 *
 * 只应给**已写配置**的写配置类目标下发带前缀引用；未写配置的受管 provider 不存在，
 * 发了就是假控件（调用方 `channelModelEntriesFor` 已按 `writtenTargetsOf` 限定）。
 */
export function channelModelRefOf(agentId: string, channelId: string, model: string): string {
  const key = managedKey(channelId);
  switch (agentId) {
    case 'opencode':
    case 'deveco':
    case 'kimicli':
    case 'qwen':
    case 'copilot-cli':
    case 'mimo-code':
      return `${key}/${model}`;
    case 'grok':
      return `${key}-${model}`;
    case 'codebuddy-code':
      // CodeBuddy ACP 的 model 选项值 = `custom-local:<models.json 的 id>`（本机实测）
      return `custom-local:${model}`;
    case 'minimax-code':
      // MiniMax Code ACP 的 model 选项值 = `m:<provider>:<model>:u`（本机实测）
      return `m:${key}:${model}:u`;
    case 'deepseek-harness':
      /* DSH ACP 模型选项值 = JSON 数组字符串 `["provider","model"]`（session/new
         configOptions 原值）。返回裸模型名会让 parseModelRouteValue 拿不到 providerId，
         AcpPort 不进 modelRoute 分支 → 从不调 session/set_config_option → DSH 静默
         用 cordis.patch.yml 的默认模型（2026-12-29 真机根因）。 */
      return JSON.stringify([key, model]);
    default:
      return model;
  }
}

/** 解析配置文件的绝对路径；传入 env 即可落到沙箱目录。 */
export function resolveWriterFile(spec: WriterSpec, env: NodeJS.ProcessEnv = process.env): string {
  const override = (env[spec.homeEnv] ?? '').trim();
  if (override) {
    return path.resolve(override, spec.overridePath);
  }
  const isWin = process.platform === 'win32';
  let root: string;
  if (isWin) {
    root =
      spec.winRoot === 'localappdata'
        ? env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local')
        : spec.winRoot === 'appdata'
          ? env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming')
          : env.USERPROFILE || os.homedir();
  } else {
    root = env.HOME || os.homedir();
  }
  return path.join(root, spec.configPath);
}

export interface WriteChannelInput {
  id: string;
  name: string;
  protocols: ChannelProtocol[];
  baseUrl: string;
  apiKey: string;
  models: string[];
}

/**
 * Anthropic 官方 SDK（pi-ai、Kimi 的 `type = "anthropic"` 协议）自己会拼
 * `/v1/messages`，写进去的基址必须剥掉末尾 `/v1`（与 claude 适配器
 * `normalizeAnthropicBaseUrl` 同口径）。通道 baseUrl 按 OpenAI 习惯带 `/v1`，
 * 原样写进去请求会打到 `/v1/v1/messages` 被上游 404 —— 2026-12-28 真机实测：
 * pi 报 `404 NOT_FOUND code 5`（与无鉴权探针打 `/v1/v1/messages` 的响应逐字一致）、
 * deepseek-harness 同源 404、Kimi 的 anthropic 协议用的是同一套 SDK 同理。
 *
 * 注意两类「不要套」的：
 *   - minimax-code 用 `@ai-sdk/anthropic`（Vercel AI SDK 只拼 `/messages`），
 *     baseURL 必须保留 `/v1`；
 *   - hermes 的 anthropic 适配器自己会剥 `/v1`（`_base_client_kwargs`），写原值即可。
 */
function anthropicSdkBaseUrl(url: string): string {
  return url.trim().replace(/\/+$/, '').replace(/\/v1$/i, '');
}

/** 该家写配置时实际落盘的接口基址（渲染与回读校验共用，杜绝两处判据漂移）。 */
export function writtenBaseUrlFor(
  agentId: string,
  channel: Pick<WriteChannelInput, 'protocols' | 'baseUrl'>
): string {
  const officialAnthropicSdk = agentId === 'pi' || agentId === 'deepseek-harness' || agentId === 'kimicli';
  return officialAnthropicSdk && channel.protocols.includes('anthropic')
    ? anthropicSdkBaseUrl(channel.baseUrl)
    : channel.baseUrl;
}

export interface WritePlanEntry {
  agentId: string;
  file: string;
  format: WriterFormat;
  refEnvName: string;
  exists: boolean;
  protocol: ChannelProtocol;
}

/** 当前通道协议下，可写配置的目标（写文件类 + 协议命中）。 */
export function writableTargets(channel: Pick<WriteChannelInput, 'protocols'>): WriterSpec[] {
  return CHANNEL_WRITER_SPECS.filter(
    s => s.protocols.length > 0 && channel.protocols.some(p => s.protocols.includes(p))
  );
}

/** 保存前预览：逐家列出将写哪个文件（供授权确认弹窗展示）。 */
export function previewWritePlan(
  channel: Pick<WriteChannelInput, 'id' | 'protocols'>,
  env: NodeJS.ProcessEnv = process.env
): WritePlanEntry[] {
  const ref = channelRefEnvName(channel.id);
  return writableTargets(channel).map(s => {
    const file = resolveWriterFile(s, env);
    return {
      agentId: s.agentId,
      file,
      format: s.format,
      refEnvName: ref,
      exists: fs.existsSync(file),
      protocol: channel.protocols.find(p => s.protocols.includes(p))!,
    };
  });
}

export interface WriteRecord {
  agentId: string;
  file: string;
  backup: string;
  /** 写之前文件不存在：还原时删掉文件，而不是留一个空壳 */
  backupMissing: boolean;
  afterHash: string;
  refEnvName: string;
  writtenAt: number;
}

interface SyncStore {
  version: 1;
  /** channelId -> agentId -> 写后记录（只含路径/哈希/变量名，不含明文 Key） */
  records: Record<string, Record<string, WriteRecord>>;
}

const SYNC_PATH = path.join(dataDirPath, 'model-channel-sync.json');
const BACKUP_ROOT = path.join(dataDirPath, '.opc-channel-backups');

function emptySync(): SyncStore {
  return { version: 1, records: {} };
}

function readSync(): SyncStore {
  try {
    const parsed = JSON.parse(fs.readFileSync(SYNC_PATH, 'utf8'));
    if (parsed && parsed.version === 1 && parsed.records && typeof parsed.records === 'object') {
      return parsed as SyncStore;
    }
  } catch {
    /* 不存在或损坏按空表处理 */
  }
  return emptySync();
}

function writeSync(store: SyncStore): void {
  fs.mkdirSync(path.dirname(SYNC_PATH), { recursive: true });
  const tmp = `${SYNC_PATH}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(store, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, SYNC_PATH);
}

function hashOf(text: string): string {
  // 非密码学哈希，仅用于判断「写后是否被用户改动」；用内容与长度双重比对
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `${text.length.toString(16)}:${(h >>> 0).toString(16)}`;
}

function backupFile(file: string, agentId: string): string {
  const dir = path.join(BACKUP_ROOT, agentId);
  fs.mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dest = path.join(dir, `${path.basename(file)}.${stamp}.bak`);
  // 文件原本不存在也要留空备份：删除时据此删掉文件，而不是留下 `{}` / `providers: {}` 空壳
  if (fs.existsSync(file)) fs.copyFileSync(file, dest);
  else fs.writeFileSync(dest, '', { encoding: 'utf8', mode: 0o600 });
  try {
    fs.chmodSync(dest, 0o600);
  } catch {
    /* Windows chmod 语义有限 */
  }
  return dest;
}

/* ── 片段渲染（纯函数，供闸门直接断言）───────────────────────────────── */

function tomlStr(s: string): string {
  return JSON.stringify(s); // TOML 基本字符串与 JSON 字符串转义兼容
}

/** 生成某家配置里「本通道」的受管内容（不含任何明文 Key）。 */
export function renderManagedContent(
  spec: WriterSpec,
  channel: WriteChannelInput,
  refEnvName: string
): { tomlBody?: string; placement?: MarkPlacement; patch?: (obj: Record<string, unknown>) => void } {
  const key = managedKey(channel.id);
  const error = () => {
    throw new Error(`协议 ${channel.protocols.join('/')} 不适合 ${spec.agentId}`);
  };
  if (spec.protocols.length > 0 && !channel.protocols.some(p => spec.protocols.includes(p))) error();

  /** 同一通道重复写入保持元数据时间戳不变，否则「幂等写入」每次都改文件。 */
  const stampMeta = (obj: Record<string, unknown>, refEnvName: string) => {
    const prev = readOpcMeta(obj)[channel.id];
    const keep =
      prev && prev.refEnvName === refEnvName && prev.file === spec.configPath
        ? prev.updatedAt
        : Date.now();
    writeOpcMeta(obj, channel.id, { refEnvName, file: spec.configPath, updatedAt: keep });
  };

  switch (spec.agentId) {
    case 'codex':
      // 只写 provider 表，放文件末尾（与 Kimi / Grok 同款）。
      // 为什么不再写顶层 `model_provider` / `model`（2026-12-28 修）：
      // 通道块带 `[model_providers.<key>]` 表头，以前用 `placement:'start'` 拼到
      // 文件最前面，用户原有的顶层键（model / model_reasoning_effort / notify…）
      // 就全落在表头之后，被 TOML 解析成该 provider 的子键 —— Codex 逐条报
      // `model_providers.opc-ch-xxx.model is ignored`，用户的默认模型、推理强度、
      // notify 钩子静默失效。provider 改由会话启动参数按本轮模型指定：
      // `-c model_provider="opc-<id>"`（codex-sdk.ts 的 CodexOptions.config /
      // codex-appserver.ts 的启动参数，判据 channelProviderKeyForModel），
      // 不碰用户顶层配置，单独开 Codex 仍走用户自己的设置。
      return {
        placement: 'end',
        tomlBody: [
          `[model_providers.${key}]`,
          `name = ${tomlStr(channel.name)}`,
          `base_url = ${tomlStr(channel.baseUrl)}`,
          `env_key = ${tomlStr(refEnvName)}`,
          'wire_api = "responses"',
        ].join('\n'),
      };
    case 'kimicli': {
      const type = channel.protocols.includes('anthropic') ? 'anthropic' : 'openai';
      // 写全量模型：ACP 的 session/new 会把 config.toml 里的 [models."<key>/<m>"]
      // 上报成 configOptions[model]，只写 models[0] 会让其余通道模型在菜单里选不到、
      // 下发时被归属闸拒掉（真机 Kimi 曾因 models=1 落回旧手工 provider）。
      // max_context_size 必填：Kimi 的 schema 要求正整数，缺了整个模型被拒
      // （`Model "opc-…/<m>" must define a positive max_context_size in config.toml`）。
      // 通道模型条目只有名字、没有窗口信息，取常见的 128k 保守值（与 minimax-code
      // 的 limit.context 同口径；实际窗口更小由上游按请求校验）；max_output_size 可选不写。
      const modelTables = channel.models.map(m => [
        `[models."${key}/${m}"]`,
        `provider = ${tomlStr(key)}`,
        `model = ${tomlStr(m)}`,
        'max_context_size = 128000',
      ].join('\n'));
      return {
        placement: 'end',
        tomlBody: [
          `[providers.${key}]`,
          `type = ${tomlStr(type)}`,
          `base_url = ${tomlStr(writtenBaseUrlFor('kimicli', channel))}`,
          `api_key_env = ${tomlStr(refEnvName)}`,
          ...modelTables,
        ].join('\n'),
      };
    }
    case 'grok': {
      const apiBackend = channel.protocols.includes('responses') ? 'responses' : 'chat_completions';
      // 与 channelModelRefOf('grok') 同口径：写全量模型，引用为 `opc-<id>-<model>`。
      const modelTables = channel.models.map(m => [
        `[model."${key}-${m}"]`,
        `model = ${tomlStr(m)}`,
        `base_url = ${tomlStr(channel.baseUrl)}`,
        `name = ${tomlStr(channel.name)}`,
        `env_key = ${tomlStr(refEnvName)}`,
        `api_backend = ${tomlStr(apiBackend)}`,
      ].join('\n'));
      return {
        placement: 'end',
        tomlBody: modelTables.join('\n'),
      };
    }
    case 'opencode':
    case 'deveco':
    case 'mimo-code':
      return {
        patch: obj => {
          const providers =
            (obj.provider && typeof obj.provider === 'object' ? obj.provider : {}) as Record<string, unknown>;
          const models: Record<string, unknown> = {};
          for (const m of channel.models) models[m] = { name: m };
          providers[key] = {
            npm: '@ai-sdk/openai-compatible',
            name: channel.name,
            options: {
              baseURL: channel.baseUrl,
              apiKey: `{env:${refEnvName}}`,
            },
            models,
          };
          obj.provider = providers;
          // DevEco 与 MiMo Code 都用严格 schema（MiMo 实测拒绝 __opcChannels 顶层键，报 Unrecognized key），
          // 只能靠 `opc-<id>` 独有键归属；OpenCode 兼容顶层元数据，便于更精确地判断归属。
          if (spec.agentId !== 'deveco' && spec.agentId !== 'mimo-code') stampMeta(obj, refEnvName);
        },
      };
    case 'pi':
      return {
        patch: obj => {
          const providers =
            (obj.providers && typeof obj.providers === 'object' ? obj.providers : {}) as Record<string, unknown>;
          providers[key] = {
            baseUrl: writtenBaseUrlFor('pi', channel),
            api: channel.protocols.includes('anthropic') ? 'anthropic-messages' : 'openai-completions',
            apiKey: `$${refEnvName}`,
            models: channel.models.map(m => ({ id: m })),
          };
          obj.providers = providers;
          stampMeta(obj, refEnvName);
        },
      };
    case 'hermes':
      return {
        patch: obj => {
          const providers =
            (obj.providers && typeof obj.providers === 'object' ? obj.providers : {}) as Record<string, unknown>;
          providers[key] = {
            type: channel.protocols.includes('anthropic') ? 'anthropic' : 'openai_compatible',
            base_url: channel.baseUrl,
            api_key: `\${${refEnvName}}`,
          };
          obj.providers = providers;
          stampMeta(obj, refEnvName);
        },
      };
    case 'deepseek-harness':
      throw new Error('deepseek-harness 写 cordis.patch.yml（顶层 YAML 数组），请用 renderWriterText / renderDshPatchRows');
    case 'qwen':
      return {
        patch: obj => {
          const providers =
            (obj.providers && typeof obj.providers === 'object' ? obj.providers : {}) as Record<string, unknown>;
          providers[key] = {
            type: 'openai-compatible',
            baseUrl: channel.baseUrl,
            // 唯一明文特例：qwen 1.0.0-preview.2 的 providers.apiKey 只认字面量 ——
            // 校验正则 /\$\{[^}]+\}/ 专门拒绝未解析占位符，`$VAR` 原样进 Bearer 头，
            // 没有任何 env 解析（二进制逆向 + 真机 mock 双向钉死）。其余 9 家全走
            // refEnvName env 引用；qwen 的 ~/.qwen/ 本就是它自家凭据目录（oauth
            // token 明文同目录），泄露面与现状一致。settings.json 是 qwen 与用户
            // 共用的活文件，受管段只增删 providers["opc-<id>"] 这一个键。
            apiKey: channel.apiKey.trim(),
            protocol: 'openai',
            authType: 'bearer',
            models: channel.models.map(m => ({ model: m })),
          };
          obj.providers = providers;
          // 默认模型必须指向通道模型：qwen 未显式传 -m 时会读 settings.json 的
          // model.name，残留的旧名字（如被上游禁用的 qfmodel）会让整个通道报
          // `Model 'qfmodel' is disabled.`。与 channelModelRefOf('qwen') 同口径用全引用。
          if (channel.models[0]) obj.model = { name: `${key}/${channel.models[0]}` };
          // 真机验证过：qwen settings schema 容忍 __opcChannels 未知顶层键，
          // 走标准归属元数据（与 pi/hermes 同构），不用 deveco 那种键名归属。
          stampMeta(obj, refEnvName);
        },
      };
    case 'copilot-cli':
      // 2026-12-23 实测（copilot 1.0.129）：
      // - providers[].apiKeyCommand 会真正被执行，`node -e "console.log(process.env.VAR)"` 跨平台取到 Key；
      // - 文件里只写变量名引用，不含明文 Key；顶层 `__opcChannels` 元数据被容忍（probe4 实测）；
      // - 注意 `apiKeyCommand` 运行时的环境变量由 `channelWriteFileEnvFor` 注入子进程（OPC_CHANNEL_KEY_*）。
      return {
        patch: obj => {
          const prevProviders = Array.isArray(obj.providers)
            ? obj.providers.filter(
                p => !(p && typeof p === 'object' && (p as Record<string, unknown>).name === key)
              )
            : [];
          prevProviders.push({
            name: key,
            type: 'openai',
            baseUrl: channel.baseUrl,
            wireApi: channel.protocols.includes('chat') ? 'completions' : 'responses',
            apiKeyCommand: `node -e "console.log(process.env.${refEnvName})"`,
          });
          obj.providers = prevProviders;
          const prevModels = Array.isArray(obj.models)
            ? obj.models.filter(
                m => !(m && typeof m === 'object' && (m as Record<string, unknown>).provider === key)
              )
            : [];
          for (const m of channel.models) {
            prevModels.push({
              id: m,
              provider: key,
              name: m,
              wireModel: m,
              capabilities: { supports: { toolCalls: true, streaming: true } },
            });
          }
          obj.models = prevModels;
          stampMeta(obj, refEnvName);
        },
      };
    case 'codebuddy-code':
      // 2026-12-23 实测（codebuddy 2.191.1）：models.json 只声明模型清单（字面量 apiKey/url 无效），
      // 鉴权只认子进程环境变量 CODEBUDDY_API_KEY / CODEBUDDY_BASE_URL（由 channelEnvFor 合并注入）。
      // 条目上的 `opcChannel` 标记字段与顶层 `__opcChannels` 均已实测被容忍；ACP 模型值为 `custom-local:<id>`。
      return {
        patch: obj => {
          const prevModels = Array.isArray(obj.models)
            ? (obj.models as Array<Record<string, unknown>>).filter(
                m => !(m && typeof m === 'object' && m.opcChannel === channel.id)
              )
            : [];
          for (const m of channel.models) {
            prevModels.push({ id: m, name: m, vendor: 'OPC', opcChannel: channel.id });
          }
          obj.models = prevModels;
          const prevAvail = Array.isArray(obj.availableModels)
            ? obj.availableModels.filter(v => typeof v !== 'string' || !v.startsWith('custom-local:'))
            : [];
          const managedAvail = prevModels
            .filter(m => m && typeof m === 'object' && typeof m.opcChannel === 'string')
            .map(m => `custom-local:${String((m as Record<string, unknown>).id)}`);
          obj.availableModels = [...new Set([...prevAvail.map(String), ...managedAvail])];
          stampMeta(obj, refEnvName);
        },
      };
    case 'minimax-code':
      // 2026-12-23 实测（mcode 0.8.2）：
      // - options.apiKey 只认字面量（{env:}/${} 占位均 Authentication required）→ 与 qwen 同类明文特例，
      //   ~/.minimax/ 本就是 mcode 自家凭据目录（auth.json 明文同目录），泄露面与官方配置一致；
      // - 必须写 defaultModel（`opc-<id>/<model>`）才能通过未订阅登录态的会话初始化；
      // - npm 用 '@ai-sdk/anthropic'，baseURL 走 /v1/messages，请求头 x-api-key 实测鉴权通过；
      // - 顶层 `__opcChannels` 元数据实测被容忍 → 走标准 stampMeta。
      return {
        patch: obj => {
          const providers =
            (obj.provider && typeof obj.provider === 'object' ? obj.provider : {}) as Record<string, unknown>;
          const models: Record<string, unknown> = {};
          // limit 必填：缺失时 mcode 会发一个越界的 max_tokens，上游直接报
          // `field MaxTokens invalid, should be in [1, 65536]`。output 取 32768（≤65536），
          // context 取常见的 128k；模型实际窗口更小时由上游按请求校验。
          for (const m of channel.models) {
            models[m] = { name: m, tool_call: true, limit: { context: 128000, output: 32768 } };
          }
          providers[key] = {
            name: channel.name,
            npm: '@ai-sdk/anthropic',
            options: {
              apiKey: channel.apiKey.trim(),
              baseURL: channel.baseUrl,
            },
            models,
          };
          obj.provider = providers;
          if (channel.models[0]) obj.defaultModel = `${key}/${channel.models[0]}`;
          stampMeta(obj, refEnvName);
        },
      };
    default:
      throw new Error(`尚未实现写配置适配器：${spec.agentId}`);
  }
}

/** 按目标格式解析已有配置；YAML 与 JSON/JSONC 必须走各自解析器。 */
function parseStructured(spec: WriterSpec, text: string): Record<string, unknown> {
  if (spec.format === 'yaml') {
    const parsed = YAML.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return parsed as Record<string, unknown>;
  }
  return parseJsonConfig(text);
}

/* ── DSH：profile 覆盖层 cordis.patch.yml（顶层 YAML 数组）───────────────── */

/** DSH `llm-pi-ai` 模型条目的保守上下文窗口（pi-ai 需要正数 contextWindow 参与压缩阈值计算）。 */
const DSH_MODEL_CONTEXT_WINDOW = 131072;

function dshProtocolApi(channel: Pick<WriteChannelInput, 'protocols'>): string {
  if (!channel.protocols.some(p => p === 'chat' || p === 'anthropic')) {
    throw new Error(`协议 ${channel.protocols.join('/')} 不适合 deepseek-harness`);
  }
  return channel.protocols.includes('anthropic') ? 'anthropic-messages' : 'openai-completions';
}

function dshProviderEntry(channel: WriteChannelInput, refEnvName: string): Record<string, unknown> {
  return {
    api: dshProtocolApi(channel),
    apiKeyEnv: refEnvName,
    baseURL: writtenBaseUrlFor('deepseek-harness', channel),
    models: channel.models.map(m => ({ id: m, name: m, contextWindow: DSH_MODEL_CONTEXT_WINDOW })),
  };
}

/** 解析 cordis.patch.yml 的顶层数组；空文件返回 []，非数组抛错（触发备份回滚，绝不覆盖用户文件）。 */
function parseDshPatchRows(text: string): Array<Record<string, unknown>> {
  if (!text.trim()) return [];
  const parsed = YAML.parse(text);
  if (parsed === null || parsed === undefined) return [];
  if (!Array.isArray(parsed)) {
    throw new Error('cordis.patch.yml 顶层应为 YAML 数组（非数组结构已拒绝写入并回滚）');
  }
  return parsed as Array<Record<string, unknown>>;
}

/** 保留文件开头的 # 注释头（DSH 自带说明头），其余交给 YAML.stringify。 */
function stringifyDshRows(rows: Array<Record<string, unknown>>, original: string): string {
  const eol = original.includes('\r\n') ? '\r\n' : '\n';
  const headerLines: string[] = [];
  for (const line of original.split(/\r?\n/)) {
    if (line.trim().startsWith('#')) headerLines.push(line);
    else if (!line.trim()) continue;
    else break;
  }
  const body = YAML.stringify(rows, { lineWidth: 0 }).replace(/\n/g, eol);
  return headerLines.length ? `${headerLines.join(eol)}${eol}${body}` : body;
}

function findDshLlmRow(rows: Array<Record<string, unknown>>): Record<string, unknown> | undefined {
  return rows.find(r => r && typeof r === 'object' && r.id === 'llm-pi-ai');
}

/** 渲染 cordis.patch.yml：只在 `id: llm-pi-ai` 条目下增改 `providers[opc-<id>]`，不动用户其他 provider / 条目 / 默认模型。 */
export function renderDshPatchRows(channel: WriteChannelInput, original: string): string {
  const ref = channelRefEnvName(channel.id);
  const rows = parseDshPatchRows(original).map(r => structuredClone(r));
  let row = findDshLlmRow(rows);
  if (!row) {
    row = { id: 'llm-pi-ai', name: '@deepseek-ai/dsh-llm-pi-ai', config: {} };
    rows.push(row);
  }
  const cfg = (row.config && typeof row.config === 'object' && !Array.isArray(row.config)
    ? row.config
    : {}) as Record<string, unknown>;
  const providers = (cfg.providers && typeof cfg.providers === 'object' && !Array.isArray(cfg.providers)
    ? cfg.providers
    : {}) as Record<string, unknown>;
  providers[managedKey(channel.id)] = dshProviderEntry(channel, ref);
  cfg.providers = providers;
  row.config = cfg;
  if (!row.name) row.name = '@deepseek-ai/dsh-llm-pi-ai';
  return stringifyDshRows(rows, original);
}

/** 摘除 DSH 受管 provider：同时兼容新版 cordis.patch.yml（数组）与旧 settings.yaml（对象）。 */
export function stripDshChannelText(channelId: string, current: string): string {
  if (!current.trim()) return current;
  const parsed = YAML.parse(current);
  const key = managedKey(channelId);
  if (Array.isArray(parsed)) {
    const rows = structuredClone(parsed) as Array<Record<string, unknown>>;
    const row = findDshLlmRow(rows);
    const providers = (row?.config as Record<string, unknown> | undefined)?.providers as
      | Record<string, unknown>
      | undefined;
    if (providers && typeof providers === 'object') delete providers[key];
    return stringifyDshRows(rows, current);
  }
  if (parsed && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>;
    const llm = obj['llm-pi-ai'] as Record<string, unknown> | undefined;
    if (llm?.providers && typeof llm.providers === 'object') {
      delete (llm.providers as Record<string, unknown>)[key];
    }
    stripManagedFromJson(obj, channelId);
    const eol = current.includes('\r\n') ? '\r\n' : '\n';
    return YAML.stringify(obj, { lineWidth: 0 }).replace(/\n/g, eol);
  }
  return current;
}

/** 清理旧版写错的 `%APPDATA%\dsh\settings.yaml`：按 `__opcChannels` 记录把 OPC 写过的 provider 与元数据一并摘掉。 */
export function cleanLegacyDshSettingsText(current: string): string {
  if (!current.trim()) return current;
  const obj = YAML.parse(current) as Record<string, unknown> | null;
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return current;
  const meta = readOpcMeta(obj);
  for (const channelId of Object.keys(meta)) {
    const key = managedKey(channelId);
    const llm = obj['llm-pi-ai'] as Record<string, unknown> | undefined;
    const providers = llm?.providers as Record<string, unknown> | undefined;
    if (providers && typeof providers === 'object') delete providers[key];
    stripManagedFromJson(obj, channelId);
  }
  const metaAfter = obj.__opcChannels as Record<string, unknown> | undefined;
  if (metaAfter && Object.keys(metaAfter).length === 0) delete obj.__opcChannels;
  return YAML.stringify(obj, { lineWidth: 0 });
}

/** 渲染写后文本（纯函数，供闸门断言；不触碰磁盘）。 */
export function renderWriterText(
  spec: WriterSpec,
  channel: WriteChannelInput,
  original: string,
  _env: NodeJS.ProcessEnv = process.env
): string {
  if (spec.agentId === 'deepseek-harness') return renderDshPatchRows(channel, original);
  const ref = channelRefEnvName(channel.id);
  const rendered = renderManagedContent(spec, channel, ref);
  const eol = original.includes('\r\n') ? '\r\n' : '\n';
  if (rendered.tomlBody !== undefined) {
    return upsertMarkedSection(original, channel.id, rendered.tomlBody, rendered.placement ?? 'end');
  }
  const obj = parseStructured(spec, original);
  rendered.patch!(obj);
  if (spec.format === 'yaml') {
    return YAML.stringify(obj, { lineWidth: 0 }).replace(/\n/g, eol);
  }
  return stringifyJsonConfig(obj, eol);
}

/** 从文本里精确摘除某通道的受管内容（纯函数）。 */
export function stripWriterText(
  spec: WriterSpec,
  channelId: string,
  current: string
): string {
  if (spec.format === 'toml') return stripMarkedSection(current, channelId);
  if (spec.agentId === 'deepseek-harness') return stripDshChannelText(channelId, current);
  const obj = parseStructured(spec, current);
  stripManagedFromJson(obj, channelId);
  return spec.format === 'yaml'
    ? YAML.stringify(obj, { lineWidth: 0 })
    : stringifyJsonConfig(obj);
}

/** 回读校验：受管区存在、变量名引用存在、绝不含明文 Key。 */
export function verifyWrittenText(
  spec: WriterSpec,
  channel: WriteChannelInput,
  written: string
): { ok: true } | { ok: false; error: string } {
  const ref = channelRefEnvName(channel.id);
  const literalKeyOk = spec.agentId === 'qwen' || spec.agentId === 'minimax-code';
  if (!literalKeyOk && written.includes(channel.apiKey.trim()) && channel.apiKey.trim().length >= 8) {
    return { ok: false, error: '明文 Key 落进了对方配置文件（已回滚）' };
  }
  if (!literalKeyOk && !written.includes(ref)) {
    return { ok: false, error: '写后文件里找不到变量名引用（已回滚）' };
  }
  // CodeBuddy Code 的地址走运行时环境变量 CODEBUDDY_BASE_URL 注入（models.json 字面量 url 实测无效）
  if (spec.agentId !== 'codebuddy-code' && !written.includes(writtenBaseUrlFor(spec.agentId, channel))) {
    return { ok: false, error: '写后文件里找不到接口地址（已回滚）' };
  }
  if (spec.format === 'toml') {
    const has = hasMarkedSection(written, channel.id);
    return has ? { ok: true } : { ok: false, error: 'TOML 标记段缺失（已回滚）' };
  }
  if (spec.agentId === 'deepseek-harness') {
    try {
      const rows = parseDshPatchRows(written);
      const row = findDshLlmRow(rows);
      const providers = (row?.config as Record<string, unknown> | undefined)?.providers as
        | Record<string, unknown>
        | undefined;
      const entry = providers?.[managedKey(channel.id)] as Record<string, unknown> | undefined;
      if (!entry) return { ok: false, error: 'DSH llm-pi-ai 受管 provider 键缺失（已回滚）' };
      if (entry.apiKeyEnv !== ref) return { ok: false, error: 'DSH provider apiKeyEnv 变量名引用不匹配（已回滚）' };
      if (entry.baseURL !== writtenBaseUrlFor('deepseek-harness', channel)) {
        return { ok: false, error: 'DSH provider baseURL 不匹配（已回滚）' };
      }
      const models = Array.isArray(entry.models) ? (entry.models as Array<{ id?: unknown }>) : [];
      if (!channel.models.every(m => models.some(item => item && item.id === m))) {
        return { ok: false, error: 'DSH 受管模型条目缺失（已回滚）' };
      }
      return { ok: true };
    } catch (err) {
      return { ok: false, error: `DSH 写后配置解析失败：${(err as Error).message}（已回滚）` };
    }
  }
  try {
    const obj = parseStructured(spec, written);
    if (spec.agentId === 'deveco' || spec.agentId === 'mimo-code') {
      // 严格 schema：不写元数据，靠受管键本身判断归属
      const provider = obj.provider;
      const hit =
        provider && typeof provider === 'object' && !Array.isArray(provider)
          ? (provider as Record<string, unknown>)[managedKey(channel.id)]
          : undefined;
      return hit
        ? { ok: true }
        : { ok: false, error: `${spec.agentId} 受管 provider 键缺失（已回滚）` };
    }
    if (spec.agentId === 'codebuddy-code') {
      const arr = Array.isArray(obj.models) ? (obj.models as Array<Record<string, unknown>>) : [];
      const allPresent = channel.models.every(m =>
        arr.some(item => item && item.id === m && item.opcChannel === channel.id)
      );
      if (!allPresent) return { ok: false, error: 'CodeBuddy 受管模型条目缺失（已回滚）' };
    }
    const meta = readOpcMeta(obj);
    if (meta[channel.id]?.refEnvName !== ref) {
      return { ok: false, error: '__opcChannels 元数据不匹配（已回滚）' };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: `写后配置解析失败：${(err as Error).message}（已回滚）` };
  }
}

/* ── 落盘执行（带备份 / 回读 / 回滚）─────────────────────────────────── */

export interface WriterResult {
  agentId: string;
  file: string;
  status: 'written' | 'restored' | 'skipped' | 'failed';
  backup: string | null;
  verified: boolean;
  error?: string;
}

function writeAtomic(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.opc-tmp`;
  fs.writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, file);
}

/**
 * 对一个通道执行写配置（仅已授权的 agentIds）。
 * 任何一家失败都从备份回滚该家，不影响其他家；返回逐家结果。
 */
export function applyChannelWrites(
  channel: WriteChannelInput,
  authorizedAgentIds: readonly string[],
  env: NodeJS.ProcessEnv = process.env
): WriterResult[] {
  const allowed = new Set(authorizedAgentIds);
  const sync = readSync();
  const perChannel = (sync.records[channel.id] ??= {});
  const results: WriterResult[] = [];

  for (const spec of writableTargets(channel)) {
    if (!allowed.has(spec.agentId)) continue;
    const file = resolveWriterFile(spec, env);
    const existed = fs.existsSync(file);
    const original = existed ? fs.readFileSync(file, 'utf8') : '';
    let backup = '';
    try {
      backup = backupFile(file, spec.agentId);
      const written = renderWriterText(spec, channel, original, env);
      const check = verifyWrittenText(spec, channel, written);
      if (!check.ok) throw new Error(check.error);
      writeAtomic(file, written);
      const reread = fs.readFileSync(file, 'utf8');
      const rereadCheck = verifyWrittenText(spec, channel, reread);
      if (!rereadCheck.ok) throw new Error(rereadCheck.error);
      perChannel[spec.agentId] = {
        agentId: spec.agentId,
        file,
        backup,
        backupMissing: !existed,
        afterHash: hashOf(reread),
        refEnvName: channelRefEnvName(channel.id),
        writtenAt: Date.now(),
      };
      results.push({ agentId: spec.agentId, file, status: 'written', backup, verified: true });
      if (spec.agentId === 'deepseek-harness') {
        // 旧版本误写的 %APPDATA%\dsh\settings.yaml 里还有历史受管 provider（含已删通道残留），
        // 新位置写成功后顺手摘除受管项；用户自己的键不动，失败不影响新配置。
        try {
          const appData = env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
          const legacyFile = path.join(appData, 'dsh', 'settings.yaml');
          if (fs.existsSync(legacyFile)) {
            const cur = fs.readFileSync(legacyFile, 'utf8');
            const cleaned = cleanLegacyDshSettingsText(cur);
            if (cleaned !== cur) writeAtomic(legacyFile, cleaned);
          }
        } catch {
          /* 旧文件清理失败不阻塞 */
        }
      }
    } catch (err) {
      // 失败回滚：优先用备份整文件还原，否则写回原文
      try {
        if (backup && fs.existsSync(backup)) fs.copyFileSync(backup, file);
        else if (original) writeAtomic(file, original);
        else if (fs.existsSync(file)) fs.rmSync(file, { force: true });
      } catch {
        /* 回滚失败不覆盖原始错误 */
      }
      delete perChannel[spec.agentId];
      results.push({
        agentId: spec.agentId, file, status: 'failed', backup,
        verified: false, error: (err as Error).message || '写配置失败',
      });
    }
  }
  writeSync(sync);
  return results;
}

/**
 * 删除通道 / 取消勾选时精确还原：
 *   · 文件未被用户改动（哈希==写后快照）→ 整文件还原备份（一字节不动；原本不存在则删文件）；
 *   · 用户改动过 → 只摘除本通道受管区，绝不覆盖用户内容。
 */
export function removeChannelWrites(
  channelId: string,
  agentIds?: readonly string[],
  env: NodeJS.ProcessEnv = process.env
): WriterResult[] {
  const sync = readSync();
  const perChannel = sync.records[channelId];
  if (!perChannel) return [];
  const only = agentIds ? new Set(agentIds) : null;
  const results: WriterResult[] = [];

  for (const [agentId, rec] of Object.entries(perChannel)) {
    if (only && !only.has(agentId)) continue;
    const spec = writerSpecOf(agentId);
    const file = rec.file || (spec ? resolveWriterFile(spec, env) : '');
    if (!file || !fs.existsSync(file)) {
      results.push({ agentId, file, status: 'restored', backup: rec.backup, verified: true });
      delete perChannel[agentId];
      continue;
    }
    try {
      const current = fs.readFileSync(file, 'utf8');
      const untouched = hashOf(current) === rec.afterHash;
      if (untouched && rec.backup && fs.existsSync(rec.backup)) {
        if (rec.backupMissing) fs.rmSync(file, { force: true });
        else fs.copyFileSync(rec.backup, file);
      } else if (spec) {
        const stripped = stripWriterText(spec, channelId, current);
        writeAtomic(file, stripped);
      }
      delete perChannel[agentId];
      results.push({ agentId, file, status: 'restored', backup: rec.backup, verified: true });
    } catch (err) {
      results.push({
        agentId, file, status: 'failed', backup: rec.backup, verified: false,
        error: (err as Error).message || '还原失败',
      });
    }
  }
  if (Object.keys(perChannel).length === 0) delete sync.records[channelId];
  writeSync(sync);
  return results;
}

/** 查询某通道已写配置的目标（供同步状态徽标展示）。 */
export function writtenTargetsOf(channelId: string): Record<string, WriteRecord> {
  return readSync().records[channelId] ?? {};
}

/** 清空写配置状态（测试用，不动真实文件）。 */
export function __resetChannelWriterSync(): void {
  writeSync(emptySync());
}
