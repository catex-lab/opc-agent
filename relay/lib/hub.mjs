/**
 * 中继连接与事件中心：
 *   - OPC 长连接登记（每设备一条，新连接顶替旧连接）；
 *   - 远程端事件订阅（HTTP 长轮询 /events 与 WSS /client 共用同一份事件环）；
 *   - 每设备一个事件环（seq 单调递增，默认保留最近 500 条），断线/迟到的客户端
 *     用 after=<seq> 续拉，被挤掉时返回 reset=true 让它重新对齐。
 *
 * 事件隔离：设备 A 的事件只发给绑定在设备 A 上的远程端；`approval.requested`
 * 只发给有 approve 权限的远程端（其余事件需要 read 权限）。
 */
import crypto from 'node:crypto';
import { PROTOCOL } from './protocol.mjs';

export function canReceiveEvent(permissions, type) {
  if (type === 'approval.requested') return permissions?.approve === true;
  return permissions?.read === true;
}

export class RelayHub {
  constructor({ now = Date.now, eventRingSize = PROTOCOL.limits.eventRingSize, log = () => {} } = {}) {
    this.now = now;
    this.eventRingSize = eventRingSize;
    this.log = log;
    /** deviceId → 已认证 OPC 连接 */
    this.opc = new Map();
    /** clientId → Set<连接对象>（/client WSS） */
    this.clientSockets = new Map();
    /** deviceId → { seq, events: [{seq, frame}] } */
    this.rings = new Map();
    /** 长轮询等待者 */
    this.waiters = new Set();
  }

  // ── OPC 连接 ─────────────────────────────────────────────────────────────
  attachOpc(deviceId, conn) {
    const prev = this.opc.get(deviceId);
    if (prev && prev !== conn) {
      try {
        prev.close(4002, 'replaced by a newer connection');
      } catch {
        /* ignore */
      }
    }
    this.opc.set(deviceId, conn);
    this.#ensureRing(deviceId);
    return prev ?? null;
  }

  detachOpc(deviceId, conn) {
    if (this.opc.get(deviceId) === conn) {
      this.opc.delete(deviceId);
      return true;
    }
    return false;
  }

  getOpc(deviceId) {
    return this.opc.get(deviceId) ?? null;
  }

  // ── 远程端 WS 连接 ───────────────────────────────────────────────────────
  addClientSocket(conn) {
    let set = this.clientSockets.get(conn.clientId);
    if (!set) {
      set = new Set();
      this.clientSockets.set(conn.clientId, set);
    }
    set.add(conn);
  }

  removeClientSocket(conn) {
    const set = this.clientSockets.get(conn.clientId);
    if (!set) return;
    set.delete(conn);
    if (set.size === 0) this.clientSockets.delete(conn.clientId);
  }

  // ── 事件环 ───────────────────────────────────────────────────────────────
  #ensureRing(deviceId) {
    let ring = this.rings.get(deviceId);
    if (!ring) {
      ring = { seq: 0, events: [] };
      this.rings.set(deviceId, ring);
    }
    return ring;
  }

  /**
   * OPC 上报一条事件 → 分配 seq、入环、唤醒等待者、推给 /client 连接。
   * 返回带 seq 的记录；非法事件类型返回 null（由调用方回错）。
   */
  publishEvent(deviceId, { type, payload, id, ts, relayId }) {
    if (!PROTOCOL.events.includes(type)) return null;
    const ring = this.#ensureRing(deviceId);
    ring.seq += 1;
    const frame = {
      v: PROTOCOL.version,
      id: id ?? crypto.randomUUID(),
      kind: 'event',
      type,
      ts: ts ?? this.now(),
      enc: null,
      payload: payload ?? {},
      // §14.2 多中继归属：让 3D 办公室区分事件来自哪条中继 / 哪台 OPC 设备
      ...(typeof relayId === 'string' && relayId ? { relayId } : {}),
      deviceId,
    };
    const record = { seq: ring.seq, frame };
    ring.events.push(record);
    if (ring.events.length > this.eventRingSize) {
      ring.events.splice(0, ring.events.length - this.eventRingSize);
    }
    this.#notifyWaiters(deviceId, record);
    this.#pushToClientSockets(deviceId, frame);
    return record;
  }

  #pushToClientSockets(deviceId, frame) {
    for (const [clientId, set] of this.clientSockets) {
      for (const conn of set) {
        if (conn.deviceId !== deviceId) continue;
        if (!canReceiveEvent(conn.permissions, frame.type)) continue;
        try {
          conn.send(frame);
        } catch {
          this.log(`client socket send failed: ${clientId}`);
        }
      }
    }
  }

  #snapshot(deviceId, afterSeq, permissions) {
    const ring = this.#ensureRing(deviceId);
    const after = Number.isFinite(afterSeq) ? Math.max(0, Math.floor(afterSeq)) : 0;
    const oldest = ring.events.length > 0 ? ring.events[0].seq : ring.seq + 1;
    const reset = ring.events.length > 0 && after + 1 < oldest;
    const events = ring.events
      .filter(e => e.seq > after && canReceiveEvent(permissions, e.frame.type))
      .map(e => ({ seq: e.seq, frame: e.frame }));
    return { ok: true, events, nextSeq: ring.seq, reset };
  }

  #notifyWaiters(deviceId, record) {
    for (const w of [...this.waiters]) {
      if (w.deviceId !== deviceId) continue;
      // 只唤醒「真的收得到这条事件」的等待者：approval.requested 要 approve 权限，其余要 read
      if (record.seq <= w.afterSeq) continue;
      if (!canReceiveEvent(w.permissions, record.frame.type)) continue;
      this.#resolveWaiter(w);
    }
  }

  #resolveWaiter(w) {
    if (!this.waiters.has(w)) return;
    this.waiters.delete(w);
    if (w.timer) clearTimeout(w.timer);
    w.resolve(this.#snapshot(w.deviceId, w.afterSeq, w.permissions));
  }

  /**
   * 订阅事件：有就立刻返回；没有且 waitMs>0 则长轮询等待新事件或超时。
   * 返回 `{ ok, events:[{seq, frame}], nextSeq, reset }`。
   */
  subscribeEvents({ deviceId, permissions, afterSeq, waitMs = 0, clientId = '' }) {
    const snap = this.#snapshot(deviceId, afterSeq, permissions);
    if (snap.events.length > 0 || snap.reset || waitMs <= 0) {
      return Promise.resolve(snap);
    }
    return new Promise(resolve => {
      const waiter = { deviceId, permissions, afterSeq, clientId, resolve, timer: null };
      waiter.timer = setTimeout(() => this.#resolveWaiter(waiter), Math.min(waitMs, 25_000));
      if (typeof waiter.timer.unref === 'function') waiter.timer.unref();
      this.waiters.add(waiter);
    });
  }

  /** 远程端被吊销/断开：取消它的长轮询，关掉它的 WS 连接 */
  dropClient(clientId) {
    for (const w of [...this.waiters]) {
      if (w.clientId !== clientId) continue;
      this.waiters.delete(w);
      if (w.timer) clearTimeout(w.timer);
      w.resolve({ ok: false, error: 'unauthorized', events: [], nextSeq: 0, reset: false });
    }
    const set = this.clientSockets.get(clientId);
    if (set) {
      for (const conn of [...set]) {
        try {
          conn.close(4401, 'revoked');
        } catch {
          /* ignore */
        }
      }
      this.clientSockets.delete(clientId);
    }
  }

  closeAll() {
    for (const w of [...this.waiters]) {
      this.waiters.delete(w);
      if (w.timer) clearTimeout(w.timer);
      w.resolve({ ok: false, error: 'internal_error', events: [], nextSeq: 0, reset: false });
    }
    for (const conn of this.opc.values()) {
      try {
        conn.close(1001, 'relay shutting down');
      } catch {
        /* ignore */
      }
    }
    this.opc.clear();
    for (const set of this.clientSockets.values()) {
      for (const conn of set) {
        try {
          conn.close(1001, 'relay shutting down');
        } catch {
          /* ignore */
        }
      }
    }
    this.clientSockets.clear();
  }
}
