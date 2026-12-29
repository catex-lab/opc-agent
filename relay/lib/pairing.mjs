/**
 * 配对、访问令牌、会话票据与配对码锁定（方案 §4.1 / §4.4）。
 *
 * 关键不变量：
 *   - 中继永远拿不到配对码明文（OPC 只发 sha256 摘要），也拿不到访问令牌明文
 *     （落盘只存 sha256 摘要）；
 *   - 配对码一次性：成功即删；过期即拒（pair_expired）；
 *   - 同一来源 IP 连续 5 次配对失败 → 锁 15 分钟（pair_locked），锁定期内即使
 *     给出正确配对码也拒绝；
 *   - 吊销立即生效：访问令牌与已签发会话票据同时失效。
 */
import crypto from 'node:crypto';
import { PROTOCOL, normalizePairCode, isPairCodeFormat, normalizePermissions, isValidPermissions } from './protocol.mjs';

const sha256Hex = text => crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');

export class PairingService {
  constructor({ store, now = Date.now, config = {} }) {
    this.store = store;
    this.now = now;
    this.pairCodeTtlMs = config.pairCodeTtlMs ?? PROTOCOL.limits.pairCodeTtlMs;
    this.pairLockThreshold = config.pairLockThreshold ?? PROTOCOL.limits.pairLockThreshold;
    this.pairLockMs = config.pairLockMs ?? PROTOCOL.limits.pairLockMs;
    this.ticketTtlMs = config.ticketTtlMs ?? PROTOCOL.limits.ticketTtlMs;
    /** 配对码摘要 → { deviceId, permissions, expiresAt, createdAt }（内存态，重启即失效） */
    this.codes = new Map();
    /** 票据摘要 → { clientId, expiresAt }（内存态） */
    this.tickets = new Map();
    /** 来源 IP → { failures, lockedUntil } */
    this.lockouts = new Map();
  }

  /** OPC 通过已认证的长连接下发配对码摘要（不传明文） */
  registerCodeHash({ deviceId, codeHash, expiresAt, permissions }) {
    const now = this.now();
    if (typeof codeHash !== 'string' || !/^[0-9a-f]{64}$/.test(codeHash)) {
      return { ok: false, error: 'invalid_payload', message: 'codeHash 必须是 64 位小写十六进制 sha256' };
    }
    if (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt)) {
      return { ok: false, error: 'invalid_payload', message: 'expiresAt 必须是毫秒时间戳' };
    }
    if (expiresAt <= now) {
      return { ok: false, error: 'invalid_payload', message: 'expiresAt 必须晚于当前时间' };
    }
    if (expiresAt > now + this.pairCodeTtlMs + 5_000) {
      return { ok: false, error: 'invalid_payload', message: `配对码有效期不能超过 ${this.pairCodeTtlMs}ms` };
    }
    if (!isValidPermissions(permissions)) {
      return { ok: false, error: 'invalid_payload', message: 'permissions 必须是 {read,dispatch,approve} 三个布尔值' };
    }
    const record = {
      deviceId,
      permissions: normalizePermissions(permissions),
      expiresAt,
      createdAt: now,
    };
    this.codes.set(codeHash, record);
    return { ok: true, expiresAt };
  }

  #fail(ipKey, now, error) {
    const cur = this.lockouts.get(ipKey) ?? { failures: 0, lockedUntil: 0 };
    cur.failures += 1;
    if (cur.failures >= this.pairLockThreshold) {
      cur.lockedUntil = now + this.pairLockMs;
      cur.failures = 0;
      this.lockouts.set(ipKey, cur);
      return { ok: false, error: 'pair_locked', retryAfterMs: this.pairLockMs };
    }
    this.lockouts.set(ipKey, cur);
    return { ok: false, error, retryAfterMs: 0 };
  }

  /** 远程端用配对码换长期访问令牌（一次性）；ip 为来源地址（锁定按 IP 计） */
  pair({ code, clientName, clientType, ip }) {
    const now = this.now();
    const ipKey = ip || 'unknown';
    const lock = this.lockouts.get(ipKey);
    if (lock && lock.lockedUntil > now) {
      return { ok: false, error: 'pair_locked', retryAfterMs: lock.lockedUntil - now };
    }
    const normalized = normalizePairCode(code);
    if (!isPairCodeFormat(normalized)) {
      return this.#fail(ipKey, now, 'pair_invalid');
    }
    const hash = sha256Hex(normalized);
    const rec = this.codes.get(hash);
    if (!rec) {
      return this.#fail(ipKey, now, 'pair_invalid');
    }
    if (rec.expiresAt <= now) {
      this.codes.delete(hash);
      return { ok: false, error: 'pair_expired', retryAfterMs: 0 };
    }
    // 单次使用：成功即删（在创建 client 之前删，避免任何异常路径留下可复用码）
    this.codes.delete(hash);
    this.lockouts.delete(ipKey);
    const accessToken = crypto.randomBytes(32).toString('base64url');
    const client = this.store.createClient({
      name: clientName,
      type: clientType,
      deviceId: rec.deviceId,
      permissions: rec.permissions,
      tokenHash: sha256Hex(accessToken),
    });
    return {
      ok: true,
      clientId: client.clientId,
      accessToken,
      permissions: { ...client.permissions },
      deviceId: client.deviceId,
      client,
    };
  }

  authenticateAccessToken(accessToken) {
    if (typeof accessToken !== 'string' || accessToken.length === 0) return null;
    const client = this.store.findClientByTokenHash(sha256Hex(accessToken));
    if (!client || client.revokedAt) return null;
    return client;
  }

  /** 用访问令牌换 1 小时会话票据 */
  issueTicket(accessToken) {
    const now = this.now();
    const client = this.authenticateAccessToken(accessToken);
    if (!client) return { ok: false, error: 'unauthorized' };
    this.#pruneTickets(now);
    const ticket = crypto.randomBytes(32).toString('base64url');
    const expiresAt = now + this.ticketTtlMs;
    this.tickets.set(sha256Hex(ticket), { clientId: client.clientId, expiresAt });
    this.store.touchClient(client.clientId, now);
    return { ok: true, ticket, expiresAt, clientId: client.clientId, deviceId: client.deviceId, permissions: { ...client.permissions } };
  }

  authenticateTicket(ticket) {
    const now = this.now();
    if (typeof ticket !== 'string' || ticket.length === 0) return null;
    const hash = sha256Hex(ticket);
    const rec = this.tickets.get(hash);
    if (!rec) return null;
    if (rec.expiresAt <= now) {
      this.tickets.delete(hash);
      return null;
    }
    const client = this.store.getClient(rec.clientId);
    if (!client || client.revokedAt) {
      this.tickets.delete(hash);
      return null;
    }
    this.store.touchClient(client.clientId, now);
    return client;
  }

  /** 吊销：访问令牌（tokenHash 仍留着，但 revokedAt 让校验失败）+ 所有票据一起失效 */
  revokeClient(clientId) {
    const now = this.now();
    const changed = this.store.revokeClient(clientId, now);
    for (const [hash, rec] of this.tickets) {
      if (rec.clientId === clientId) this.tickets.delete(hash);
    }
    return changed;
  }

  /** 配对码摘要是否还在（测试与诊断用，不暴露给远程端） */
  hasCodeHash(codeHash) {
    return this.codes.has(codeHash);
  }

  #pruneTickets(now) {
    for (const [hash, rec] of this.tickets) {
      if (rec.expiresAt <= now) this.tickets.delete(hash);
    }
  }

  cleanup() {
    const now = this.now();
    for (const [hash, rec] of this.codes) {
      if (rec.expiresAt <= now) this.codes.delete(hash);
    }
    this.#pruneTickets(now);
    for (const [ip, lock] of this.lockouts) {
      if (lock.lockedUntil > 0 && lock.lockedUntil <= now && lock.failures === 0) {
        this.lockouts.delete(ip);
      }
    }
  }
}
