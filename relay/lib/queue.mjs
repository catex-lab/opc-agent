/**
 * 离线队列 + 幂等缓存（方案 §5.4）。
 *
 * 状态机（按 clientId + frame.id 唯一）：
 *   queued ──(OPC 上线投递)──▶ sent ──(收到 response)──▶ done
 *      │                         │
 *      └──(超过 deadline)────────┴──▶ done(error: opc_offline_expired / opc_timeout)
 *   done 的结果保留 queueTtlMs（默认 30 分钟）供重复 id 幂等返回与轮询读取，之后清掉。
 *
 * 队列只存在内存里（方案 §7：断电重启后队列可丢）；重复投递靠 id 去重。
 */
import { PROTOCOL, makeErrorResponseFrame } from './protocol.mjs';

export class CommandQueue {
  constructor({ maxQueue = PROTOCOL.limits.defaultMaxQueue, queueTtlMs = PROTOCOL.limits.queueTtlMs, now = Date.now } = {}) {
    this.maxQueue = maxQueue;
    this.queueTtlMs = queueTtlMs;
    this.now = now;
    this.entries = new Map();
    this.seq = 0;
  }

  static keyOf(clientId, id) {
    return `${clientId}\u0000${id}`;
  }

  get(clientId, id) {
    return this.entries.get(CommandQueue.keyOf(clientId, id)) ?? null;
  }

  getByKey(key) {
    return this.entries.get(key) ?? null;
  }

  #errorFrame(entry, error, message) {
    return makeErrorResponseFrame({
      replyTo: entry.frame.id,
      type: entry.frame.type,
      error,
      message,
      ts: this.now(),
    });
  }

  /** 完成一条（无论成功响应还是失败响应）；结果保留 queueTtlMs */
  complete(clientId, id, resultFrame) {
    const entry = this.get(clientId, id);
    if (!entry) return null;
    entry.state = 'done';
    entry.result = resultFrame;
    entry.expiresAt = this.now() + this.queueTtlMs;
    return entry;
  }

  fail(clientId, id, error, message) {
    const entry = this.get(clientId, id);
    if (!entry) return null;
    return this.complete(clientId, id, this.#errorFrame(entry, error, message));
  }

  #expire(entry, now) {
    const error = entry.state === 'sent' ? 'opc_timeout' : 'opc_offline_expired';
    const message =
      error === 'opc_timeout'
        ? '本地 OPC 在等待时间内没有回应这条指令'
        : '本地 OPC 当时不在线，这条指令已超过离线队列有效期';
    entry.state = 'done';
    entry.result = this.#errorFrame(entry, error, message);
    entry.expiresAt = now + this.queueTtlMs;
  }

  /** 入队；同 clientId+id 已存在则幂等返回已有记录（不重复入队） */
  enqueue({ clientId, deviceId, frame }) {
    const now = this.now();
    const key = CommandQueue.keyOf(clientId, frame.id);
    const existing = this.entries.get(key);
    if (existing) {
      if ((existing.state === 'queued' || existing.state === 'sent') && now >= existing.deadline) {
        this.#expire(existing, now);
      }
      if (existing.state === 'done' && now >= existing.expiresAt) {
        this.entries.delete(key);
      } else {
        return { ok: true, duplicate: true, entry: existing };
      }
    }
    if (this.activeCount(deviceId) >= this.maxQueue) {
      return { ok: false, error: 'queue_full', message: `离线队列已满（上限 ${this.maxQueue} 条），请等 OPC 上线后再发` };
    }
    this.seq += 1;
    const entry = {
      key,
      seq: this.seq,
      clientId,
      deviceId,
      frame,
      state: 'queued',
      enqueuedAt: now,
      deadline: now + this.queueTtlMs,
      expiresAt: now + this.queueTtlMs,
      sentAt: null,
      result: null,
    };
    this.entries.set(key, entry);
    return { ok: true, duplicate: false, entry };
  }

  activeCount(deviceId) {
    let n = 0;
    for (const e of this.entries.values()) {
      if ((e.state === 'queued' || e.state === 'sent') && (!deviceId || e.deviceId === deviceId)) n += 1;
    }
    return n;
  }

  markSent(key) {
    const e = this.entries.get(key);
    if (!e) return;
    e.state = 'sent';
    e.sentAt = this.now();
  }

  /** 取该设备当前可投递的排队条目（按入队顺序）；顺手把已过期的标成 opc_offline_expired */
  takeDeliverable(deviceId, now = this.now()) {
    const deliver = [];
    const expired = [];
    const list = [...this.entries.values()]
      .filter(e => e.deviceId === deviceId && e.state === 'queued')
      .sort((a, b) => a.seq - b.seq);
    for (const e of list) {
      if (now >= e.deadline) {
        this.#expire(e, now);
        expired.push(e);
      } else {
        deliver.push(e);
      }
    }
    return { deliver, expired };
  }

  /** OPC 断线时：已发出但还没回应的条目放回队列（保持原顺序），未过期的重连后再投递 */
  requeueSent(deviceId, now = this.now()) {
    const requeued = [];
    for (const e of this.entries.values()) {
      if (e.deviceId !== deviceId || e.state !== 'sent') continue;
      if (now >= e.deadline) {
        this.#expire(e, now);
      } else {
        e.state = 'queued';
        e.sentAt = null;
        requeued.push(e);
      }
    }
    return requeued;
  }

  /** 清理：过期未完成 → 标错；已完成且超过保留期 → 删除 */
  sweep(now = this.now()) {
    for (const [key, e] of this.entries) {
      if (e.state === 'queued' || e.state === 'sent') {
        if (now >= e.deadline) this.#expire(e, now);
      } else if (now >= e.expiresAt) {
        this.entries.delete(key);
      }
    }
  }

  counts() {
    let queued = 0;
    let sent = 0;
    let done = 0;
    for (const e of this.entries.values()) {
      if (e.state === 'queued') queued += 1;
      else if (e.state === 'sent') sent += 1;
      else done += 1;
    }
    return { queued, sent, done, total: queued + sent + done };
  }
}
