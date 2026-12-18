/**
 * 凭据主密钥（Electron 主进程侧）。
 *
 * `safeStorage` 只在主进程可用：这里生成一把 32 字节随机主密钥，用
 * `safeStorage.encryptString()` 加密后落到 `data/credential-master.key`
 * （0600），明文只经 IPC 交给 harness（见 harness-manager.ts 的 message 处理）。
 *
 * 之后凭据文件 `data/agent-credentials.json` 由 `server/credential-crypto.ts`
 * 用这把主密钥做 AES-256-GCM 加密 —— 磁盘上既没有明文 Key，也没有明文主密钥。
 *
 * 不可用时的诚实降级：
 *   · 非 Electron / 钥匙串不可用 → `safe-storage-unavailable`
 *   · Linux 只有 basic_text 后端（明文混淆，不是真加密）→ `basic-text-backend`
 *   · 主密钥文件解密失败（换机器/换账户/钥匙串重置）→ `decrypt-failed`
 * 调用方据 `available` 决定走加密还是降级，绝不静默假装加密。
 */

import { app, safeStorage } from 'electron';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const CREDENTIAL_MASTER_KEY_FILE = 'credential-master.key';

export interface CredentialKeyResult {
  available: boolean;
  key?: string;
  backend?: string;
  reason?: string;
}

const KEY_HEX_RE = /^[0-9a-fA-F]{64}$/;

function safeStorageBackend(): string {
  try {
    const anyStorage = safeStorage as unknown as { getSelectedStorageBackend?: () => string };
    if (process.platform === 'linux' && typeof anyStorage.getSelectedStorageBackend === 'function') {
      return anyStorage.getSelectedStorageBackend();
    }
  } catch {
    /* 查询失败按默认处理 */
  }
  return '';
}

/** 取（或首次生成）凭据主密钥。返回明文 hex 只用于 IPC 交给 harness。 */
export async function getOrCreateCredentialKey(dataDir: string): Promise<CredentialKeyResult> {
  try {
    await app.whenReady();
  } catch {
    /* 拿不到 ready 也继续尝试，isEncryptionAvailable 会给出真实答案 */
  }
  let available = false;
  try {
    available = safeStorage.isEncryptionAvailable();
  } catch {
    available = false;
  }
  if (!available) {
    return { available: false, backend: 'none', reason: 'safe-storage-unavailable' };
  }
  // Linux 无桌面钥匙串时会退到 basic_text（固定口令混淆，等于没加密）——
  // 不能把它当「已加密」骗用户。
  if (process.platform === 'linux' && safeStorageBackend() === 'basic_text') {
    return { available: false, backend: 'none', reason: 'basic-text-backend' };
  }

  const keyPath = path.join(dataDir, CREDENTIAL_MASTER_KEY_FILE);
  try {
    if (fs.existsSync(keyPath)) {
      let key: string;
      try {
        key = safeStorage.decryptString(fs.readFileSync(keyPath));
      } catch {
        return { available: false, backend: 'os-safe-storage', reason: 'decrypt-failed' };
      }
      if (!KEY_HEX_RE.test(key)) {
        return { available: false, backend: 'os-safe-storage', reason: 'key-file-invalid' };
      }
      return { available: true, key: key.toLowerCase(), backend: 'os-safe-storage' };
    }

    const key = crypto.randomBytes(32).toString('hex');
    const blob = safeStorage.encryptString(key);
    fs.mkdirSync(dataDir, { recursive: true });
    const tmp = `${keyPath}.tmp`;
    fs.writeFileSync(tmp, blob, { mode: 0o600 });
    fs.renameSync(tmp, keyPath);
    try {
      fs.chmodSync(keyPath, 0o600);
    } catch {
      /* Windows chmod 语义有限 */
    }
    return { available: true, key, backend: 'os-safe-storage' };
  } catch {
    return { available: false, backend: 'os-safe-storage', reason: 'key-file-error' };
  }
}
