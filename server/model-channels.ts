/**
 * 「模型通道」与「工具 Key」的本地存储（加密落盘）。
 *
 * ## 两件事分开建模
 *
 * - **模型通道**：换 Agent 自己用的模型与计费（地址 + Key + 协议 + 模型 + 作用域）。
 *   只对声明了对应协议的 Agent 生效（Claude Code 认 Anthropic、Qwen Code 认
 *   Chat Completions、Codex 认 Responses……见 `shared/model-channel.ts` 分档表）。
 * - **工具 Key**：给 Agent 的 shell 工具用（如 `GEMINI_API_KEY` 给生图/转字幕脚本），
 *   作用域内注入同名环境变量，与模型通道互不干扰。
 *
 * ## 安全红线
 *
 * - Key 只进加密存储（复用 `credential-crypto.ts` 的 AES-256-GCM 信封，与
 *   `agent-credentials.json` 共用同一把系统钥匙串保护的主密钥）；对外视图只回
 *   掩码（`maskCredential`），明文 Key 永不出现在任何 API 响应里。
 * - **作用域即白名单**：`channelEnvFor(agentId)` 只返回对 `agentId` 生效的通道，
 *   没勾选的 Agent 拿不到这把 Key 与 base_url。
 * - 明文 Key 在读写时登记进 `secret-registry`，供落库前输出脱敏使用。
 *
 * ## 落盘位置
 *
 * `data/model-channels.json`（不进版本库、不进导出/备份的会话库）。
 */

import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { dataDirPath } from './paths.js';
import { maskCredential } from './credential-mask.js';
import { registerKnownSecrets } from './secret-registry.js';
import { setDynamicProviderEnvNames } from './child-env.js';
import {
  credentialCryptoBackend,
  credentialCryptoUnavailableReason,
  decryptStoreText,
  encryptStoreText,
  isCredentialEncryptionReady,
  isEncryptedEnvelope,
} from './credential-crypto.js';
import { normalizeBaseUrl } from '../shared/providerUrl.js';
import {
  CHANNEL_AGENT_TARGETS,
  CHANNEL_PROTOCOLS,
  CURRENT_CHANNEL_PHASE,
  agentChannelEligibility,
  channelAppliesTo,
  channelTarget,
  effectiveScopeAgents,
  isChannelProtocol,
  type ChannelMethod,
  type ChannelNote,
  type ChannelProtocol,
  type ChannelReason,
  type ChannelScope,
} from '../shared/model-channel.js';
import {
  applyChannelWrites,
  channelModelRefOf,
  channelRefEnvName,
  previewWritePlan,
  removeChannelWrites,
  writableTargets,
  writtenTargetsOf,
  type WriteChannelInput,
} from './channel-writers.js';
import { managedKey } from './channel-writer-formats.js';
import { channelOwnsModel } from '../shared/model-ref.js';

export interface ModelChannelRecord {
  id: string;
  name: string;
  preset?: string;
  protocols: ChannelProtocol[];
  baseUrl: string;
  /** 明文只存在于内存与加密文件中；对外视图一律走 maskCredential */
  apiKey: string;
  models: string[];
  scope: ChannelScope;
  createdAt: number;
  updatedAt: number;
}

export interface ToolKeyRecord {
  id: string;
  name: string;
  envName: string;
  apiKey: string;
  scope: ChannelScope;
  createdAt: number;
  updatedAt: number;
}

interface StoreShape {
  version: 1;
  channels: ModelChannelRecord[];
  toolKeys: ToolKeyRecord[];
}

export interface ChannelWriteStatus {
  status: 'planned' | 'written' | 'restored' | 'failed';
  file?: string;
  backup?: string;
  verified?: boolean;
  error?: string;
}

export interface ChannelSyncEntry {
  agentId: string;
  status: 'synced' | 'unsupported';
  reason?: ChannelReason;
  scope?: 'opc-only' | 'opc-and-cli';
  via?: ChannelMethod;
  note?: ChannelNote;
  /** 实际注入的变量名（只有名字，没有值） */
  env?: string[];
  /** 写配置路逐家状态（只有路径 / 变量名 / 校验结果，没有明文） */
  write?: ChannelWriteStatus;
}

export interface ChannelView {
  id: string;
  name: string;
  preset?: string;
  protocols: ChannelProtocol[];
  baseUrl: string;
  maskedKey: string;
  hasKey: boolean;
  models: string[];
  scope: ChannelScope;
  createdAt: number;
  updatedAt: number;
  /** 当前协议与作用域下真正生效的 Agent */
  effectiveAgents: string[];
  /** 逐家同步状态（生效的 + 被勾选但因协议/分档不能同步的） */
  sync: ChannelSyncEntry[];
}

export interface ToolKeyView {
  id: string;
  name: string;
  envName: string;
  maskedKey: string;
  hasKey: boolean;
  scope: ChannelScope;
  createdAt: number;
  updatedAt: number;
}

export interface ChannelStorageStatus {
  mode: 'encrypted' | 'plaintext-degraded' | 'locked';
  encrypted: boolean;
  backend: string;
  reason: string | null;
  migrationError: string | null;
}

export interface ModelChannelStoreView {
  channels: ChannelView[];
  toolKeys: ToolKeyView[];
  storage: ChannelStorageStatus;
}

const STORE_PATH = path.join(dataDirPath, 'model-channels.json');
const STORE_BACKUP_PATH = `${STORE_PATH}.bak`;

let cache: StoreShape | null = null;
let lockedReason: string | null = null;
let migrationError: string | null = null;

function emptyStore(): StoreShape {
  return { version: 1, channels: [], toolKeys: [] };
}

function normalizeScope(raw: unknown): ChannelScope {
  const r = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const mode = r.mode === 'all' ? 'all' : 'selected';
  const known = new Set(CHANNEL_AGENT_TARGETS.map(t => t.agentId));
  const agents = Array.isArray(r.agents)
    ? [...new Set(r.agents.map(a => String(a)).filter(a => known.has(a)))]
    : [];
  return { mode, agents: mode === 'all' ? [] : agents };
}

function parseStoreObject(parsed: unknown): StoreShape {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return emptyStore();
  const raw = parsed as Record<string, unknown>;
  const channels: ModelChannelRecord[] = [];
  for (const item of Array.isArray(raw.channels) ? raw.channels : []) {
    if (!item || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    const id = typeof r.id === 'string' ? r.id : '';
    if (!id) continue;
    const protocols = Array.isArray(r.protocols)
      ? r.protocols.filter(isChannelProtocol)
      : [];
    const models = Array.isArray(r.models)
      ? r.models.map(m => String(m).trim()).filter(Boolean)
      : [];
    channels.push({
      id,
      name: typeof r.name === 'string' ? r.name : id,
      ...(typeof r.preset === 'string' && r.preset ? { preset: r.preset } : {}),
      protocols,
      baseUrl: typeof r.baseUrl === 'string' ? r.baseUrl : '',
      apiKey: typeof r.apiKey === 'string' ? r.apiKey : '',
      models,
      scope: normalizeScope(r.scope),
      createdAt: Number(r.createdAt) || Date.now(),
      updatedAt: Number(r.updatedAt) || Number(r.createdAt) || Date.now(),
    });
  }
  const toolKeys: ToolKeyRecord[] = [];
  for (const item of Array.isArray(raw.toolKeys) ? raw.toolKeys : []) {
    if (!item || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    const id = typeof r.id === 'string' ? r.id : '';
    const envName = typeof r.envName === 'string' ? r.envName : '';
    if (!id || !envName) continue;
    toolKeys.push({
      id,
      name: typeof r.name === 'string' ? r.name : envName,
      envName,
      apiKey: typeof r.apiKey === 'string' ? r.apiKey : '',
      scope: normalizeScope(r.scope),
      createdAt: Number(r.createdAt) || Date.now(),
      updatedAt: Number(r.updatedAt) || Number(r.createdAt) || Date.now(),
    });
  }
  return { version: 1, channels, toolKeys };
}

function registerSecrets(store: StoreShape): void {
  registerKnownSecrets(store.channels.map(c => c.apiKey));
  registerKnownSecrets(store.toolKeys.map(t => t.apiKey));
  // 工具 Key 的变量名是用户自定义的，登记进 child-env 净化名单：
  // 未勾选的 Agent 连宿主里的同名变量都拿不到（作用域即白名单）。
  setDynamicProviderEnvNames(store.toolKeys.map(t => t.envName));
}

function migratePlaintextStore(rawText: string): void {
  const tmpPath = `${STORE_PATH}.enc.tmp`;
  try {
    fs.copyFileSync(STORE_PATH, STORE_BACKUP_PATH);
    const encrypted = encryptStoreText(rawText);
    fs.writeFileSync(tmpPath, encrypted, { encoding: 'utf8', mode: 0o600 });
    const verify = decryptStoreText(fs.readFileSync(tmpPath, 'utf8'));
    if (!verify.ok || verify.plain !== rawText) throw new Error('加密回读校验不一致');
    fs.renameSync(tmpPath, STORE_PATH);
    try {
      fs.chmodSync(STORE_PATH, 0o600);
    } catch {
      /* Windows chmod 语义有限 */
    }
    migrationError = null;
    try {
      fs.unlinkSync(STORE_BACKUP_PATH);
    } catch {
      /* 删除遗留备份失败不影响使用 */
    }
    console.log('[ModelChannels] 通道存储已从明文迁移为系统钥匙串加密存储');
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      /* 清临时文件失败不影响原文件 */
    }
    migrationError = (err as Error).message || 'migration-failed';
    console.error('[ModelChannels] 明文迁移失败（原文件保留未动）:', migrationError);
  }
}

function readStore(): StoreShape {
  if (cache) return cache;
  let raw: string;
  try {
    raw = fs.readFileSync(STORE_PATH, 'utf8');
  } catch {
    lockedReason = null;
    cache = emptyStore();
    return cache;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    lockedReason = null;
    cache = emptyStore();
    return cache;
  }
  if (isEncryptedEnvelope(parsed)) {
    const dec = decryptStoreText(raw);
    if (!dec.ok) {
      lockedReason =
        dec.reason === 'no-key'
          ? (credentialCryptoUnavailableReason() ?? 'no-key')
          : 'decrypt-failed';
      cache = emptyStore();
      return cache;
    }
    lockedReason = null;
    try {
      cache = parseStoreObject(JSON.parse(dec.plain));
    } catch {
      cache = emptyStore();
    }
    registerSecrets(cache);
    return cache;
  }
  lockedReason = null;
  const store = parseStoreObject(parsed);
  if (isCredentialEncryptionReady()) migratePlaintextStore(raw);
  cache = store;
  registerSecrets(cache);
  return cache;
}

function writeStore(next: StoreShape): void {
  if (lockedReason) {
    throw new Error(
      `通道存储已加密，但当前环境无法解密（${lockedReason}），已拒绝覆盖以免丢失数据`
    );
  }
  const plain = JSON.stringify(next, null, 2);
  const ready = isCredentialEncryptionReady();
  const payload = ready ? encryptStoreText(plain) : plain;
  const tmp = `${STORE_PATH}.tmp`;
  fs.mkdirSync(path.dirname(STORE_PATH), { recursive: true });
  fs.writeFileSync(tmp, payload, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, STORE_PATH);
  try {
    fs.chmodSync(STORE_PATH, 0o600);
  } catch {
    /* Windows chmod 语义有限 */
  }
  cache = next;
  migrationError = null;
  registerSecrets(next);
  try {
    if (fs.existsSync(STORE_BACKUP_PATH) && fs.statSync(STORE_BACKUP_PATH).isFile()) {
      fs.unlinkSync(STORE_BACKUP_PATH);
    }
  } catch {
    /* 清理遗留备份失败不影响本次保存 */
  }
}

export function channelStorageStatus(): ChannelStorageStatus {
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

/* ── 输入校验 ─────────────────────────────────────────────────────── */

const CONTROL_RE = /[\u0000-\u001f]/;
const PRESET_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

/** 工具 Key 不允许占用这些变量名：会破坏子进程或撞上本应用自身的敏感变量。 */
const RESERVED_ENV_NAMES = new Set([
  'PATH', 'PATHEXT', 'HOME', 'USERPROFILE', 'TEMP', 'TMP', 'TMPDIR', 'SHELL', 'COMSPEC',
  'NODE_OPTIONS', 'NODE_PATH', 'ELECTRON_RUN_AS_NODE', 'BROWSER',
  'OPC_LOCAL_TOKEN', 'OPC_UPDATE_PUBLIC_KEY', 'OPC_UPDATE_REPO',
  'OPC_UPDATE_MANIFEST_URL', 'OPC_UPDATE_ALLOW_OVERRIDE', 'OPC_UPDATE_STAGING_DIR',
  'OPC_CDP_ENDPOINT', 'OPC_CDP_TARGET',
]);

export interface ChannelInput {
  name: string;
  preset?: string;
  protocols: ChannelProtocol[];
  baseUrl: string;
  apiKey?: string;
  models: string[];
  scope: ChannelScope;
}

export type ChannelInputResult =
  | { ok: true; value: ChannelInput }
  | { ok: false; error: string };

function normalizeProtocols(raw: unknown): ChannelProtocol[] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const set = new Set<ChannelProtocol>();
  for (const item of raw) {
    if (!isChannelProtocol(item)) return null;
    set.add(item);
  }
  // 固定按契约顺序排列，避免同一组协议因为勾选顺序不同被当成两条
  return CHANNEL_PROTOCOLS.filter(p => set.has(p));
}

function normalizeBaseUrlInput(raw: unknown): { ok: true; value: string } | { ok: false; error: string } {
  const base = normalizeBaseUrl(String(raw ?? ''));
  if (!base) return { ok: false, error: '缺少接口地址 base_url' };
  if (/["'\\\s]/.test(base) || CONTROL_RE.test(base)) {
    return { ok: false, error: '接口地址不能包含引号、反斜杠、空白或控制字符' };
  }
  let url: URL;
  try {
    url = new URL(base);
  } catch {
    return { ok: false, error: '接口地址不是合法 URL' };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { ok: false, error: '接口地址只支持 http / https' };
  }
  return { ok: true, value: base };
}

function normalizeModels(raw: unknown): { ok: true; value: string[] } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true, value: [] };
  if (!Array.isArray(raw)) return { ok: false, error: '模型列表必须是数组' };
  const out: string[] = [];
  for (const item of raw) {
    const v = String(item ?? '').trim();
    if (!v) continue;
    if (v.length > 200 || CONTROL_RE.test(v)) {
      return { ok: false, error: '模型名不合法（不超过 200 个字符，不能含控制字符）' };
    }
    if (!out.includes(v)) out.push(v);
    if (out.length > 100) return { ok: false, error: '模型数量过多（最多 100 个）' };
  }
  return { ok: true, value: out };
}

function normalizeApiKeyInput(raw: unknown): { ok: true; value: string | undefined } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true, value: undefined };
  if (typeof raw !== 'string') return { ok: false, error: 'API Key 必须是字符串' };
  const v = raw.trim();
  if (!v) return { ok: true, value: undefined };
  if (v.length > 512 || CONTROL_RE.test(v)) {
    return { ok: false, error: 'API Key 不合法（不超过 512 个字符，不能含控制字符）' };
  }
  return { ok: true, value: v };
}

export function normalizeChannelInput(raw: unknown): ChannelInputResult {
  const r = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};

  const name = String(r.name ?? '').trim();
  if (!name || name.length > 60 || CONTROL_RE.test(name)) {
    return { ok: false, error: '通道名称不合法（1–60 个字符，不能含控制字符）' };
  }

  let preset: string | undefined;
  if (r.preset !== undefined && r.preset !== null && String(r.preset).trim()) {
    const p = String(r.preset).trim();
    if (!PRESET_RE.test(p)) return { ok: false, error: '预设标识不合法' };
    preset = p;
  }

  const protocols = normalizeProtocols(r.protocols);
  if (!protocols) {
    return { ok: false, error: '协议至少选一个，且只能是 chat / anthropic / responses' };
  }

  const base = normalizeBaseUrlInput(r.baseUrl);
  if (!base.ok) return base;

  const apiKey = normalizeApiKeyInput(r.apiKey);
  if (!apiKey.ok) return apiKey;

  const models = normalizeModels(r.models);
  if (!models.ok) return models;

  return {
    ok: true,
    value: {
      name,
      ...(preset ? { preset } : {}),
      protocols,
      baseUrl: base.value,
      ...(apiKey.value ? { apiKey: apiKey.value } : {}),
      models: models.value,
      scope: normalizeScope(r.scope),
    },
  };
}

export interface ToolKeyInput {
  name: string;
  envName: string;
  apiKey?: string;
  scope: ChannelScope;
}

export type ToolKeyInputResult =
  | { ok: true; value: ToolKeyInput }
  | { ok: false; error: string };

export function normalizeToolKeyInput(raw: unknown): ToolKeyInputResult {
  const r = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const name = String(r.name ?? '').trim();
  if (!name || name.length > 60 || CONTROL_RE.test(name)) {
    return { ok: false, error: '工具 Key 名称不合法（1–60 个字符，不能含控制字符）' };
  }
  const envName = String(r.envName ?? '').trim();
  if (!ENV_NAME_RE.test(envName)) {
    return { ok: false, error: '变量名不合法（字母/数字/下划线，不能以数字开头，最多 64 个字符）' };
  }
  if (RESERVED_ENV_NAMES.has(envName) || envName.startsWith('OPC_')) {
    return { ok: false, error: `变量名 ${envName} 为本应用保留，不能用作工具 Key` };
  }
  const apiKey = normalizeApiKeyInput(r.apiKey);
  if (!apiKey.ok) return apiKey;
  return {
    ok: true,
    value: {
      name,
      envName,
      ...(apiKey.value ? { apiKey: apiKey.value } : {}),
      scope: normalizeScope(r.scope),
    },
  };
}

/* ── 视图 ─────────────────────────────────────────────────────────── */

function targetEnv(target: ReturnType<typeof channelTarget>, channel: ModelChannelRecord): Record<string, string> {
  if (!target) return {};
  const key = channel.apiKey.trim();
  const baseUrl = channel.baseUrl.trim();
  if (!key || !baseUrl) return {};
  const out: Record<string, string> = {};
  for (const envName of target.envKeys ?? []) out[envName] = key;
  if (target.baseUrlEnv) out[target.baseUrlEnv] = baseUrl;
  return out;
}

function writeInputOf(record: ModelChannelRecord): WriteChannelInput {
  return {
    id: record.id,
    name: record.name,
    protocols: [...record.protocols],
    baseUrl: record.baseUrl.trim(),
    apiKey: record.apiKey.trim(),
    models: [...record.models],
  };
}

export interface ChannelWriteOptions {
  /** 只有用户在界面明确确认过才传 true；缺省 = 不写任何对方配置文件 */
  authorizeWriteFiles?: boolean;
  /** 本次授权写入的 Agent；缺省 = 当前作用域 + 协议命中的全部写配置目标 */
  writeTargets?: string[];
}

/** 校验写入目标：非法 id 直接报错，不静默纠正。 */
function resolveAuthorizedWriteIds(
  record: ModelChannelRecord,
  opts?: ChannelWriteOptions
): string[] {
  if (opts?.authorizeWriteFiles !== true) return [];
  const writable = new Set(writableTargets(record).map(s => s.agentId));
  const raw = opts.writeTargets === undefined
    ? [...writable]
    : opts.writeTargets;
  if (!Array.isArray(raw)) throw new Error('写入目标必须是数组');
  const ids: string[] = [];
  for (const item of raw) {
    const id = String(item ?? '').trim();
    if (!writable.has(id)) throw new Error(`写入目标 ${id || '(空)'} 不在当前协议允许写配置的 Agent 里`);
    if (!ids.includes(id)) ids.push(id);
  }
  return ids;
}

/** 执行写配置；任一家失败即抛错（调用方据此拒绝保存，不留半截状态）。 */
function applyAuthorizedWrites(record: ModelChannelRecord, ids: readonly string[]): void {
  if (ids.length === 0) return;
  const results = applyChannelWrites(writeInputOf(record), ids);
  const failed = results.filter(r => r.status === 'failed');
  if (failed.length > 0) {
    const detail = failed.map(r => `${r.agentId}：${r.error ?? '写配置失败'}`).join('；');
    throw new Error(`写配置失败（已回滚该文件）：${detail}`);
  }
}

function syncEntriesOf(channel: ModelChannelRecord): ChannelSyncEntry[] {
  const out: ChannelSyncEntry[] = [];
  const effective = new Set(effectiveScopeAgents(channel.protocols, channel.scope, CURRENT_CHANNEL_PHASE));
  const written = writtenTargetsOf(channel.id);
  for (const target of CHANNEL_AGENT_TARGETS) {
    const selected = channel.scope.mode === 'selected' && channel.scope.agents.includes(target.agentId);
    if (!effective.has(target.agentId) && !selected) continue;
    const eligibility = agentChannelEligibility(target, channel.protocols, CURRENT_CHANNEL_PHASE);
    if (effective.has(target.agentId) && eligibility.selectable) {
      const env = Object.keys(targetEnv(target, channel));
      const rec = written[target.agentId];
      if (rec) env.push(rec.refEnvName);
      out.push({
        agentId: target.agentId,
        status: 'synced',
        ...(eligibility.scope ? { scope: eligibility.scope } : {}),
        ...(eligibility.via ? { via: eligibility.via } : {}),
        ...(target.note ? { note: target.note } : {}),
        env,
        ...(rec
          ? { write: { status: 'written', file: rec.file, ...(rec.backup ? { backup: rec.backup } : {}), verified: true } }
          : eligibility.via === 'write-file'
            ? { write: { status: 'planned' } }
            : {}),
      });
    } else {
      out.push({
        agentId: target.agentId,
        status: 'unsupported',
        reason: eligibility.reason ?? 'protocol-mismatch',
      });
    }
  }
  return out;
}

function channelViewOf(channel: ModelChannelRecord): ChannelView {
  const key = channel.apiKey.trim();
  return {
    id: channel.id,
    name: channel.name,
    ...(channel.preset ? { preset: channel.preset } : {}),
    protocols: [...channel.protocols],
    baseUrl: channel.baseUrl,
    maskedKey: maskCredential(key),
    hasKey: key.length > 0,
    models: [...channel.models],
    scope: { mode: channel.scope.mode, agents: [...channel.scope.agents] },
    createdAt: channel.createdAt,
    updatedAt: channel.updatedAt,
    effectiveAgents: effectiveScopeAgents(channel.protocols, channel.scope, CURRENT_CHANNEL_PHASE),
    sync: syncEntriesOf(channel),
  };
}

function toolKeyViewOf(record: ToolKeyRecord): ToolKeyView {
  const key = record.apiKey.trim();
  return {
    id: record.id,
    name: record.name,
    envName: record.envName,
    maskedKey: maskCredential(key),
    hasKey: key.length > 0,
    scope: { mode: record.scope.mode, agents: [...record.scope.agents] },
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

export function listModelChannels(): ModelChannelStoreView {
  const store = readStore();
  return {
    channels: store.channels.map(channelViewOf),
    toolKeys: store.toolKeys.map(toolKeyViewOf),
    storage: channelStorageStatus(),
  };
}

/* ── 通道 CRUD ────────────────────────────────────────────────────── */

export function createChannel(raw: unknown, opts?: ChannelWriteOptions): ChannelView {
  const normalized = normalizeChannelInput(raw);
  if (!normalized.ok) throw new Error(normalized.error);
  if (!normalized.value.apiKey) throw new Error('缺少 API Key');
  const store = readStore();
  const now = Date.now();
  const record: ModelChannelRecord = {
    id: `ch-${randomUUID().replace(/-/g, '').slice(0, 12)}`,
    ...normalized.value,
    apiKey: normalized.value.apiKey,
    createdAt: now,
    updatedAt: now,
  };
  // 先写对方配置、回读通过，再保存通道本身：失败不留半截状态。
  applyAuthorizedWrites(record, resolveAuthorizedWriteIds(record, opts));
  writeStore({ ...store, channels: [...store.channels, record] });
  return channelViewOf(record);
}

export function updateChannel(id: string, raw: unknown, opts?: ChannelWriteOptions): ChannelView | null {
  const normalized = normalizeChannelInput(raw);
  if (!normalized.ok) throw new Error(normalized.error);
  const store = readStore();
  const i = store.channels.findIndex(c => c.id === id);
  if (i < 0) return null;
  const prev = store.channels[i];
  const next: ModelChannelRecord = {
    id,
    ...normalized.value,
    // 编辑时留空 = 保持原 Key；要清空必须删通道
    apiKey: normalized.value.apiKey ?? prev.apiKey,
    createdAt: prev.createdAt,
    updatedAt: Date.now(),
  };

  // 已写过的目标视为「此前已授权」：编辑时刷新受管段，不要求用户重复授权；
  // 但新目标必须本次显式确认。作用域 / 协议改后不再命中的目标精确还原。
  const allowed = new Set(writableTargets(next).map(s => s.agentId));
  const prevWritten = Object.keys(writtenTargetsOf(id)).filter(a => allowed.has(a));
  const authorized = [...new Set([...prevWritten, ...resolveAuthorizedWriteIds(next, opts)])];
  const removed = Object.keys(writtenTargetsOf(id)).filter(a => !authorized.includes(a));
  applyAuthorizedWrites(next, authorized);
  if (removed.length > 0) removeChannelWrites(id, removed);

  const channels = [...store.channels];
  channels[i] = next;
  writeStore({ ...store, channels });
  return channelViewOf(next);
}

export function deleteChannel(id: string): boolean {
  const store = readStore();
  const found = store.channels.some(c => c.id === id);
  if (!found) return false;
  // 先精确还原对方配置，再删通道记录；还原失败也保留错误给调用方看见。
  const results = removeChannelWrites(id);
  const failed = results.filter(r => r.status === 'failed');
  if (failed.length > 0) {
    throw new Error(`删除时还原配置失败：${failed.map(r => `${r.agentId}：${r.error ?? '还原失败'}`).join('；')}`);
  }
  const channels = store.channels.filter(c => c.id !== id);
  writeStore({ ...store, channels });
  return true;
}

/** 取已存通道的明文 Key（只给服务端探测用，绝不进响应 / 日志）。 */
export function rawChannelKeyOf(id: string): string {
  return readStore().channels.find(c => c.id === id)?.apiKey.trim() ?? '';
}

export interface ChannelWritePlan {
  channelId: string;
  refEnvName: string;
  targets: Array<{
    agentId: string;
    file: string;
    format: string;
    exists: boolean;
    protocol: ChannelProtocol;
    refEnvName: string;
  }>;
}

/**
 * 保存前的写配置预览：只回文件名 / 变量名，绝不回 Key。
 * 草稿没有 id 时用占位符 —— 变量名在保存生成 id 后才固定。
 */
export function channelWritePlan(raw: unknown): ChannelWritePlan {
  const r = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const id = typeof r.id === 'string' ? r.id : '';
  let input: WriteChannelInput;
  if (id) {
    const stored = readStore().channels.find(c => c.id === id);
    if (!stored) throw new Error('通道不存在');
    input = writeInputOf(stored);
  } else {
    const normalized = normalizeChannelInput(raw);
    if (!normalized.ok) throw new Error(normalized.error);
    input = {
      id: 'draft',
      name: normalized.value.name,
      protocols: normalized.value.protocols,
      baseUrl: normalized.value.baseUrl,
      // 预览阶段不接触明文：写配置只需要协议决定文件路径
      apiKey: '',
      models: normalized.value.models,
    };
  }
  const targets = previewWritePlan(input).map(t => ({
    agentId: t.agentId,
    file: t.file,
    format: t.format,
    exists: t.exists,
    protocol: t.protocol,
    refEnvName: t.refEnvName,
  }));
  return {
    channelId: id,
    refEnvName: id ? channelRefEnvName(id) : 'OPC_CHANNEL_KEY_<保存后生成>',
    targets,
  };
}

/* ── 工具 Key CRUD ────────────────────────────────────────────────── */

export function createToolKey(raw: unknown): ToolKeyView {
  const normalized = normalizeToolKeyInput(raw);
  if (!normalized.ok) throw new Error(normalized.error);
  if (!normalized.value.apiKey) throw new Error('缺少 API Key');
  const store = readStore();
  if (store.toolKeys.some(t => t.envName === normalized.value.envName)) {
    throw new Error(`变量名 ${normalized.value.envName} 已被另一条工具 Key 占用`);
  }
  const now = Date.now();
  const record: ToolKeyRecord = {
    id: `tk-${randomUUID().replace(/-/g, '').slice(0, 12)}`,
    name: normalized.value.name,
    envName: normalized.value.envName,
    apiKey: normalized.value.apiKey,
    scope: normalized.value.scope,
    createdAt: now,
    updatedAt: now,
  };
  writeStore({ ...store, toolKeys: [...store.toolKeys, record] });
  return toolKeyViewOf(record);
}

export function updateToolKey(id: string, raw: unknown): ToolKeyView | null {
  const normalized = normalizeToolKeyInput(raw);
  if (!normalized.ok) throw new Error(normalized.error);
  const store = readStore();
  const i = store.toolKeys.findIndex(t => t.id === id);
  if (i < 0) return null;
  if (store.toolKeys.some(t => t.id !== id && t.envName === normalized.value.envName)) {
    throw new Error(`变量名 ${normalized.value.envName} 已被另一条工具 Key 占用`);
  }
  const prev = store.toolKeys[i];
  const next: ToolKeyRecord = {
    id,
    name: normalized.value.name,
    envName: normalized.value.envName,
    apiKey: normalized.value.apiKey ?? prev.apiKey,
    scope: normalized.value.scope,
    createdAt: prev.createdAt,
    updatedAt: Date.now(),
  };
  const toolKeys = [...store.toolKeys];
  toolKeys[i] = next;
  writeStore({ ...store, toolKeys });
  return toolKeyViewOf(next);
}

export function deleteToolKey(id: string): boolean {
  const store = readStore();
  const toolKeys = store.toolKeys.filter(t => t.id !== id);
  if (toolKeys.length === store.toolKeys.length) return false;
  writeStore({ ...store, toolKeys });
  return true;
}

/* ── 注入（作用域即白名单） ───────────────────────────────────────── */

function toolKeyAppliesTo(record: ToolKeyRecord, agentId: string): boolean {
  if (record.scope.mode === 'all') return true;
  return record.scope.agents.includes(agentId);
}

/**
 * 该 Agent 启动时应注入的「通道 + 工具 Key」环境变量。
 *
 * - 模型通道：只取**对该 Agent 生效**（作用域命中 + 协议匹配）且最近更新的一条；
 *   同一 Agent 被多条通道覆盖时，后保存的那条生效（界面「编辑后保存」即切换）。
 * - 工具 Key：作用域内全部注入；同名时后保存的覆盖先保存的。
 */
export function channelEnvFor(
  agentId: string,
  model?: string | null
): Record<string, string> {
  const store = readStore();
  const out: Record<string, string> = {};
  const target = channelTarget(agentId);
  // 2026-12-28 注入缺口修复：按**本轮模型**判定是否注入通道地址/Key。
  // 以前按 Agent 粒度无条件注入：用户在 Claude / WorkBuddy / CodeBuddy Code
  // 里选回 Agent 自带模型时，请求仍被通道的 base_url 与 Key 接管（打到通道网关、
  // 用通道额度，或地址不通直接失败）。model 未传时保持旧的 Agent 粒度语义
  // （探测 / 登录 / 凭据检查等不区分模型的调用方仍拿通道视图）。
  const modelScoped = typeof model === 'string' && model.trim() !== '';
  const owns = (ch: ModelChannelRecord): boolean => !modelScoped || channelOwnsModel(ch, model);
  if (target) {
    const candidates = store.channels
      .filter(ch => channelAppliesTo(ch, agentId) && ch.apiKey.trim() && ch.baseUrl.trim())
      .sort((a, b) => b.updatedAt - a.updatedAt);
    const chosen = candidates.find(owns);
    if (chosen) Object.assign(out, targetEnv(target, chosen));
    /* 写配置 + 运行时环境变量混合路（2026-12-24 CodeBuddy Code）：
       models.json 只声明模型清单（字面量 url/apiKey 实测无效），Key 与地址必须经
       CODEBUDDY_API_KEY / CODEBUDDY_BASE_URL 在 spawn 时注入。只对真正授权写过配置的
       当前阶段通道注入，避免「文件没写却改了环境变量」的半生效状态。 */
    if (target.method === 'write-file' && (target.envKeys?.length || target.baseUrlEnv)) {
      const writtenCandidates = store.channels
        .filter(
          ch =>
            ch.apiKey.trim() &&
            ch.baseUrl.trim() &&
            channelAppliesTo(ch, agentId, CURRENT_CHANNEL_PHASE) &&
            Boolean(writtenTargetsOf(ch.id)[agentId])
        )
        .sort((a, b) => b.updatedAt - a.updatedAt);
      const chosen = writtenCandidates.find(owns);
      if (chosen) Object.assign(out, targetEnv(target, chosen));
    }
  }
  Object.assign(out, channelWriteFileEnvFor(agentId));
  const keys = store.toolKeys
    .filter(tk => toolKeyAppliesTo(tk, agentId) && tk.apiKey.trim())
    .sort((a, b) => a.updatedAt - b.updatedAt);
  for (const tk of keys) out[tk.envName] = tk.apiKey.trim();
  return out;
}

/**
 * 写配置路的 Key 引用变量：对方配置文件里写的是变量名，明文只在作用域命中的
 * Agent 子进程 env 里出现。只有**真正写过配置**的通道才注入，避免悬空引用。
 */
export function channelWriteFileEnvFor(agentId: string): Record<string, string> {
  const store = readStore();
  const candidates = store.channels
    .filter(
      ch =>
        ch.apiKey.trim() &&
        channelAppliesTo(ch, agentId, CURRENT_CHANNEL_PHASE) &&
        Boolean(writtenTargetsOf(ch.id)[agentId])
    )
    .sort((a, b) => b.updatedAt - a.updatedAt);
  if (!candidates[0]) return {};
  return { [channelRefEnvName(candidates[0].id)]: candidates[0].apiKey.trim() };
}

/** 该 Agent 允许注入的通道/工具 Key 变量名（供 child-env 白名单收口）。 */
export function channelEnvNamesFor(agentId: string): string[] {
  return Object.keys(channelEnvFor(agentId));
}

/** 某 URL 是否是当前通道库里任一通道的 baseUrl（忽略大小写与末尾斜杠）。 */
export function isKnownChannelBaseUrl(url: string): boolean {
  const norm = (s: string): string => s.trim().replace(/\/+$/, '').toLowerCase();
  const target = norm(url);
  if (!target) return false;
  return readStore().channels.some(ch => norm(ch.baseUrl) === target);
}

/** 该 Agent 生效通道的 base_url（没有返回空串）。传 model 时只认拥有该模型的通道。 */
export function channelBaseUrlFor(agentId: string, model?: string | null): string {
  const store = readStore();
  const target = channelTarget(agentId);
  if (!target) return '';
  const modelScoped = typeof model === 'string' && model.trim() !== '';
  const candidates = store.channels
    .filter(
      ch =>
        channelAppliesTo(ch, agentId) &&
        ch.apiKey.trim() &&
        ch.baseUrl.trim() &&
        (!modelScoped || channelOwnsModel(ch, model))
    )
    .sort((a, b) => b.updatedAt - a.updatedAt);
  return candidates[0]?.baseUrl.trim() ?? '';
}

/** 全部工具 Key 的变量名（登记到 child-env 的净化名单，未勾选 Agent 也拿不到）。 */
export function toolKeyEnvNames(): string[] {
  return readStore().toolKeys.map(t => t.envName);
}

/**
 * 给模型菜单用：对该 Agent 生效的通道里的模型（与 `configured` 平级下发）。
 *
 * 路线 A 统一契约（`channelModelRefOf`）：选中后下发的值必须与各家 CLI 接受的
 * 完整模型引用一致 ——
 *   - 写配置类（且确已写配置）下发带受管 provider 前缀的完整 ID
 *     （如 `opc-ch-xxx/sensenova-6.9-flash`），`parseModelRouteValue` 解析出
 *     `providerId` 后命中通道写进对方配置的 `opc-<id>` provider；
 *   - 注入类（WorkBuddy / Claude / Qwen）仍下发裸名，地址与 Key 由通道在
 *     spawn 时按作用域注入。
 * `label` 恒用可读裸名，界面展示不被前缀污染；所以这里不登记 `model-routes.json`。
 */
export function channelModelEntriesFor(agentId: string): Array<{
  id: string;
  label: string;
  source: string;
  agentIds: string[];
}> {
  const store = readStore();
  const target = channelTarget(agentId);
  if (!target) return [];
  const channel = store.channels
    .filter(
      ch =>
        ch.apiKey.trim() &&
        ch.baseUrl.trim() &&
        (channelAppliesTo(ch, agentId) ||
          (Boolean(writtenTargetsOf(ch.id)[agentId]) &&
            channelAppliesTo(ch, agentId, CURRENT_CHANNEL_PHASE)))
    )
    .sort((a, b) => b.updatedAt - a.updatedAt)[0];
  if (!channel) return [];
  return channel.models.map(model => ({
    id: channelModelRefOf(agentId, channel.id, model),
    label: model,
    source: `模型通道 · ${channel.name}`,
    agentIds: [agentId],
  }));
}

/**
 * 本轮会话模型属于该 Agent **已写配置**的生效通道时，返回对方配置里受管
 * provider 的键（`opc-<channelId>`）；不是通道模型 / 通道没写配置返回 null。
 *
 * 用途：Codex 的通道配置只写 `[model_providers.opc-<id>]` 表、不写顶层
 * `model_provider`（见 channel-writers codex 分支注释），provider 由会话启动
 * 参数 `-c model_provider="opc-<id>"` 按本轮模型指定 —— 这里就是那条判据。
 * 只有写过的通道才有 provider 表可指，没写过时返回 null，让调用方走
 * `-c openai_base_url` + `OPENAI_API_KEY` 的第一期启动参数路。
 */
export function channelProviderKeyForModel(
  agentId: string,
  model: string | undefined | null
): string | null {
  const m = String(model ?? '').trim();
  if (!m || !channelTarget(agentId)) return null;
  const store = readStore();
  const channel = store.channels
    .filter(
      ch =>
        ch.apiKey.trim() &&
        ch.baseUrl.trim() &&
        channelAppliesTo(ch, agentId) &&
        Boolean(writtenTargetsOf(ch.id)[agentId])
    )
    .sort((a, b) => b.updatedAt - a.updatedAt)[0];
  if (!channel) return null;
  return channelOwnsModel(channel, m) ? managedKey(channel.id) : null;
}

/** 是否已存在提供该变量名的通道 / 工具 Key（凭据闸查询用，只回布尔）。 */
export function channelProvidesEnvName(envName: string): boolean {
  const store = readStore();
  if (store.toolKeys.some(t => t.envName === envName && t.apiKey.trim())) return true;
  if (
    store.channels.some(
      ch =>
        ch.apiKey.trim() &&
        channelRefEnvName(ch.id) === envName &&
        Object.keys(writtenTargetsOf(ch.id)).length > 0
    )
  ) {
    return true;
  }
  return CHANNEL_AGENT_TARGETS.some(target => {
    const names = [...(target.envKeys ?? []), ...(target.baseUrlEnv ? [target.baseUrlEnv] : [])];
    if (!names.includes(envName)) return false;
    return store.channels.some(
      ch => ch.apiKey.trim() && ch.baseUrl.trim() && channelAppliesTo(ch, target.agentId)
    );
  });
}

/** 测试用：清掉内存镜像（下次读盘） */
export function __resetModelChannelCache(): void {
  cache = null;
  lockedReason = null;
  migrationError = null;
}
