/**
 * SDK 类 Agent（Claude Code / Codex / WorkBuddy）的多账号管理与运行环境隔离。
 *
 * 设计要点：
 *   1. OAuth / 客户端登录态账号通过官方原生目录环境变量隔离：
 *      - claude:    CLAUDE_CONFIG_DIR
 *      - codex:     CODEX_HOME
 *      - workbuddy: CODEBUDDY_CONFIG_DIR
 *      `default` 账号不覆盖目录环境变量，完全沿用系统原生目录（零侵入）。
 *   2. API Key / 中转站账号（claude / codex）同时隔离目录并注入 Key / BaseURL，
 *      避免全局 `~/.claude` 或 `~/.codex` 里的 OAuth 登录态与 API Key 互相干扰。
 *   3. 绝不修改主进程 `process.env`：每次启动子进程 / SDK query 时按当前账号
 *      组装独立 `env` 对象，并发会话与群聊互不串号。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { dataDirPath } from './paths.js';
import { registerKnownSecrets } from './secret-registry.js';
import {
  credentialCryptoUnavailableReason,
  decryptStoreText,
  encryptStoreText,
  isCredentialEncryptionReady,
  isEncryptedEnvelope,
} from './credential-crypto.js';

export type SdkAccountMode = 'oauth' | 'apikey';

export interface SdkAccountEntry {
  id: string;
  label: string;
  mode: SdkAccountMode;
  /** oauth 非默认账号或 apikey 账号的隔离目录 */
  configDir?: string;
  /** apikey 模式下的密钥与可选中转地址 */
  apiKey?: string;
  baseUrl?: string;
  createdAt: string;
}

export interface SdkAccountView {
  id: string;
  label: string;
  mode: SdkAccountMode;
  isDefault: boolean;
  authenticated: boolean;
  maskedKey?: string;
  baseUrl?: string;
  configDir?: string;
  createdAt: string;
}

interface AgentAccountStore {
  active: string;
  accounts: Record<string, SdkAccountEntry>;
}

type RootStore = Record<string, AgentAccountStore>;

interface SdkAccountSpec {
  envDirVar: string;
  defaultDir: () => string;
  supportsApiKey: boolean;
  supportsOAuthLogin: boolean;
  apiKeyEnv?: string;
  baseUrlEnv?: string;
  hasAuthInDir: (dir: string) => boolean;
}

const DEFAULT_ID = 'default';

function hasAnyFile(dir: string, relPaths: string[]): boolean {
  for (const rel of relPaths) {
    try {
      const p = path.join(dir, rel);
      if (fs.existsSync(p) && fs.statSync(p).size > 0) return true;
    } catch {
      /* 忽略不可读路径 */
    }
  }
  return false;
}

const SDK_SPECS: Record<string, SdkAccountSpec> = {
  claude: {
    envDirVar: 'CLAUDE_CONFIG_DIR',
    defaultDir: () => path.join(os.homedir(), '.claude'),
    supportsApiKey: true,
    supportsOAuthLogin: true,
    apiKeyEnv: 'ANTHROPIC_API_KEY',
    baseUrlEnv: 'ANTHROPIC_BASE_URL',
    hasAuthInDir: (dir) => {
      if (hasAnyFile(dir, ['.credentials.json', '.claude.json'])) return true;
      // 默认目录时 `.claude.json` 位于 `~/.claude.json`
      if (path.resolve(dir) === path.resolve(path.join(os.homedir(), '.claude'))) {
        return hasAnyFile(os.homedir(), ['.claude.json']);
      }
      return false;
    },
  },
  codex: {
    envDirVar: 'CODEX_HOME',
    defaultDir: () => path.join(os.homedir(), '.codex'),
    supportsApiKey: true,
    supportsOAuthLogin: true,
    apiKeyEnv: 'OPENAI_API_KEY',
    baseUrlEnv: 'OPENAI_BASE_URL',
    hasAuthInDir: (dir) => hasAnyFile(dir, ['auth.json']),
  },
  workbuddy: {
    envDirVar: 'CODEBUDDY_CONFIG_DIR',
    defaultDir: () => path.join(os.homedir(), '.workbuddy'),
    supportsApiKey: false,
    supportsOAuthLogin: false,
    hasAuthInDir: (dir) =>
      hasAnyFile(dir, ['keyblob.json', 'account.json', 'credentials.json']) ||
      fs.existsSync(path.join(dir, 'cache', 'acc-product-config-v3.json')),
  },
};

export function supportsSdkAccounts(agentId: string): boolean {
  return Object.prototype.hasOwnProperty.call(SDK_SPECS, agentId);
}

function storeFilePath(): string {
  return path.join(dataDirPath, 'sdk-accounts.json');
}

function profileDirFor(agentId: string, accountId: string): string {
  return path.join(dataDirPath, 'sdk-accounts', agentId, accountId);
}

function maskKey(key: string | undefined): string | undefined {
  const k = (key ?? '').trim();
  if (!k) return undefined;
  if (k.length <= 8) return `${k.slice(0, 2)}••••`;
  return `${k.slice(0, 4)}••••${k.slice(-4)}`;
}

function ensureDefaultEntry(store: AgentAccountStore): AgentAccountStore {
  if (!store.accounts[DEFAULT_ID]) {
    store.accounts[DEFAULT_ID] = {
      id: DEFAULT_ID,
      label: '默认账号',
      mode: 'oauth',
      createdAt: new Date(0).toISOString(),
    };
  }
  if (!store.active || !store.accounts[store.active]) {
    store.active = DEFAULT_ID;
  }
  return store;
}

/** 已加密但当前环境解不开时置位：拒绝写入，避免覆盖丢数据 */
let lockedReason: string | null = null;
let migrationError: string | null = null;

function parseRoot(parsed: unknown): RootStore {
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    ? (parsed as RootStore)
    : {};
}

function registerAccountSecrets(store: RootStore): void {
  const keys: string[] = [];
  for (const agent of Object.values(store)) {
    for (const acc of Object.values(agent.accounts ?? {})) {
      if (acc?.apiKey) keys.push(acc.apiKey);
    }
  }
  registerKnownSecrets(keys);
}

/**
 * 明文 → 加密的一次性迁移（与 agent-credentials.ts 同一套：先备份 .bak →
 * 写加密 tmp 并回读校验 → rename 覆盖 → 成功后删 .bak；失败保留原文件）。
 */
function migratePlaintextStore(p: string, rawText: string): void {
  const tmpPath = `${p}.enc.tmp`;
  try {
    fs.copyFileSync(p, `${p}.bak`);
    const encrypted = encryptStoreText(rawText);
    fs.writeFileSync(tmpPath, encrypted, { encoding: 'utf8', mode: 0o600 });
    const verify = decryptStoreText(fs.readFileSync(tmpPath, 'utf8'));
    if (!verify.ok || verify.plain !== rawText) throw new Error('加密回读校验不一致');
    fs.renameSync(tmpPath, p);
    try {
      fs.chmodSync(p, 0o600);
    } catch {
      /* Windows chmod 语义有限 */
    }
    migrationError = null;
    try {
      fs.unlinkSync(`${p}.bak`);
    } catch {
      /* 删除遗留备份失败不影响使用 */
    }
    console.log('[SdkAccounts] 多账号存储已从明文迁移为系统钥匙串加密存储');
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      /* 清临时文件失败不影响原文件 */
    }
    migrationError = (err as Error).message || 'migration-failed';
    console.error('[SdkAccounts] 明文迁移失败（原文件保留未动）:', migrationError);
  }
}

function readStore(): RootStore {
  const p = storeFilePath();
  try {
    if (!fs.existsSync(p)) {
      lockedReason = null;
      return {};
    }
    const raw = fs.readFileSync(p, 'utf8');
    const parsed = JSON.parse(raw);
    if (isEncryptedEnvelope(parsed)) {
      const dec = decryptStoreText(raw);
      if (!dec.ok) {
        lockedReason =
          dec.reason === 'no-key'
            ? (credentialCryptoUnavailableReason() ?? 'no-key')
            : 'decrypt-failed';
        return {};
      }
      lockedReason = null;
      try {
        const store = parseRoot(JSON.parse(dec.plain));
        registerAccountSecrets(store);
        return store;
      } catch {
        return {};
      }
    }
    lockedReason = null;
    const store = parseRoot(parsed);
    if (isCredentialEncryptionReady()) migratePlaintextStore(p, raw);
    registerAccountSecrets(store);
    return store;
  } catch {
    return {};
  }
}

function writeStore(store: RootStore): void {
  if (lockedReason) {
    throw new Error(
      `多账号存储已加密，但当前环境无法解密（${lockedReason}），已拒绝覆盖以免丢失数据`
    );
  }
  const p = storeFilePath();
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const plain = JSON.stringify(store, null, 2);
  const payload = isCredentialEncryptionReady() ? encryptStoreText(plain) : plain;
  const tmp = `${p}.tmp`;
  fs.writeFileSync(tmp, payload, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, p);
  try {
    fs.chmodSync(p, 0o600);
  } catch {
    /* Windows chmod 语义有限 */
  }
  registerAccountSecrets(store);
  try {
    if (fs.existsSync(`${p}.bak`)) fs.unlinkSync(`${p}.bak`);
  } catch {
    /* 清理遗留备份失败不影响保存 */
  }
}

export function sdkAccountsStorageStatus(): { encrypted: boolean; locked: boolean; migrationError: string | null } {
  readStore();
  return {
    encrypted: isCredentialEncryptionReady() && !lockedReason,
    locked: Boolean(lockedReason),
    migrationError,
  };
}

function getAgentStore(agentId: string): AgentAccountStore {
  const root = readStore();
  const raw = root[agentId];
  const normalized: AgentAccountStore =
    raw && typeof raw === 'object' && raw.accounts && typeof raw.accounts === 'object'
      ? { active: raw.active || DEFAULT_ID, accounts: { ...raw.accounts } }
      : { active: DEFAULT_ID, accounts: {} };
  return ensureDefaultEntry(normalized);
}

function saveAgentStore(agentId: string, store: AgentAccountStore): void {
  const root = readStore();
  root[agentId] = ensureDefaultEntry(store);
  writeStore(root);
}

function toView(agentId: string, entry: SdkAccountEntry): SdkAccountView {
  const spec = SDK_SPECS[agentId];
  const isDefault = entry.id === DEFAULT_ID;
  const effectiveDir = isDefault
    ? spec.defaultDir()
    : entry.configDir || profileDirFor(agentId, entry.id);

  let authenticated = false;
  if (entry.mode === 'apikey') {
    authenticated = Boolean(entry.apiKey?.trim());
  } else {
    authenticated = spec.hasAuthInDir(effectiveDir);
  }

  return {
    id: entry.id,
    label: entry.label,
    mode: entry.mode,
    isDefault,
    authenticated,
    ...(entry.mode === 'apikey' ? { maskedKey: maskKey(entry.apiKey), baseUrl: entry.baseUrl || undefined } : {}),
    ...(isDefault ? {} : { configDir: effectiveDir }),
    createdAt: entry.createdAt,
  };
}

export function getActiveSdkAccountId(agentId: string): string {
  if (!supportsSdkAccounts(agentId)) return DEFAULT_ID;
  return getAgentStore(agentId).active;
}

export function listSdkAccounts(agentId: string): {
  supported: boolean;
  supportsApiKey: boolean;
  supportsOAuthLogin: boolean;
  active: string;
  accounts: SdkAccountView[];
} {
  const spec = SDK_SPECS[agentId];
  if (!spec) {
    return {
      supported: false,
      supportsApiKey: false,
      supportsOAuthLogin: false,
      active: DEFAULT_ID,
      accounts: [],
    };
  }
  const store = getAgentStore(agentId);
  const accounts = Object.values(store.accounts)
    .sort((a, b) => (a.id === DEFAULT_ID ? -1 : b.id === DEFAULT_ID ? 1 : a.createdAt.localeCompare(b.createdAt)))
    .map(e => toView(agentId, e));

  return {
    supported: true,
    supportsApiKey: spec.supportsApiKey,
    supportsOAuthLogin: spec.supportsOAuthLogin,
    active: store.active,
    accounts,
  };
}

export function createSdkAccount(
  agentId: string,
  input: { label: string; mode: SdkAccountMode; apiKey?: string; baseUrl?: string }
): { active: string; account: SdkAccountView; accounts: SdkAccountView[] } {
  const spec = SDK_SPECS[agentId];
  if (!spec) throw new Error(`Agent ${agentId} 不支持 SDK 多账号`);

  const label = input.label.trim();
  if (!label) throw new Error('账号名称不能为空');

  const mode: SdkAccountMode = input.mode === 'apikey' ? 'apikey' : 'oauth';
  if (mode === 'apikey' && !spec.supportsApiKey) {
    throw new Error(`${agentId} 不支持 API Key 模式`);
  }
  if (mode === 'apikey' && !input.apiKey?.trim()) {
    throw new Error('API Key 不能为空');
  }

  const id = `acc-${randomUUID().slice(0, 8)}`;
  const configDir = profileDirFor(agentId, id);
  fs.mkdirSync(configDir, { recursive: true });

  const entry: SdkAccountEntry = {
    id,
    label,
    mode,
    configDir,
    ...(mode === 'apikey'
      ? {
          apiKey: input.apiKey!.trim(),
          ...(input.baseUrl?.trim() ? { baseUrl: input.baseUrl.trim() } : {}),
        }
      : {}),
    createdAt: new Date().toISOString(),
  };

  const store = getAgentStore(agentId);
  store.accounts[id] = entry;
  store.active = id;
  saveAgentStore(agentId, store);

  const list = listSdkAccounts(agentId);
  return {
    active: list.active,
    account: toView(agentId, entry),
    accounts: list.accounts,
  };
}

export function switchSdkAccount(
  agentId: string,
  accountId: string
): { active: string; account: SdkAccountView; accounts: SdkAccountView[] } {
  if (!supportsSdkAccounts(agentId)) throw new Error(`Agent ${agentId} 不支持 SDK 多账号`);
  const store = getAgentStore(agentId);
  const entry = store.accounts[accountId];
  if (!entry) throw new Error(`账号不存在: ${accountId}`);

  store.active = accountId;
  saveAgentStore(agentId, store);

  const list = listSdkAccounts(agentId);
  return {
    active: list.active,
    account: toView(agentId, entry),
    accounts: list.accounts,
  };
}

export function deleteSdkAccount(
  agentId: string,
  accountId: string
): { active: string; accounts: SdkAccountView[] } {
  if (!supportsSdkAccounts(agentId)) throw new Error(`Agent ${agentId} 不支持 SDK 多账号`);
  if (accountId === DEFAULT_ID) throw new Error('默认账号不可删除');
  const store = getAgentStore(agentId);
  if (!store.accounts[accountId]) throw new Error(`账号不存在: ${accountId}`);

  delete store.accounts[accountId];
  if (store.active === accountId) {
    store.active = DEFAULT_ID;
  }
  saveAgentStore(agentId, store);

  const list = listSdkAccounts(agentId);
  return {
    active: list.active,
    accounts: list.accounts,
  };
}

/**
 * 计算某个 SDK Agent 在指定账号（缺省为当前激活账号）下应注入子进程的环境变量。
 * 默认 OAuth 账号返回空对象（保持零侵入）。
 */
export function sdkAccountEnvFor(agentId: string, accountId?: string | null): Record<string, string> {
  const spec = SDK_SPECS[agentId];
  if (!spec) return {};

  const store = getAgentStore(agentId);
  const targetId = accountId && store.accounts[accountId] ? accountId : store.active;
  const entry = store.accounts[targetId];
  if (!entry) return {};

  if (entry.id === DEFAULT_ID && entry.mode === 'oauth') {
    return {};
  }

  const env: Record<string, string> = {};
  const dir = entry.configDir || profileDirFor(agentId, entry.id);
  fs.mkdirSync(dir, { recursive: true });
  env[spec.envDirVar] = dir;

  if (entry.mode === 'apikey' && spec.apiKeyEnv && entry.apiKey?.trim()) {
    env[spec.apiKeyEnv] = entry.apiKey.trim();
    if (agentId === 'claude') {
      // Claude Code 兼容 ANTHROPIC_AUTH_TOKEN / ANTHROPIC_API_KEY
      env.ANTHROPIC_AUTH_TOKEN = entry.apiKey.trim();
    }
    if (spec.baseUrlEnv && entry.baseUrl?.trim()) {
      env[spec.baseUrlEnv] = entry.baseUrl.trim();
    }
  }
  return env;
}
