/**
 * 凭据文件加密的纯 Node 实现（AES-256-GCM）。
 *
 * ## 密钥从哪来
 *
 * 主密钥（32 字节随机数）由 Electron **主进程**生成并用 `safeStorage`
 * 加密后存到 `data/credential-master.key`（见 `electron/credential-key.ts`），
 * 再经 harness 的 IPC 通道交给本模块（见 `harness/index.ts`）。本文件不
 * import electron —— harness 是 `ELECTRON_RUN_AS_NODE=1` 的纯 Node 子进程，
 * 在那里加载 electron 模块只会拿到可执行文件路径（不是 API 对象）。
 *
 * ## 为什么不是「用 safeStorage 直接加密整个 JSON」
 *
 * server 侧对凭据的读写是同步的（路由、探测、spawn 前取值都在同步路径），
 * 而 IPC 是异步的。用一把常驻内存的主密钥 + 同步 AES-GCM 加解密，落盘
 * 密文与「每次写都问主进程」安全性等价（主密钥本身仍由 OS 钥匙串保护），
 * 却不需要把整条读写链改成异步。
 *
 * ## 降级
 *
 * 拿不到主密钥（非 Electron 的 dev / 闸门 / 主进程没回话 / OS 钥匙串不可用）
 * 时**不伪造加密**：`isCredentialEncryptionReady()` 为 false，调用方如实
 * 存明文（仍 0600）并在设置页标注，见 `agent-credentials.ts` 的
 * `credentialStorageStatus()`。
 */

import crypto from 'node:crypto';

/** 密文信封的魔数：读到它说明文件是加密态，不是凭据表 */
export const CREDENTIAL_STORE_MAGIC = 'opc-agent-credentials';
export const CREDENTIAL_STORE_ALG = 'aes-256-gcm';
const AAD = Buffer.from('opc-agent-credentials:v1', 'utf8');

export interface CredentialCryptoInit {
  /** 64 位十六进制（32 字节）主密钥 */
  key?: string;
  /** 加密后端标识（来自主进程，如 'os-safe-storage'） */
  backend?: string;
  /** 不可用原因（无 key 时记录，供设置页如实展示） */
  reason?: string;
}

export interface EncryptedEnvelope {
  __opc_credentials: typeof CREDENTIAL_STORE_MAGIC;
  v: 1;
  alg: typeof CREDENTIAL_STORE_ALG;
  iv: string;
  tag: string;
  data: string;
}

let keyBuf: Buffer | null = null;
let backend = 'none';
let unavailableReason: string | null = 'not-electron';

/** 初始化（启动时由 harness / 内联主进程调用一次；重复调用重置状态） */
export function initCredentialCrypto(input: CredentialCryptoInit): void {
  keyBuf = null;
  backend = input.backend || 'none';
  unavailableReason = null;
  const hex = (input.key ?? '').trim();
  if (/^[0-9a-fA-F]{64}$/.test(hex)) {
    keyBuf = Buffer.from(hex, 'hex');
    return;
  }
  unavailableReason = input.reason || (hex ? 'invalid-key' : 'not-electron');
}

export function isCredentialEncryptionReady(): boolean {
  return keyBuf !== null;
}

export function credentialCryptoBackend(): string {
  return backend;
}

export function credentialCryptoUnavailableReason(): string | null {
  return unavailableReason;
}

export function isEncryptedEnvelope(value: unknown): value is EncryptedEnvelope {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const o = value as Record<string, unknown>;
  return (
    o.__opc_credentials === CREDENTIAL_STORE_MAGIC &&
    o.alg === CREDENTIAL_STORE_ALG &&
    typeof o.iv === 'string' &&
    typeof o.tag === 'string' &&
    typeof o.data === 'string'
  );
}

/** 明文 JSON → 加密信封 JSON 文本 */
export function encryptStoreText(plain: string): string {
  if (!keyBuf) throw new Error('凭据加密密钥不可用');
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', keyBuf, iv);
  cipher.setAAD(AAD);
  const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  const env: EncryptedEnvelope = {
    __opc_credentials: CREDENTIAL_STORE_MAGIC,
    v: 1,
    alg: CREDENTIAL_STORE_ALG,
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    data: data.toString('base64'),
  };
  return JSON.stringify(env, null, 2);
}

export type DecryptStoreResult =
  | { ok: true; plain: string }
  | { ok: false; reason: 'not-encrypted' | 'no-key' | 'decrypt-failed' };

/** 加密信封 JSON 文本 → 明文 JSON 文本 */
export function decryptStoreText(raw: string): DecryptStoreResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, reason: 'decrypt-failed' };
  }
  if (!isEncryptedEnvelope(parsed)) return { ok: false, reason: 'not-encrypted' };
  if (!keyBuf) return { ok: false, reason: 'no-key' };
  try {
    const iv = Buffer.from(parsed.iv, 'base64');
    const tag = Buffer.from(parsed.tag, 'base64');
    const data = Buffer.from(parsed.data, 'base64');
    const decipher = crypto.createDecipheriv('aes-256-gcm', keyBuf, iv);
    decipher.setAAD(AAD);
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
    return { ok: true, plain };
  } catch {
    return { ok: false, reason: 'decrypt-failed' };
  }
}
