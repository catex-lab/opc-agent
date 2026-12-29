/**
 * 应用内的 Agent 凭据（API Key / 接入地址）。
 *
 * ## 为什么需要这个模块
 *
 * 在这之前，`definitions.ts` 的 `authEnvs` 只认**进程环境变量**。开发态没问题
 * （在终端里 `export ARK_API_KEY=...` 再 `npm run dev`），但打包成 Electron
 * 之后用户是双击图标的 —— 进程环境里不可能有这些变量，而界面上**没有任何
 * 地方能填**。于是「豆包 / Gemini 未登录」变成用户自己解不开的死结：
 * 名册写着未登录，点进去也没有登录入口。
 *
 * 这里补的就是那条入口：设置页填 Key → 落盘到 data 目录 → **spawn 某个 Agent 时
 * 按需注入给该 Agent 的子进程**（`credentialEnvFor` / `agentSpawnEnv` / `agentSdkEnv`）。
 *
 * 2026-12-18（P0-05）：**不再把 Key 写进 `process.env`**。以前启动时全量注入
 * 进程环境，等于把每个厂商的 Key 广播给所有子进程与整个 Node 进程（任何插件/
 * 依赖都能读到）。现在进程 env 只反映「用户自己 export 的」；应用内保存的凭据
 * 只在拉起对应 Agent 时经 `agentChildEnv` 的显式变量传入，且 `agentChildEnv`
 * 会剔掉其他厂商的 Key。进程内「是否已配置」的判定走 `credentialLookupEnv()`
 * 只读视图（绝不可传给子进程）。
 *
 * ## 为什么落在 data 目录而不是数据库
 *
 * `chat.db` 会被导出 / 备份 / 拷给别人看会话记录，把密钥混进去等于给每一次
 * 「发个数据库给我看看」都附带一份凭据。凭据单独一个文件，且权限收紧到
 * 仅当前用户可读写（POSIX 0600；Windows 走用户目录 ACL）。
 *
 * ## 加密落盘（1.2 第二步）
 *
 * 2026-12-18 起凭据文件默认**加密落盘**：主密钥由 Electron 主进程生成、
 * 经 OS 钥匙串（`safeStorage`）保护后存到 `data/credential-master.key`，
 * 再经 harness IPC 交给本进程；`agent-credentials.json` 用 AES-256-GCM
 * 加密（见 `credential-crypto.ts`），磁盘上既没有明文 Key 也没有明文主密钥。
 *
 * 旧明文文件在首次读取时一次性迁移：先备份到同目录 `.bak` → 写加密文件
 * 并回读校验 → 成功后删除 `.bak`；任何一步失败都保留原明文文件并记录
 * 错误（`credentialStorageStatus().migrationError`），不丢用户 Key。
 *
 * 拿不到 `safeStorage` 的环境（非 Electron 的 dev / 闸门 / Linux 只有
 * basic_text 后端）**如实降级**为明文 + 0600 权限，并在设置页标注，
 * 不假装加密；已加密文件在无密钥环境里读不出时进入 locked 状态，
 * 拒绝写入以免覆盖丢数据。
 */

import fs from 'fs';
import path from 'path';
import { allAgentDefs, findDef, isRetiredAgentId } from './agents/definitions.js';
import { dataDirPath } from './paths.js';
import { agentChildEnv, agentSdkEnvOverlay } from './child-env.js';
import { maskCredential } from './credential-mask.js';
import { registerKnownSecrets } from './secret-registry.js';
import { setCredentialRefResolver } from './credential-ref.js';
import {
  channelBaseUrlFor,
  channelEnvFor,
  channelProvidesEnvName,
  isKnownChannelBaseUrl,
} from './model-channels.js';

export { maskCredential };
import {
  credentialCryptoBackend,
  credentialCryptoUnavailableReason,
  decryptStoreText,
  encryptStoreText,
  isCredentialEncryptionReady,
  isEncryptedEnvelope,
} from './credential-crypto.js';

/**
 * 落盘结构（#15 多账号 profile，向后兼容）。
 *
 * 旧形状 `{ key, baseUrl }` 依然合法，且**单账号时仍然按旧形状写盘**：
 * 老版本读不懂 `{active, profiles}`，而新版本两种都认。这样升级 / 降级
 * 都不会把用户已经填好的 Key 弄丢，也不用做一次破坏性的数据迁移。
 *
 * 只有当出现第二个账号（或账号名不是 default）时才落成新形状。
 */
interface ProfileEntry {
  key?: string;
  baseUrl?: string;
}

interface ProfileStore {
  active: string;
  profiles: Record<string, ProfileEntry>;
}

type StoredCredential = ProfileEntry | ProfileStore;
type Store = Record<string, StoredCredential>;

const DEFAULT_PROFILE = 'default';

/** 任意落盘形状 → 统一的内存视图。坏的 active 回落到第一个账号，绝不丢 Key。 */
function normalizeEntry(raw: StoredCredential | undefined): ProfileStore {
  const fallback = { active: DEFAULT_PROFILE, profiles: {} as Record<string, ProfileEntry> };
  if (!raw || typeof raw !== 'object') return fallback;
  const maybe = raw as Partial<ProfileStore> & ProfileEntry;
  if (maybe.profiles && typeof maybe.profiles === 'object' && !Array.isArray(maybe.profiles)) {
    const profiles: Record<string, ProfileEntry> = {};
    for (const [name, entry] of Object.entries(maybe.profiles)) {
      if (!entry || typeof entry !== 'object') continue;
      profiles[name] = {
        key: typeof entry.key === 'string' ? entry.key : '',
        baseUrl: typeof entry.baseUrl === 'string' ? entry.baseUrl : '',
      };
    }
    const names = Object.keys(profiles);
    const active = typeof maybe.active === 'string' && names.includes(maybe.active)
      ? maybe.active
      : (names[0] ?? DEFAULT_PROFILE);
    return { active, profiles };
  }
  // 旧形状：整条当作名为 default 的唯一账号
  return {
    active: DEFAULT_PROFILE,
    profiles: {
      [DEFAULT_PROFILE]: {
        key: typeof maybe.key === 'string' ? maybe.key : '',
        baseUrl: typeof maybe.baseUrl === 'string' ? maybe.baseUrl : '',
      },
    },
  };
}

/** 单账号写旧形状（向后兼容），多账号才写新形状。 */
function denormalizeEntry(store: ProfileStore): StoredCredential {
  const names = Object.keys(store.profiles);
  if (names.length === 1 && names[0] === DEFAULT_PROFILE) {
    const only = store.profiles[DEFAULT_PROFILE];
    return { key: (only.key ?? '').trim(), baseUrl: (only.baseUrl ?? '').trim() };
  }
  return { active: store.active, profiles: store.profiles };
}

function entryOf(store: Store, agentId: string): ProfileStore {
  return normalizeEntry(store[agentId]);
}

function activeEntryOf(store: Store, agentId: string): ProfileEntry {
  const norm = entryOf(store, agentId);
  return norm.profiles[norm.active] ?? {};
}

const STORE_PATH = path.join(dataDirPath, 'agent-credentials.json');
const STORE_BACKUP_PATH = `${STORE_PATH}.bak`;

/** 内存镜像：避免每次探测都读盘 */
let cache: Store | null = null;

/** 磁盘上的凭据文件是否为加密信封（null = 文件不存在/未读取） */
/** 已加密但当前环境解不开的原因（非空时拒绝写入，避免覆盖丢 Key） */
let lockedReason: string | null = null;
/** 旧明文一次性迁移失败的原因（原文件保留未动） */
let migrationError: string | null = null;

function parseStoreObject(parsed: unknown): Store {
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Store) : {};
}

/**
 * 旧明文 → 加密的一次性迁移：先备份 `.bak` → 写加密 tmp 并回读校验 →
 * rename 覆盖 → 成功后删 `.bak`。任何一步失败都保留原明文文件并记错误。
 */
function migratePlaintextStore(rawText: string): void {
  const tmpPath = `${STORE_PATH}.enc.tmp`;
  try {
    fs.copyFileSync(STORE_PATH, STORE_BACKUP_PATH);
    const encrypted = encryptStoreText(rawText);
    fs.writeFileSync(tmpPath, encrypted, { encoding: 'utf8', mode: 0o600 });
    const verify = decryptStoreText(fs.readFileSync(tmpPath, 'utf8'));
    if (!verify.ok || verify.plain !== rawText) {
      throw new Error('加密回读校验不一致');
    }
    fs.renameSync(tmpPath, STORE_PATH);
    try {
      fs.chmodSync(STORE_PATH, 0o600);
    } catch {
      /* Windows chmod 语义有限 */
    }
    migrationError = null;
    try {
      fs.unlinkSync(STORE_BACKUP_PATH);
    } catch (err) {
      console.warn('[Credentials] 迁移成功但删除 .bak 失败（不影响使用）:', (err as Error).message);
    }
    console.log('[Credentials] 凭据文件已从明文迁移为系统钥匙串加密存储');
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      /* 清临时文件失败不影响原文件 */
    }
    migrationError = (err as Error).message || 'migration-failed';
    console.error('[Credentials] 明文凭据迁移失败（原文件保留未动）:', migrationError);
  }
}

function registerStoreSecrets(store: Store): void {
  const keys: string[] = [];
  for (const raw of Object.values(store)) {
    const norm = normalizeEntry(raw);
    for (const p of Object.values(norm.profiles)) {
      if (p.key) keys.push(p.key);
    }
  }
  registerKnownSecrets(keys);
}

function readStore(): Store {
  if (cache) return cache;
  let raw: string;
  try {
    raw = fs.readFileSync(STORE_PATH, 'utf8');
  } catch {
    // 文件不存在：当成「还没配过」
    lockedReason = null;
    cache = {};
    registerStoreSecrets(cache);
    return cache;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // 内容坏了都当成「还没配过」。**不要**因此覆盖原文件 ——
    // 解析失败时用户手写的凭据还在，覆盖等于静默销毁它。
    lockedReason = null;
    cache = {};
    registerStoreSecrets(cache);
    return cache;
  }

  if (isEncryptedEnvelope(parsed)) {
    const dec = decryptStoreText(raw);
    if (!dec.ok) {
      lockedReason =
        dec.reason === 'no-key'
          ? (credentialCryptoUnavailableReason() ?? 'no-key')
          : 'decrypt-failed';
      cache = {};
      registerStoreSecrets(cache);
      return cache;
    }
    lockedReason = null;
    try {
      cache = parseStoreObject(JSON.parse(dec.plain));
    } catch {
      cache = {};
    }
    registerStoreSecrets(cache);
    return cache;
  }

  // 旧明文格式：能加密就立即一次性迁移，再把原内容交给内存视图
  lockedReason = null;
  const store = parseStoreObject(parsed);
  if (isCredentialEncryptionReady()) {
    migratePlaintextStore(raw);
  }
  cache = store;
  registerStoreSecrets(cache);
  return cache;
}

function writeStore(next: Store): void {
  if (lockedReason) {
    throw new Error(
      `凭据文件已加密，但当前环境无法解密（${lockedReason}），已拒绝覆盖以免丢失数据`
    );
  }
  const plain = JSON.stringify(next, null, 2);
  const ready = isCredentialEncryptionReady();
  const payload = ready ? encryptStoreText(plain) : plain;
  const tmp = `${STORE_PATH}.tmp`;
  fs.writeFileSync(tmp, payload, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, STORE_PATH);
  // rename 之后权限由 tmp 带来；再显式 chmod 一次，兜住 Windows 上
  // rename 不带权限位的差异（POSIX 下是幂等的）
  try {
    fs.chmodSync(STORE_PATH, 0o600);
  } catch {
    /* Windows 上 chmod 语义有限，失败不影响功能 */
  }
  cache = next;
  registerStoreSecrets(next);
  migrationError = null;
  // 写入已是加密态（或明确降级态）后，遗留的明文 .bak 不该继续躺在盘上
  try {
    if (fs.existsSync(STORE_BACKUP_PATH) && fs.statSync(STORE_BACKUP_PATH).isFile()) {
      fs.unlinkSync(STORE_BACKUP_PATH);
    }
  } catch {
    /* 清理遗留备份失败不影响本次保存 */
  }
}

export interface CredentialStorageStatus {
  /** encrypted = 已用系统钥匙串保护的主密钥加密；plaintext-degraded = 如实降级明文；locked = 加密文件解不开 */
  mode: 'encrypted' | 'plaintext-degraded' | 'locked';
  encrypted: boolean;
  backend: string;
  reason: string | null;
  migrationError: string | null;
}

/** 设置页「凭据如何落盘」的唯一事实出口（不泄露任何 Key 内容） */
export function credentialStorageStatus(): CredentialStorageStatus {
  readStore();
  const ready = isCredentialEncryptionReady();
  const mode = lockedReason ? 'locked' : ready ? 'encrypted' : 'plaintext-degraded';
  return {
    mode,
    encrypted: mode === 'encrypted',
    backend: ready ? credentialCryptoBackend() : 'none',
    reason: lockedReason ?? (ready ? null : credentialCryptoUnavailableReason()),
    migrationError,
  };
}

/** 取某个 Agent 的凭据规格（没有就返回 undefined） */
export function credentialSpecOf(agentId: string) {
  return findDef(agentId)?.credential;
}

/**
 * 某个 Agent 当前激活账号应注入子进程的凭据变量（只含显式要设的，不含宿主环境）。
 *
 * 空串视为「没填」—— 写一个空的环境变量会让 `authEnvs` 的
 * `trim().length > 0` 判断失效，还会让 CLI 以为「Key 存在但为空」。
 */
export function credentialEnvFor(agentId: string): Record<string, string> {
  const spec = credentialSpecOf(agentId);
  if (!spec) return {};
  const entry = activeEntryOf(readStore(), agentId);
  const out: Record<string, string> = {};
  const key = (entry.key ?? '').trim();
  if (key) out[spec.keyEnv[0]] = key;
  if (spec.baseUrlEnv) {
    const base = (entry.baseUrl ?? '').trim().replace(/\/+$/, '');
    if (base) out[spec.baseUrlEnv] = base;
  }
  return out;
}

/**
 * 各 Agent 原生会读取的 base_url / 鉴权令牌类变量。
 *
 * 这些变量已进 child-env 的净化名单（未授权的 Agent 不继承宿主同名变量），
 * 所以这里必须把「本 Agent 自己认的」重新放行，否则用户自己 export 的
 * ANTHROPIC_BASE_URL / OPENAI_BASE_URL 会被净化误伤。
 */
const AGENT_BASE_URL_ENVS: Record<string, readonly string[]> = {
  claude: ['ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN'],
  codex: ['OPENAI_BASE_URL'],
  qwen: ['OPENAI_BASE_URL'],
  workbuddy: ['CODEBUDDY_BASE_URL'],
  opencode: ['OPENAI_BASE_URL', 'ANTHROPIC_BASE_URL'],
};

/** 该 Agent 允许透传 / 注入的凭据变量名（authEnvs + credential.keyEnv + baseUrlEnv + 原生 base_url 变量） */
export function allowedCredentialEnvNames(agentId: string): string[] {
  const def = findDef(agentId);
  if (!def) return [];
  const names = new Set<string>();
  for (const n of def.authEnvs ?? []) names.add(n);
  for (const n of def.credential?.keyEnv ?? []) names.add(n);
  if (def.credential?.baseUrlEnv) names.add(def.credential.baseUrlEnv);
  for (const n of AGENT_BASE_URL_ENVS[agentId] ?? []) names.add(n);
  return [...names];
}

/**
 * 拉起某个 Agent 子进程时用的完整 env：宿主 env（已剔除敏感项）+
 * 该 Agent 已保存的凭据（按需注入）+ 模型通道/工具 Key（作用域内才注入）+
 * 调用方显式变量。
 *
 * 叠加次序：已存凭据 < 模型通道 < 显式变量（sdk 多账号 / 运行时参数优先）。
 * 通道的变量名也进 allow 名单，否则会被 child-env 当成「别家 Key」剔掉。
 */
export function agentSpawnEnv(
  agentId: string,
  extra: Record<string, string | undefined> = {},
  model?: string | null
): NodeJS.ProcessEnv {
  const channelEnv = channelEnvFor(agentId, model);
  return agentChildEnv(
    { ...credentialEnvFor(agentId), ...channelEnv, ...extra },
    {
      allowCredentialEnv: [
        ...allowedCredentialEnvNames(agentId),
        ...Object.keys(channelEnv),
      ],
    }
  );
}

/**
 * 厂商 SDK 通道用的 env 覆盖层（见 child-env.ts agentSdkEnvOverlay）：
 * 把宿主里的敏感变量显式置 undefined 抹掉，再叠加该 Agent 的已存凭据、
 * 模型通道（作用域内）与显式变量。
 */
export function agentSdkEnv(
  agentId: string,
  extra: Record<string, string | undefined> = {},
  model?: string | null
): Record<string, string> {
  const channelEnv = channelEnvFor(agentId, model);
  return agentSdkEnvOverlay(
    { ...credentialEnvFor(agentId), ...channelEnv, ...extra },
    {
      allowCredentialEnv: [
        ...allowedCredentialEnvNames(agentId),
        ...Object.keys(channelEnv),
      ],
    }
  );
}

/**
 * 仅用于**进程内**「这个 Agent 是否已配置凭据」的判定：process.env + 已保存凭据
 * + 模型通道/工具 Key 的只读视图。
 *
 * ⚠️ 绝不能把它传给 spawn / SDK —— 那会把全部厂商 Key 又塞回子进程。
 * 不传 agentId 时叠加全部已保存凭据与全部通道（供跨 Agent 的通用判定）；传了只叠加该 Agent。
 */
export function credentialLookupEnv(agentId?: string): NodeJS.ProcessEnv {
  const store = readStore();
  const out: NodeJS.ProcessEnv = { ...process.env };
  const ids = agentId ? [agentId] : Object.keys(store);
  for (const id of ids) {
    const spec = credentialSpecOf(id);
    if (!spec) continue;
    const entry = activeEntryOf(store, id);
    const key = (entry.key ?? '').trim();
    if (key) out[spec.keyEnv[0]] = key;
    if (spec.baseUrlEnv) {
      const base = (entry.baseUrl ?? '').trim().replace(/\/+$/, '');
      if (base) out[spec.baseUrlEnv] = base;
    }
  }
  if (agentId) {
    Object.assign(out, channelEnvFor(agentId));
  } else {
    for (const def of allAgentDefs()) {
      Object.assign(out, channelEnvFor(def.descriptor.id));
    }
  }
  return out;
}

/**
 * 启动时调用：预热内存镜像。
 *
 * 2026-12-18：**不再把凭据写进 process.env**（P0-05）。以前这里全量注入进程环境，
 * 等于把所有厂商的 Key 广播给所有子进程。现在改为按需注入（见 agentSpawnEnv）。
 * 保留这个函数是给 server/index.ts 的启动顺序留位，并确保冷启动首轮探测前
 * 凭据缓存已就绪。
 */
export function loadAgentCredentials(): void {
  readStore();
}

/**
 * 掩码：只露头尾，够用户确认「填的是哪一把」而不泄露全文。
 * 全应用唯一口径（P0-05）：定义在 credential-mask.ts，这里 re-export 保持旧调用点零改动。
 */

/**
 * 凭据闸查询（供 `credential-ref.ts` 的 resolver 使用）：设置页保存的凭据、
 * 模型通道 / 工具 Key 提供的变量名都算「有凭据」。
 *
 * 以前只看 `process.env[ref]`，而 P0-05 之后设置页保存的 Key 不再写进进程环境，
 * 于是「明明填了 Key，带 credentialRef 的自定义路由一发送就被凭据闸拒掉」。
 */
export function credentialRefAvailable(ref: string): boolean {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(ref)) return false;
  if ((credentialLookupEnv()[ref] ?? '').trim().length > 0) return true;
  return channelProvidesEnvName(ref);
}

/**
 * 某个 Agent 生效的 base_url 覆盖：模型通道优先，其次是「登录配置」里保存的 baseUrl。
 * 给 WorkBuddy 的 SDK endpoint 与 Codex 的启动参数用（这两家不走 baseUrlEnv 注入）。
 */
export function savedBaseUrlFor(agentId: string, model?: string | null): string {
  const fromChannel = channelBaseUrlFor(agentId, model);
  if (fromChannel) return fromChannel;
  return getRawCredential(agentId).baseUrl;
}

/**
 * 「登录配置」里保存的**官方**接入地址：命中已知模型通道地址的一律不认。
 *
 * 2026-12-29 真机根因（WorkBuddy 自带模型持续报 Authentication required）：
 * 用户早先在「登录配置」里填过通道地址 `https://token.sensenova.cn/v1`，
 * `savedBaseUrlFor` 在自带模型时回落到它并作为 SDK `endpoint` 传给 initialize；
 * CLI 随即 `applyEnterpriseEndpoint` 把它写回 `~/.workbuddy-ai/settings.json` 的
 * `enterpriseEndpoint`、把认证切到 selfhosted，官方登录态不再被采用。
 * 启动前清 settings.json 治标 —— initialize 会立刻写回，必须在这里切断注入源。
 */
export function savedOfficialBaseUrlFor(agentId: string): string {
  const saved = getRawCredential(agentId).baseUrl.trim();
  return saved && !isKnownChannelBaseUrl(saved) ? saved : '';
}

/** SDK 会话的官方/通道端点：仅本轮模型归属通道时才注入通道地址，否则用官方登录地址。 */
export function officialSdkEndpointFor(agentId: string, model?: string | null): string {
  return channelBaseUrlFor(agentId, model) || savedOfficialBaseUrlFor(agentId);
}

/**
 * 启动自愈：清掉「登录配置」里被误存成官方 baseUrl 的已知通道地址（保留 Key）。
 * 加密凭据要等 harness 注入主密钥后才可读，因此放在服务启动阶段执行。
 */
export function sanitizeChannelBaseUrlFromCredentials(agentId = 'workbuddy'): boolean {
  const saved = getRawCredential(agentId).baseUrl.trim();
  if (!saved || !isKnownChannelBaseUrl(saved)) return false;
  saveCredential(agentId, { baseUrl: '' });
  console.log(`[Credentials] 已清除 ${agentId} 登录配置里误存的通道地址（保留 API Key）`);
  return true;
}

// 让 credential-ref.ts 的 hasCredentialRef 能看到应用内保存的凭据 / 通道 Key。
// credential-ref 刻意不 import 本模块（避免拉起 DB），所以用 resolver 注入。
setCredentialRefResolver(credentialRefAvailable);

export interface CredentialView {
  agentId: string;
  name: string;
  /** 写入用的变量名（第一个候选） */
  keyEnv: string;
  /** 所有被认可的变量名（界面提示用） */
  keyEnvs: string[];
  baseUrlEnv?: string;
  hint?: string;
  /** 是否已在应用内保存过 */
  configured: boolean;
  /** 掩码后的 Key（未保存为空串） */
  masked: string;
  baseUrl: string;
  /**
   * 环境里是否已有同名变量（可能来自用户自己 export）。
   * 界面据此说明「已通过环境变量配置」，避免用户以为必须再填一遍。
   */
  fromEnv: boolean;
  /** #15：当前激活的账号名（老数据恒为 default） */
  activeProfile: string;
  /** #15：已保存的账号数 */
  profileCount: number;
}

function viewOf(agentId: string): CredentialView | null {
  const def = findDef(agentId);
  const spec = def?.credential;
  if (!def || !spec) return null;

  const norm = entryOf(readStore(), agentId);
  const entry = norm.profiles[norm.active] ?? {};
  const envHit = spec.keyEnv.find(n => (process.env[n] ?? '').trim().length > 0);
  const key = (entry.key ?? '').trim();

  return {
    agentId,
    name: def.descriptor.name,
    keyEnv: spec.keyEnv[0],
    keyEnvs: spec.keyEnv,
    baseUrlEnv: spec.baseUrlEnv,
    hint: spec.hint,
    configured: key.length > 0,
    masked: maskCredential(key),
    baseUrl: (entry.baseUrl ?? '').trim(),
    fromEnv: !key && !!envHit,
    activeProfile: norm.active,
    profileCount: Object.keys(norm.profiles).length,
  };
}

/** 全部「可在应用内配置凭据」的 Agent（设置页据此渲染） */
export function listCredentials(): CredentialView[] {
  // A129：自建厂商不再走这一列表。它们的 Key 由「自定义模型厂商」编辑器
  // 统一管理（同一把 Key 在两个地方各有一个输入框，用户不知道该信哪个）。
  // `saveCredential()` 仍然管它们 —— 只是入口换到 ProviderSettings 里。
  return allAgentDefs()
    .filter(d => !d.descriptor.custom)
    // 下架条目不再出现在设置页：`findDef()` 仍认识它们（历史会话要显示名字），
    // 但「还能不能填 Key」是另一回事 —— 名单层必须跟注册表同口径。
    .filter(d => !isRetiredAgentId(d.descriptor.id))
    .map(d => viewOf(d.descriptor.id))
    .filter((v): v is CredentialView => v !== null);
}

export function getCredential(agentId: string): CredentialView | null {
  return viewOf(agentId);
}

/**
 * 取**原始** Key，只给服务端内部用（目前是厂商连通性测试要拿它发一次请求）。
 *
 * 绝不能出现在任何 API 响应里 —— 对外只有 `getCredential()` 的掩码视图。
 * 之所以测连通时要用明文：测试必须和真实调用发同样的鉴权头，否则测出来的
 * 「通」不成立。
 */
export function getRawCredentialKey(agentId: string): string {
  return getRawCredential(agentId).key;
}

/**
 * 取原始 Key + 接入地址，只给服务端内部用（真实鉴权校验要拿两者各发一次请求）。
 *
 * 与 `getRawCredentialKey()` 同样的红线：**绝不能出现在任何 API 响应里**。
 * 单独留一个「成对」的出口，是因为校验既要 Key 也要网关地址，分两次读会
 * 在「刚保存完」的窗口里读到不一致的两半。
 */
export function getRawCredential(agentId: string): { key: string; baseUrl: string } {
  // #15：只读当前激活的账号。多账号时若还按旧形状的 `entry.key` 取，
  // 校验 / 连通性测试会拿着一个根本不存在的字段永远拿到空串。
  const entry = activeEntryOf(readStore(), agentId);
  return {
    key: (entry.key ?? '').trim(),
    baseUrl: (entry.baseUrl ?? '').trim(),
  };
}

/** 账号名只做最小校验：能显示、不超长、不含控制字符。 */
function normalizeProfileName(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const name = String(raw).trim();
  if (!name) return DEFAULT_PROFILE;
  if (name.length > 32 || /[\u0000-\u001f]/.test(name)) {
    throw new Error('账号名称不合法（不超过 32 个字符，且不能含控制字符）');
  }
  return name;
}

/**
 * 保存凭据。
 *
 * `key` 传空串 = 删除该账号的 Key（界面上的「清除」走 `clearCredential`）。
 * `name` 给了就是「另存为一个账号」，并立刻激活它 —— 用户刚填完新 Key，
 * 下一步就是要用这把 Key，不该再点一次切换。
 */
export function saveCredential(
  agentId: string,
  input: { key?: string; baseUrl?: string; name?: string }
): CredentialView {
  const spec = credentialSpecOf(agentId);
  if (!spec) throw new Error(`该 Agent 不支持在应用内配置凭据：${agentId}`);

  const store = { ...readStore() };
  const norm = entryOf(store, agentId);
  const target = normalizeProfileName(input.name) ?? norm.active;
  const prev = norm.profiles[target] ?? {};
  const entry: ProfileEntry = {
    key: (input.key ?? prev.key ?? '').trim(),
    baseUrl: (input.baseUrl ?? prev.baseUrl ?? '').trim(),
  };

  if (!entry.key && !entry.baseUrl) {
    delete norm.profiles[target];
    const rest = Object.keys(norm.profiles);
    if (rest.length === 0) delete store[agentId];
    else {
      norm.active = rest.includes(DEFAULT_PROFILE) ? DEFAULT_PROFILE : rest[0];
      store[agentId] = denormalizeEntry(norm);
    }
  } else {
    norm.profiles[target] = entry;
    norm.active = target;
    store[agentId] = denormalizeEntry(norm);
  }

  writeStore(store);

  return viewOf(agentId)!;
}

export interface ProfileView {
  name: string;
  configured: boolean;
  /** 掩码，不回传明文 */
  masked: string;
  baseUrl: string;
}

export interface ProfileListView {
  agentId: string;
  active: string;
  profiles: ProfileView[];
}

/** 列出该 Agent 的所有账号（对外只有掩码，没有明文 Key）。 */
export function listProfiles(agentId: string): ProfileListView {
  const norm = entryOf(readStore(), agentId);
  return {
    agentId,
    active: norm.active,
    profiles: Object.entries(norm.profiles).map(([name, e]) => {
      const key = (e.key ?? '').trim();
      return {
        name,
        configured: key.length > 0,
        masked: maskCredential(key),
        baseUrl: (e.baseUrl ?? '').trim(),
      };
    }),
  };
}

/** 切换当前生效的账号。不存在的名字直接抛错，由路由转成 404，不静默纠正。 */
export function switchProfile(agentId: string, name: string): CredentialView {
  if (!credentialSpecOf(agentId)) {
    throw new Error(`该 Agent 不支持在应用内配置凭据：${agentId}`);
  }
  const store = { ...readStore() };
  const norm = entryOf(store, agentId);
  const target = String(name ?? '').trim();
  if (!norm.profiles[target]) throw new Error(`账号不存在：${target}`);

  norm.active = target;
  store[agentId] = denormalizeEntry(norm);
  writeStore(store);

  // 2026-12-18：不再改写 process.env（P0-05）。下一次 spawn 时
  // credentialEnvFor() 会读到新激活账号；清除/切换不会留下上个账号的 baseUrl。
  return viewOf(agentId)!;
}

/** 删一个账号。至少留一个 —— 全清走 `clearCredential()`，语义不同。 */
export function deleteProfile(agentId: string, name: string): ProfileListView {
  if (!credentialSpecOf(agentId)) {
    throw new Error(`该 Agent 不支持在应用内配置凭据：${agentId}`);
  }
  const store = { ...readStore() };
  const norm = entryOf(store, agentId);
  const target = String(name ?? '').trim();
  if (!norm.profiles[target]) throw new Error(`账号不存在：${target}`);
  if (Object.keys(norm.profiles).length <= 1) {
    throw new Error('至少保留一个账号；要全部清除请用「清除」');
  }

  delete norm.profiles[target];
  const rest = Object.keys(norm.profiles);
  if (norm.active === target) {
    norm.active = rest.includes(DEFAULT_PROFILE) ? DEFAULT_PROFILE : rest[0];
  }
  store[agentId] = denormalizeEntry(norm);
  writeStore(store);
  return listProfiles(agentId);
}

export function clearCredential(agentId: string): CredentialView | null {
  const spec = credentialSpecOf(agentId);
  if (!spec) return null;
  const store = { ...readStore() };
  delete store[agentId];
  writeStore(store);
  return viewOf(agentId);
}

/** 测试用：清掉内存镜像（下次读盘） */
export function __resetCredentialCache(): void {
  cache = null;
}
