/**
 * 远程中继本地配置与审计日志落盘（`data/remote-relay.json`）。
 *
 * ## 落什么 / 不落什么
 *
 * - 落：中继配置（多中继数组 + 激活项）、设备公钥、设备私钥（加密）、
 *   已配对远程端名单、配对权限默认值、最近 100 条审计日志；
 * - 不落：配对码明文（只在内存，重启即失效）、远程端访问令牌（只在中继侧
 *   存摘要，OPC 根本拿不到）、消息正文（审计只记长度）。
 *
 * ## 设备私钥
 *
 * 复用 `server/credential-crypto.ts`（与 `agent-credentials.json` 同一把主密钥、
 * 同一套 AES-256-GCM 信封）。拿不到主密钥的环境（非 Electron dev / 闸门）
 * 如实降级为 `privateKeyPlain`（文件仍 0600），并在状态快照里标注，不假装加密。
 * 已加密的配置在无密钥环境读不出时**拒绝覆盖**，避免把用户私钥写丢。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { dataDirPath } from '../paths.js';
import {
  decryptStoreText,
  encryptStoreText,
  isCredentialEncryptionReady,
  isEncryptedEnvelope,
} from '../credential-crypto.js';
import {
  normalizeRelayPermissions,
  isValidRelayPermissions,
  type RelayPermissions,
} from '../../shared/remote-relay.js';
import { generateDeviceIdentity, pairCodeHash, validateRelayUrl } from './pairing.js';
import type {
  AuditEntry,
  RelayProfile,
  RelayStoreData,
  RemoteClientRecord,
} from './types.js';

const FILE_NAME = 'remote-relay.json';
const MAX_AUDIT = 100;
const MAX_AUDIT_SUMMARY = 200;
const MAX_RELAY_NAME = 60;
const MAX_CLIENT_NAME = 80;
const MAX_CLIENT_TYPE = 40;

function emptyData(): RelayStoreData {
  return {
    version: 1,
    activeRelayId: null,
    relays: [],
    clients: [],
    pairPermissions: { read: false, dispatch: false, approve: false },
    audit: [],
  };
}

function atomicWriteJson(file: string, value: unknown): void {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, file);
}

function clampText(raw: unknown, max: number): string {
  return typeof raw === 'string' ? raw.trim().slice(0, max) : '';
}

function normalizeRelayProfile(raw: unknown, now: number): RelayProfile | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const id = clampText(o.id, 64);
  if (!/^rl_[A-Za-z0-9_-]{4,60}$/.test(id)) return null;
  const urlCheck = validateRelayUrl(o.url);
  if (!urlCheck.ok) return null;
  const deviceId = clampText(o.deviceId, 64);
  const publicKey = clampText(o.publicKey, 128);
  if (!deviceId || !publicKey) return null;
  const profile: RelayProfile = {
    id,
    name: clampText(o.name, MAX_RELAY_NAME) || '我的中继',
    url: urlCheck.url,
    enabled: o.enabled === true,
    deviceId,
    publicKey,
    createdAt: typeof o.createdAt === 'number' && Number.isFinite(o.createdAt) ? o.createdAt : now,
    updatedAt: typeof o.updatedAt === 'number' && Number.isFinite(o.updatedAt) ? o.updatedAt : now,
  };
  if (typeof o.privateKeyEnc === 'string' && o.privateKeyEnc.trim()) profile.privateKeyEnc = o.privateKeyEnc;
  if (typeof o.privateKeyPlain === 'string' && o.privateKeyPlain.trim()) {
    profile.privateKeyPlain = o.privateKeyPlain;
  }
  if (!profile.privateKeyEnc && !profile.privateKeyPlain) return null;
  return profile;
}

function normalizeClientRecord(raw: unknown): RemoteClientRecord | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const clientId = clampText(o.clientId, 64);
  if (!clientId) return null;
  const relayId = clampText(o.relayId, 64);
  const permissions = isValidRelayPermissions(o.permissions)
    ? normalizeRelayPermissions(o.permissions)
    : { read: false, dispatch: false, approve: false };
  return {
    clientId,
    relayId,
    name: clampText(o.name, MAX_CLIENT_NAME) || '远程端',
    type: clampText(o.type, MAX_CLIENT_TYPE) || 'generic',
    permissions,
    pairedAt: typeof o.pairedAt === 'number' && Number.isFinite(o.pairedAt) ? o.pairedAt : 0,
    lastSeenAt: typeof o.lastSeenAt === 'number' && Number.isFinite(o.lastSeenAt) ? o.lastSeenAt : 0,
    revokedAt: typeof o.revokedAt === 'number' && Number.isFinite(o.revokedAt) ? o.revokedAt : null,
  };
}

function normalizeAuditEntry(raw: unknown): AuditEntry | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const command = clampText(o.command, 64);
  if (!command) return null;
  const entry: AuditEntry = {
    ts: typeof o.ts === 'number' && Number.isFinite(o.ts) ? o.ts : 0,
    clientName: clampText(o.clientName, MAX_CLIENT_NAME) || '远程端',
    command,
    ok: o.ok === true,
    summary: clampText(o.summary, MAX_AUDIT_SUMMARY),
  };
  if (typeof o.clientId === 'string' && o.clientId) entry.clientId = o.clientId.slice(0, 64);
  if (typeof o.agentId === 'string' && o.agentId) entry.agentId = o.agentId.slice(0, 80);
  if (typeof o.sessionId === 'string' && o.sessionId) entry.sessionId = o.sessionId.slice(0, 80);
  if (typeof o.runId === 'string' && o.runId) entry.runId = o.runId.slice(0, 80);
  if (typeof o.error === 'string' && o.error) entry.error = o.error.slice(0, 120);
  return entry;
}

/** 把磁盘读到的任意内容收敛成合法形状（坏字段丢弃，不抛错） */
export function normalizeRelayStoreData(input: unknown, now = Date.now()): RelayStoreData {
  const out = emptyData();
  if (!input || typeof input !== 'object' || Array.isArray(input)) return out;
  const o = input as Record<string, unknown>;
  const relays = Array.isArray(o.relays) ? o.relays : [];
  for (const raw of relays) {
    const p = normalizeRelayProfile(raw, now);
    if (p && !out.relays.some(r => r.id === p.id)) out.relays.push(p);
  }
  const activeId = typeof o.activeRelayId === 'string' ? o.activeRelayId : null;
  out.activeRelayId = activeId && out.relays.some(r => r.id === activeId) ? activeId : (out.relays[0]?.id ?? null);
  const clients = Array.isArray(o.clients) ? o.clients : [];
  for (const raw of clients) {
    const c = normalizeClientRecord(raw);
    if (c && !out.clients.some(x => x.clientId === c.clientId)) out.clients.push(c);
  }
  out.pairPermissions = normalizeRelayPermissions(o.pairPermissions);
  const audit = Array.isArray(o.audit) ? o.audit : [];
  for (const raw of audit) {
    const a = normalizeAuditEntry(raw);
    if (a) out.audit.push(a);
  }
  if (out.audit.length > MAX_AUDIT) out.audit = out.audit.slice(out.audit.length - MAX_AUDIT);
  return out;
}

export type PrivateKeyResult =
  | { ok: true; privateKeyB64: string }
  | { ok: false; reason: 'no-key' | 'decrypt-failed' | 'missing' };

export interface CreateRelayInput {
  name?: string;
  url: string;
  enabled?: boolean;
}

export class RemoteRelayStore {
  readonly file: string;
  private data: RelayStoreData;
  private readonly now: () => number;
  /** 读到加密私钥但当前环境没有主密钥：拒绝写入，避免覆盖用户密钥 */
  private locked: boolean;

  constructor(options: { dataDir?: string; file?: string; now?: () => number } = {}) {
    this.now = options.now ?? Date.now;
    this.file = options.file ?? path.join(options.dataDir ?? dataDirPath, FILE_NAME);
    this.data = emptyData();
    this.locked = false;
    this.load();
  }

  private load(): void {
    try {
      if (!fs.existsSync(this.file)) return;
      const text = fs.readFileSync(this.file, 'utf8');
      const parsed = JSON.parse(text);
      this.data = normalizeRelayStoreData(parsed, this.now());
      // 只要存在「只有加密私钥」的配置且当前没有主密钥 → 锁定写入
      this.locked =
        !isCredentialEncryptionReady() &&
        this.data.relays.some(r => Boolean(r.privateKeyEnc) && !r.privateKeyPlain);
    } catch {
      // 文件损坏：先留一份 .corrupt 备份再按空配置启动（不静默覆盖坏文件）
      try {
        fs.copyFileSync(this.file, `${this.file}.corrupt`);
      } catch {
        /* ignore */
      }
      this.data = emptyData();
      this.locked = false;
    }
  }

  private persist(): void {
    if (this.locked) {
      throw new Error('设备私钥已加密，但当前环境无法解密（缺少系统凭据主密钥）；已拒绝写入以免覆盖密钥');
    }
    atomicWriteJson(this.file, this.data);
  }

  isLocked(): boolean {
    return this.locked;
  }

  getData(): RelayStoreData {
    return this.data;
  }

  getActiveRelay(): RelayProfile | null {
    const id = this.data.activeRelayId;
    return id ? (this.data.relays.find(r => r.id === id) ?? null) : null;
  }

  getRelay(id: string): RelayProfile | null {
    return this.data.relays.find(r => r.id === id) ?? null;
  }

  listRelays(): RelayProfile[] {
    return this.data.relays;
  }

  /** 新建一条中继配置（生成设备密钥对；私钥按当前环境加密或明文降级） */
  createRelay(input: CreateRelayInput): { ok: true; relay: RelayProfile } | { ok: false; error: string } {
    const urlCheck = validateRelayUrl(input.url);
    if (!urlCheck.ok) return { ok: false, error: urlCheck.error };
    if (this.locked) return { ok: false, error: '当前环境无法解密已保存的设备私钥，不能修改配置' };
    const identity = generateDeviceIdentity();
    const now = this.now();
    const relay: RelayProfile = {
      id: `rl_${crypto.randomBytes(8).toString('hex')}`,
      name: clampText(input.name, MAX_RELAY_NAME) || '我的中继',
      url: urlCheck.url,
      enabled: input.enabled === true,
      deviceId: identity.deviceId,
      publicKey: identity.publicKey,
      createdAt: now,
      updatedAt: now,
    };
    if (isCredentialEncryptionReady()) {
      relay.privateKeyEnc = encryptStoreText(identity.privateKeyB64);
    } else {
      relay.privateKeyPlain = identity.privateKeyB64;
    }
    this.data.relays.push(relay);
    if (!this.data.activeRelayId) this.data.activeRelayId = relay.id;
    this.persist();
    return { ok: true, relay };
  }

  updateRelay(
    id: string,
    patch: { name?: string; url?: string; enabled?: boolean }
  ): { ok: true; relay: RelayProfile } | { ok: false; error: string; notFound?: boolean } {
    const relay = this.getRelay(id);
    if (!relay) return { ok: false, error: '中继配置不存在', notFound: true };
    if (this.locked) return { ok: false, error: '当前环境无法解密已保存的设备私钥，不能修改配置' };
    if (patch.url !== undefined) {
      const check = validateRelayUrl(patch.url);
      if (!check.ok) return { ok: false, error: check.error };
      relay.url = check.url;
    }
    if (patch.name !== undefined) {
      relay.name = clampText(patch.name, MAX_RELAY_NAME) || relay.name;
    }
    if (patch.enabled !== undefined) relay.enabled = patch.enabled === true;
    relay.updatedAt = this.now();
    this.persist();
    return { ok: true, relay };
  }

  deleteRelay(id: string): boolean {
    const idx = this.data.relays.findIndex(r => r.id === id);
    if (idx < 0) return false;
    this.data.relays.splice(idx, 1);
    this.data.clients = this.data.clients.filter(c => c.relayId !== id);
    if (this.data.activeRelayId === id) {
      this.data.activeRelayId = this.data.relays[0]?.id ?? null;
    }
    this.persist();
    return true;
  }

  setActiveRelay(id: string): boolean {
    if (!this.data.relays.some(r => r.id === id)) return false;
    this.data.activeRelayId = id;
    this.persist();
    return true;
  }

  /** 读取设备私钥明文（加密配置需主密钥） */
  readPrivateKey(relay: RelayProfile): PrivateKeyResult {
    if (relay.privateKeyEnc) {
      if (!isEncryptedEnvelope(safeJsonParse(relay.privateKeyEnc))) {
        return { ok: false, reason: 'decrypt-failed' };
      }
      const dec = decryptStoreText(relay.privateKeyEnc);
      if (dec.ok) return { ok: true, privateKeyB64: dec.plain };
      return { ok: false, reason: dec.reason === 'no-key' ? 'no-key' : 'decrypt-failed' };
    }
    if (relay.privateKeyPlain) return { ok: true, privateKeyB64: relay.privateKeyPlain };
    return { ok: false, reason: 'missing' };
  }

  /** 设备私钥保护方式（状态快照如实展示） */
  keyProtectionOf(relay: RelayProfile | null): 'encrypted' | 'plaintext' | 'none' {
    if (!relay) return 'none';
    if (relay.privateKeyEnc) return 'encrypted';
    if (relay.privateKeyPlain) return 'plaintext';
    return 'none';
  }

  getPairPermissions(): RelayPermissions {
    return { ...this.data.pairPermissions };
  }

  setPairPermissions(input: unknown): { ok: true; permissions: RelayPermissions } | { ok: false; error: string } {
    if (!isValidRelayPermissions(input)) {
      return { ok: false, error: 'permissions 必须是 {read, dispatch, approve} 三个布尔值' };
    }
    this.data.pairPermissions = normalizeRelayPermissions(input);
    this.persist();
    return { ok: true, permissions: this.data.pairPermissions };
  }

  // ── 远程端名单 ────────────────────────────────────────────────────────────
  listClients(relayId?: string): RemoteClientRecord[] {
    return relayId ? this.data.clients.filter(c => c.relayId === relayId) : this.data.clients;
  }

  getClient(clientId: string): RemoteClientRecord | null {
    return this.data.clients.find(c => c.clientId === clientId) ?? null;
  }

  /** 配对成功（中继 pair.created 事件）→ 记入本地名单；已存在则更新名称/权限/活跃时间 */
  upsertClient(input: {
    clientId: string;
    relayId: string;
    name?: string;
    type?: string;
    permissions?: unknown;
    at?: number;
  }): RemoteClientRecord {
    const now = input.at && Number.isFinite(input.at) ? input.at : this.now();
    const permissions = isValidRelayPermissions(input.permissions)
      ? normalizeRelayPermissions(input.permissions)
      : { read: false, dispatch: false, approve: false };
    const existing = this.getClient(input.clientId);
    if (existing) {
      existing.name = clampText(input.name, MAX_CLIENT_NAME) || existing.name;
      existing.type = clampText(input.type, MAX_CLIENT_TYPE) || existing.type;
      existing.permissions = permissions;
      existing.lastSeenAt = Math.max(existing.lastSeenAt, now);
      existing.revokedAt = null;
      this.persist();
      return existing;
    }
    const rec: RemoteClientRecord = {
      clientId: input.clientId,
      relayId: input.relayId,
      name: clampText(input.name, MAX_CLIENT_NAME) || '远程端',
      type: clampText(input.type, MAX_CLIENT_TYPE) || 'generic',
      permissions,
      pairedAt: now,
      lastSeenAt: now,
      revokedAt: null,
    };
    this.data.clients.push(rec);
    this.persist();
    return rec;
  }

  touchClient(clientId: string, at?: number): void {
    const rec = this.getClient(clientId);
    if (!rec) return;
    const ts = at && Number.isFinite(at) ? at : this.now();
    if (ts > rec.lastSeenAt) {
      rec.lastSeenAt = ts;
      try {
        this.persist();
      } catch {
        /* 活跃时间写失败不影响命令执行 */
      }
    }
  }

  revokeClientLocal(clientId: string, at?: number): boolean {
    const rec = this.getClient(clientId);
    if (!rec || rec.revokedAt) return false;
    rec.revokedAt = at && Number.isFinite(at) ? at : this.now();
    this.persist();
    return true;
  }

  // ── 审计 ──────────────────────────────────────────────────────────────────
  appendAudit(entry: AuditEntry): void {
    const normalized = normalizeAuditEntry(entry);
    if (!normalized) return;
    this.data.audit.push(normalized);
    if (this.data.audit.length > MAX_AUDIT) {
      this.data.audit = this.data.audit.slice(this.data.audit.length - MAX_AUDIT);
    }
    try {
      this.persist();
    } catch {
      /* 审计写失败不阻断远程命令执行（但内存里仍有记录） */
    }
  }

  /** 审计日志（新→旧） */
  getAudit(): AuditEntry[] {
    return [...this.data.audit].reverse();
  }

  /** 清除某中继关联的配对码相关状态由 service 管；这里只提供哈希校验用 */
  pairCodeHashOf(code: string): string {
    return pairCodeHash(code);
  }
}

function safeJsonParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
