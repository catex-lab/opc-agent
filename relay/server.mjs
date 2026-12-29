/**
 * opc-relay —— OPC 远程中继程序（用户自带服务器上运行，方案 §7）。
 *
 * 职责边界（方案 §0 / §3）：只做配对、转发、限流、离线队列；不理解业务语义，
 * 不落盘消息内容、不落盘配对码/令牌明文，日志只记元数据。
 *
 * 运行：
 *   RELAY_ADMIN_TOKEN=<你的管理令牌> node server.mjs
 *
 * 依赖：Node ≥22 + 唯一运行时依赖 `ws`（Node 22 没有内置 WebSocket 服务端）。
 * 本地开发/测试时 `ws` 从主仓库 node_modules 解析；部署时在 relay/ 目录
 * `npm ci --omit=dev` 即可。
 */
import http from 'node:http';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { WebSocketServer } from 'ws';
import {
  PROTOCOL,
  OPC_HELLO_TYPE,
  validateFrame,
  exceedsFrameLimit,
  commandAllowed,
  permissionForCommand,
  isPlainObject,
  normalizePermissions,
  opcHelloSigningString,
  makeResponseFrame,
  makeErrorResponseFrame,
  httpStatusForError,
} from './lib/protocol.mjs';
import { RelayStore, publicClientView } from './lib/store.mjs';
import { PairingService } from './lib/pairing.mjs';
import { CommandQueue } from './lib/queue.mjs';
import { RelayHub } from './lib/hub.mjs';
import { SlidingWindowLimiter } from './lib/ratelimit.mjs';

export const RELAY_VERSION = '0.1.0';

const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const DEVICE_ID_RE = /^[A-Za-z0-9_-]{4,64}$/;
const BODY_SLACK_BYTES = 4096;

/** 裸 32 字节 Ed25519 公钥（base64）→ KeyObject */
export function ed25519PublicKeyFromBase64(b64) {
  const raw = Buffer.from(String(b64 ?? ''), 'base64');
  if (raw.length !== 32) throw new Error('Ed25519 公钥必须是 32 字节（base64）');
  const der = Buffer.concat([ED25519_SPKI_PREFIX, raw]);
  return crypto.createPublicKey({ key: der, format: 'der', type: 'spki' });
}

function safeEqualText(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function bearerToken(req) {
  const h = req.headers.authorization;
  if (typeof h !== 'string') return '';
  const m = /^Bearer\s+(.+)$/i.exec(h.trim());
  return m ? m[1].trim() : '';
}

/**
 * 启动一个中继实例（可被测试直接调用，port=0 取随机端口）。
 * @returns {Promise<{port:number, host:string, url:string, close:()=>Promise<void>, store:any, pairing:any, queue:any, hub:any, limiter:any}>}
 */
export async function createRelayServer(options = {}) {
  const now = options.now ?? Date.now;
  const log = options.log ?? ((...args) => console.log('[opc-relay]', ...args));
  const adminToken = options.adminToken;
  if (typeof adminToken !== 'string' || adminToken.length === 0) {
    throw new Error('RELAY_ADMIN_TOKEN 不能为空：它是登记 OPC 设备的唯一管理凭据');
  }
  const host = options.host ?? '0.0.0.0';
  const port = options.port ?? 8787;
  const dataDir = options.dataDir ?? path.resolve(process.cwd(), 'data');

  const maxFrameBytes = options.maxFrameBytes ?? PROTOCOL.limits.maxFrameBytes;
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? PROTOCOL.limits.heartbeatIntervalMs;
  const helloTimeoutMs = options.helloTimeoutMs ?? PROTOCOL.limits.helloTimeoutMs;
  const helloMaxSkewMs = options.helloMaxSkewMs ?? PROTOCOL.limits.helloMaxSkewMs;
  const commandTimeoutMs = options.commandTimeoutMs ?? PROTOCOL.limits.commandTimeoutMs;
  const queueTtlMs = options.queueTtlMs ?? PROTOCOL.limits.queueTtlMs;
  const maxQueue = options.maxQueue ?? PROTOCOL.limits.defaultMaxQueue;
  const pairCodeTtlMs = options.pairCodeTtlMs ?? PROTOCOL.limits.pairCodeTtlMs;
  const pairLockMs = options.pairLockMs ?? PROTOCOL.limits.pairLockMs;
  const pairLockThreshold = options.pairLockThreshold ?? PROTOCOL.limits.pairLockThreshold;
  const ticketTtlMs = options.ticketTtlMs ?? PROTOCOL.limits.ticketTtlMs;
  const rateLimitWindowMs = options.rateLimitWindowMs ?? PROTOCOL.limits.rateLimitWindowMs;
  const rateLimitMax = options.rateLimitMax ?? PROTOCOL.limits.rateLimitMax;
  const eventRingSize = options.eventRingSize ?? PROTOCOL.limits.eventRingSize;
  const sweepIntervalMs = options.sweepIntervalMs ?? 30_000;

  const store = new RelayStore({ dataDir, now });
  const pairing = new PairingService({
    store,
    now,
    config: { pairCodeTtlMs, pairLockMs, pairLockThreshold, ticketTtlMs },
  });
  const queue = new CommandQueue({ maxQueue, queueTtlMs, now });
  const hub = new RelayHub({ now, eventRingSize, log });
  const limiter = new SlidingWindowLimiter({ windowMs: rateLimitWindowMs, max: rateLimitMax, now });

  /** entry.key → { resolve }：HTTP/WS 命令等待 OPC 回应 */
  const waiters = new Map();
  /** deviceId → Map<frame.id, entry.key>：已投递待回应的命令 */
  const sentByDevice = new Map();
  /** deviceId → Map<nonce, expiresAt>：握手防重放 */
  const nonces = new Map();

  // ── 小工具 ────────────────────────────────────────────────────────────────
  const sendJson = (res, status, body, extraHeaders) => {
    if (res.writableEnded) return;
    const text = JSON.stringify(body);
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...(extraHeaders ?? {}),
    });
    res.end(text);
  };

  const errorBody = (error, message, extra) => ({ ok: false, error, message: String(message ?? ''), ...(extra ?? {}) });

  const readRawBody = (req, limitBytes) =>
    new Promise(resolve => {
      const declared = Number(req.headers['content-length'] ?? 0);
      if (Number.isFinite(declared) && declared > limitBytes) {
        req.resume();
        resolve({ ok: false, error: 'frame_too_large' });
        return;
      }
      const chunks = [];
      let size = 0;
      let settled = false;
      req.on('data', chunk => {
        if (settled) return;
        size += chunk.length;
        if (size > limitBytes) {
          settled = true;
          req.resume();
          resolve({ ok: false, error: 'frame_too_large' });
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        if (settled) return;
        settled = true;
        resolve({ ok: true, raw: Buffer.concat(chunks).toString('utf8') });
      });
      req.on('error', () => {
        if (settled) return;
        settled = true;
        resolve({ ok: false, error: 'bad_frame' });
      });
    });

  const readJsonBody = async (req, res) => {
    const r = await readRawBody(req, maxFrameBytes + BODY_SLACK_BYTES);
    if (!r.ok) {
      sendJson(res, httpStatusForError(r.error), errorBody(r.error, r.error === 'frame_too_large' ? `请求体超过 ${maxFrameBytes} 字节上限` : '读取请求体失败'));
      return null;
    }
    if (!r.raw.trim()) return {};
    try {
      const parsed = JSON.parse(r.raw);
      if (!isPlainObject(parsed)) {
        sendJson(res, 400, errorBody('bad_frame', '请求体必须是 JSON 对象'));
        return null;
      }
      return parsed;
    } catch {
      sendJson(res, 400, errorBody('bad_frame', '请求体不是合法 JSON'));
      return null;
    }
  };

  const requireAdmin = (req, res) => {
    const got = bearerToken(req);
    if (!got || !safeEqualText(got, adminToken)) {
      sendJson(res, 401, errorBody('unauthorized', '需要中继管理员令牌（Authorization: Bearer <RELAY_ADMIN_TOKEN>）'));
      return false;
    }
    return true;
  };

  const eventFrame = (type, payload) => ({
    v: PROTOCOL.version,
    id: crypto.randomUUID(),
    kind: 'event',
    type,
    ts: now(),
    enc: null,
    payload: payload ?? {},
  });

  const notifyOpc = (deviceId, type, payload) => {
    const conn = hub.getOpc(deviceId);
    if (!conn) return false;
    return conn.send(eventFrame(type, payload));
  };

  // ── 命令投递与回应 ────────────────────────────────────────────────────────
  const waitForResponse = (entryKey, timeoutMs) => {
    let timer = null;
    const promise = new Promise(resolve => {
      timer = setTimeout(() => {
        waiters.delete(entryKey);
        resolve(null);
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
      waiters.set(entryKey, {
        resolve: frame => {
          if (timer) clearTimeout(timer);
          waiters.delete(entryKey);
          resolve(frame);
        },
      });
    });
    return {
      promise,
      cancel: () => {
        if (timer) clearTimeout(timer);
        waiters.delete(entryKey);
      },
    };
  };

  const deliverEntry = (conn, entry) => {
    queue.markSent(entry.key);
    let map = sentByDevice.get(entry.deviceId);
    if (!map) {
      map = new Map();
      sentByDevice.set(entry.deviceId, map);
    }
    map.set(entry.frame.id, entry.key);
    // 转发时附上来源远程端元数据（批次 2）：OPC 侧要据此写审计（远程端名）
    // 并按本机名单做二次权限校验。覆盖客户端自带的同名字段，防伪造。
    // 只加在投递副本上，队列里保留原帧（幂等重投时重新附）。
    const client = store.getClient(entry.clientId);
    const wireFrame = client
      ? {
          ...entry.frame,
          from: {
            clientId: client.clientId,
            name: client.name,
            type: client.type,
            permissions: normalizePermissions(client.permissions),
          },
        }
      : entry.frame;
    const ok = conn.send(wireFrame);
    if (!ok) {
      map.delete(entry.frame.id);
      entry.state = 'queued';
      entry.sentAt = null;
      return false;
    }
    return true;
  };

  const flushQueue = (deviceId, conn) => {
    const { deliver } = queue.takeDeliverable(deviceId, now());
    for (const entry of deliver) {
      if (!conn.isOpen()) break;
      if (!deliverEntry(conn, entry)) break;
    }
  };

  const onOpcResponse = (deviceId, frame) => {
    const replyTo = frame.replyTo;
    if (!replyTo) return;
    const map = sentByDevice.get(deviceId);
    const entryKey = map?.get(replyTo);
    if (!entryKey) return;
    map.delete(replyTo);
    const entry = queue.getByKey(entryKey);
    if (!entry || entry.state !== 'sent') return;
    const normalized = {
      v: PROTOCOL.version,
      id: typeof frame.id === 'string' && frame.id ? frame.id : crypto.randomUUID(),
      kind: 'response',
      type: typeof frame.type === 'string' && frame.type ? frame.type : entry.frame.type,
      ts: typeof frame.ts === 'number' ? frame.ts : now(),
      enc: null,
      replyTo,
      payload: isPlainObject(frame.payload) ? frame.payload : {},
    };
    queue.complete(entry.clientId, entry.frame.id, normalized);
    const w = waiters.get(entryKey);
    if (w) w.resolve(normalized);
  };

  /** 执行一条白名单命令（HTTP /command 与 WSS /client 共用） */
  const handleCommandFrame = async ({ client, frame }) => {
    if (frame.kind !== 'command') {
      return { status: 400, body: errorBody('bad_frame', '只接受 kind=command 的帧') };
    }
    if (!permissionForCommand(frame.type)) {
      return { status: 400, body: errorBody('unsupported', `未知命令类型：${frame.type}`) };
    }
    if (!commandAllowed(client.permissions, frame.type)) {
      return { status: 403, body: errorBody('forbidden_command', `当前远程端没有执行 ${frame.type} 所需的权限`) };
    }
    const rl = limiter.hit(client.clientId);
    if (!rl.allowed) {
      return {
        status: 429,
        body: errorBody('rate_limited', '命令发送过于频繁，请稍后再试', { retryAfterMs: rl.retryAfterMs }),
      };
    }

    const existing = queue.get(client.clientId, frame.id);
    if (existing) {
      if (existing.state === 'done' && now() < existing.expiresAt) {
        return { status: 200, body: existing.result };
      }
      if (existing.state === 'queued' || existing.state === 'sent') {
        return {
          status: 202,
          body: { ok: true, queued: true, pending: true, id: frame.id, expiresAt: existing.deadline },
        };
      }
    }

    const enq = queue.enqueue({ clientId: client.clientId, deviceId: client.deviceId, frame });
    if (!enq.ok) {
      return { status: 503, body: errorBody(enq.error, enq.message) };
    }
    if (enq.duplicate) {
      const e = enq.entry;
      if (e.state === 'done') return { status: 200, body: e.result };
      return { status: 202, body: { ok: true, queued: true, pending: true, id: frame.id, expiresAt: e.deadline } };
    }
    const entry = enq.entry;
    const conn = hub.getOpc(client.deviceId);
    if (!conn || !conn.isOpen()) {
      return { status: 202, body: { ok: true, queued: true, id: frame.id, expiresAt: entry.deadline } };
    }

    const waiter = waitForResponse(entry.key, commandTimeoutMs);
    if (!deliverEntry(conn, entry)) {
      waiter.cancel();
      return { status: 202, body: { ok: true, queued: true, id: frame.id, expiresAt: entry.deadline } };
    }
    const response = await waiter.promise;
    if (!response) {
      queue.fail(client.clientId, frame.id, 'opc_timeout', '本地 OPC 在等待时间内没有回应这条指令');
      sentByDevice.get(entry.deviceId)?.delete(frame.id);
      return { status: 504, body: errorBody('opc_timeout', '本地 OPC 在等待时间内没有回应这条指令') };
    }
    return { status: 200, body: response };
  };

  // ── OPC 长连接 ────────────────────────────────────────────────────────────
  const pruneNonces = deviceId => {
    const map = nonces.get(deviceId);
    if (!map) return;
    const cutoff = now() - helloMaxSkewMs * 2;
    for (const [nonce, exp] of map) {
      if (exp <= cutoff) map.delete(nonce);
    }
  };

  const verifyHello = frame => {
    const p = frame.payload;
    const deviceId = typeof p.deviceId === 'string' ? p.deviceId : '';
    const ts = typeof p.ts === 'number' ? p.ts : NaN;
    const nonce = typeof p.nonce === 'string' ? p.nonce : '';
    const sig = typeof p.sig === 'string' ? p.sig : '';
    if (!deviceId || !Number.isFinite(ts) || nonce.length < 8 || nonce.length > 128 || !sig) {
      return { ok: false, error: 'invalid_payload', message: 'opc.hello 需要 deviceId / ts / nonce(8~128) / sig' };
    }
    const device = store.getDevice(deviceId);
    if (!device) return { ok: false, error: 'device_not_registered', message: '这台设备还没在管理端登记公钥' };
    if (typeof p.publicKey === 'string' && p.publicKey !== device.publicKey) {
      return { ok: false, error: 'bad_signature', message: '公钥与登记的不一致' };
    }
    const t = now();
    if (Math.abs(t - ts) > helloMaxSkewMs) {
      return { ok: false, error: 'stale_timestamp', message: '握手时间戳偏差过大，请校准本机时钟' };
    }
    pruneNonces(deviceId);
    let seen = nonces.get(deviceId);
    if (!seen) {
      seen = new Map();
      nonces.set(deviceId, seen);
    }
    if (seen.has(nonce)) return { ok: false, error: 'replayed_nonce', message: '握手 nonce 重复，疑似重放' };
    let verified = false;
    try {
      const key = ed25519PublicKeyFromBase64(device.publicKey);
      verified = crypto.verify(null, Buffer.from(opcHelloSigningString({ deviceId, ts, nonce }), 'utf8'), key, Buffer.from(sig, 'base64'));
    } catch {
      verified = false;
    }
    if (!verified) return { ok: false, error: 'bad_signature', message: '握手签名校验失败' };
    seen.set(nonce, t);
    return { ok: true, deviceId };
  };

  const wssOpc = new WebSocketServer({ noServer: true, maxPayload: maxFrameBytes + BODY_SLACK_BYTES });
  const wssClient = new WebSocketServer({ noServer: true, maxPayload: maxFrameBytes + BODY_SLACK_BYTES });

  const handleOpcConnection = ws => {
    const conn = {
      deviceId: null,
      authed: false,
      lastSeenAt: now(),
      ws,
      isOpen: () => ws.readyState === ws.OPEN,
      send(frame) {
        if (ws.readyState !== ws.OPEN) return false;
        try {
          ws.send(JSON.stringify(frame));
          return true;
        } catch {
          return false;
        }
      },
      close(code, reason) {
        try {
          ws.close(code, reason);
        } catch {
          /* ignore */
        }
      },
    };
    let helloTimer = setTimeout(() => {
      if (!conn.authed) {
        conn.send(makeErrorResponseFrame({ replyTo: '-', type: 'frame', error: 'unauthorized', message: '握手超时' }));
        conn.close(4400, 'hello timeout');
      }
    }, helloTimeoutMs);
    if (typeof helloTimer.unref === 'function') helloTimer.unref();

    ws.on('message', (data, isBinary) => {
      conn.lastSeenAt = now();
      if (isBinary) {
        conn.send(makeErrorResponseFrame({ replyTo: '-', type: 'frame', error: 'bad_frame', message: '只接受文本帧' }));
        return;
      }
      const text = data.toString('utf8');
      if (exceedsFrameLimit(text) || Buffer.byteLength(text, 'utf8') > maxFrameBytes) {
        conn.send(makeErrorResponseFrame({ replyTo: '-', type: 'frame', error: 'frame_too_large', message: `帧超过 ${maxFrameBytes} 字节上限` }));
        conn.close(1009, 'frame too large');
        return;
      }
      let raw;
      try {
        raw = JSON.parse(text);
      } catch {
        conn.send(makeErrorResponseFrame({ replyTo: '-', type: 'frame', error: 'bad_frame', message: '不是合法 JSON' }));
        return;
      }
      const v = validateFrame(raw);
      if (!v.ok) {
        const replyTo = isPlainObject(raw) && typeof raw.id === 'string' ? raw.id : '-';
        const type = isPlainObject(raw) && typeof raw.type === 'string' ? raw.type : 'frame';
        conn.send(makeErrorResponseFrame({ replyTo, type, error: v.error, message: v.message }));
        if (!conn.authed) conn.close(4401, v.error);
        return;
      }
      const frame = v.frame;

      if (!conn.authed) {
        if (frame.kind !== 'command' || frame.type !== OPC_HELLO_TYPE) {
          conn.send(makeErrorResponseFrame({ replyTo: frame.id, type: frame.type, error: 'unauthorized', message: '第一帧必须是 opc.hello' }));
          conn.close(4401, 'unauthorized');
          return;
        }
        const res = verifyHello(frame);
        if (!res.ok) {
          conn.send(makeErrorResponseFrame({ replyTo: frame.id, type: OPC_HELLO_TYPE, error: res.error, message: res.message }));
          conn.close(4401, res.error);
          return;
        }
        conn.authed = true;
        conn.deviceId = res.deviceId;
        clearTimeout(helloTimer);
        helloTimer = null;
        hub.attachOpc(res.deviceId, conn);
        conn.send(
          makeResponseFrame({
            replyTo: frame.id,
            type: OPC_HELLO_TYPE,
            payload: { ok: true, protocolVersion: PROTOCOL.version, relayVersion: RELAY_VERSION, deviceId: res.deviceId },
          })
        );
        flushQueue(res.deviceId, conn);
        return;
      }

      handleAuthedOpcFrame(conn, frame);
    });

    ws.on('close', () => {
      if (helloTimer) clearTimeout(helloTimer);
      if (conn.authed && conn.deviceId) {
        const wasCurrent = hub.detachOpc(conn.deviceId, conn);
        if (wasCurrent) {
          sentByDevice.delete(conn.deviceId);
          queue.requeueSent(conn.deviceId, now());
        }
      }
    });
    ws.on('error', () => {
      /* close 事件会收尾 */
    });
  };

  const handleAuthedOpcFrame = (conn, frame) => {
    const deviceId = conn.deviceId;
    if (frame.kind === 'ping') {
      conn.send({ v: PROTOCOL.version, id: frame.id, kind: 'pong', type: 'pong', ts: now(), enc: null, payload: { ts: now() } });
      return;
    }
    if (frame.kind === 'pong') return;
    if (frame.kind === 'response') {
      onOpcResponse(deviceId, frame);
      return;
    }
    if (frame.kind === 'event') {
      // pair.created / client.revoked 是中继 → OPC 的管理通知，OPC 不得反向发送
      if (frame.type === 'pair.created' || frame.type === 'client.revoked' || !PROTOCOL.events.includes(frame.type)) {
        conn.send(makeErrorResponseFrame({ replyTo: frame.id, type: frame.type, error: 'unsupported', message: `OPC 不能发送事件类型 ${frame.type}` }));
        return;
      }
      hub.publishEvent(deviceId, {
        type: frame.type,
        payload: frame.payload,
        id: frame.id,
        ts: frame.ts,
        relayId: frame.relayId,
      });
      return;
    }
    if (frame.kind === 'command') {
      if (frame.type === OPC_HELLO_TYPE) {
        conn.send(makeErrorResponseFrame({ replyTo: frame.id, type: frame.type, error: 'bad_frame', message: '连接已认证，不需要重复 opc.hello' }));
        return;
      }
      if (frame.type === 'pair.create') {
        const p = frame.payload;
        const r = pairing.registerCodeHash({
          deviceId,
          codeHash: p.codeHash,
          expiresAt: p.expiresAt,
          permissions: p.permissions,
        });
        if (!r.ok) {
          conn.send(makeErrorResponseFrame({ replyTo: frame.id, type: frame.type, error: r.error, message: r.message }));
          return;
        }
        conn.send(makeResponseFrame({ replyTo: frame.id, type: frame.type, payload: { ok: true, expiresAt: r.expiresAt } }));
        return;
      }
      if (frame.type === 'client.revoke') {
        const clientId = typeof frame.payload.clientId === 'string' ? frame.payload.clientId : '';
        const client = store.getClient(clientId);
        if (!client || client.deviceId !== deviceId) {
          conn.send(makeErrorResponseFrame({ replyTo: frame.id, type: frame.type, error: 'not_found', message: '远程端不存在或不属于本设备' }));
          return;
        }
        pairing.revokeClient(clientId);
        hub.dropClient(clientId);
        conn.send(makeResponseFrame({ replyTo: frame.id, type: frame.type, payload: { ok: true, clientId } }));
        return;
      }
      if (frame.type === 'ping') {
        conn.send(makeResponseFrame({ replyTo: frame.id, type: frame.type, payload: { ok: true, ts: now(), relayVersion: RELAY_VERSION } }));
        return;
      }
      conn.send(makeErrorResponseFrame({ replyTo: frame.id, type: frame.type, error: 'unsupported', message: `中继不支持控制命令 ${frame.type}` }));
    }
  };

  // ── 远程端 WSS /client（办公室页面等长连接客户端，可选） ───────────────────
  const handleClientConnection = (ws, client) => {
    const conn = {
      clientId: client.clientId,
      deviceId: client.deviceId,
      permissions: normalizePermissions(client.permissions),
      ws,
      send(frame) {
        if (ws.readyState !== ws.OPEN) return false;
        try {
          ws.send(JSON.stringify(frame));
          return true;
        } catch {
          return false;
        }
      },
      close(code, reason) {
        try {
          ws.close(code, reason);
        } catch {
          /* ignore */
        }
      },
    };
    hub.addClientSocket(conn);
    ws.on('message', async data => {
      const text = data.toString('utf8');
      if (exceedsFrameLimit(text) || Buffer.byteLength(text, 'utf8') > maxFrameBytes) {
        conn.send(makeErrorResponseFrame({ replyTo: '-', type: 'frame', error: 'frame_too_large', message: `帧超过 ${maxFrameBytes} 字节上限` }));
        conn.close(1009, 'frame too large');
        return;
      }
      let raw;
      try {
        raw = JSON.parse(text);
      } catch {
        conn.send(makeErrorResponseFrame({ replyTo: '-', type: 'frame', error: 'bad_frame', message: '不是合法 JSON' }));
        return;
      }
      const v = validateFrame(raw);
      if (!v.ok) {
        const replyTo = isPlainObject(raw) && typeof raw.id === 'string' ? raw.id : '-';
        const type = isPlainObject(raw) && typeof raw.type === 'string' ? raw.type : 'frame';
        conn.send(makeErrorResponseFrame({ replyTo, type, error: v.error, message: v.message }));
        return;
      }
      const frame = v.frame;
      if (frame.kind === 'ping') {
        conn.send({ v: PROTOCOL.version, id: frame.id, kind: 'pong', type: 'pong', ts: now(), enc: null, payload: { ts: now() } });
        return;
      }
      if (frame.kind !== 'command') {
        conn.send(makeErrorResponseFrame({ replyTo: frame.id, type: frame.type, error: 'bad_frame', message: '远程端只能发送 command / ping' }));
        return;
      }
      const fresh = store.getClient(conn.clientId);
      if (!fresh || fresh.revokedAt) {
        conn.close(4401, 'revoked');
        return;
      }
      const result = await handleCommandFrame({ client: fresh, frame });
      if (isPlainObject(result.body) && result.body.kind === 'response') {
        conn.send(result.body);
      } else {
        conn.send(makeResponseFrame({ replyTo: frame.id, type: frame.type, payload: result.body }));
      }
    });
    ws.on('close', () => hub.removeClientSocket(conn));
    ws.on('error', () => {
      /* close 事件会收尾 */
    });
  };

  // ── HTTP 路由 ─────────────────────────────────────────────────────────────
  const httpServer = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://relay.local');
      const pathname = url.pathname;
      const method = (req.method ?? 'GET').toUpperCase();

      if (method === 'GET' && pathname === '/healthz') {
        sendJson(res, 200, {
          ok: true,
          name: 'opc-relay',
          version: RELAY_VERSION,
          protocolVersion: PROTOCOL.version,
          time: now(),
        });
        return;
      }

      if (method === 'POST' && pathname === '/devices') {
        if (!requireAdmin(req, res)) return;
        const body = await readJsonBody(req, res);
        if (body === null) return;
        const deviceId = typeof body.deviceId === 'string' ? body.deviceId : '';
        if (!DEVICE_ID_RE.test(deviceId)) {
          sendJson(res, 400, errorBody('invalid_payload', 'deviceId 必须是 4~64 位字母/数字/下划线/连字符'));
          return;
        }
        try {
          ed25519PublicKeyFromBase64(body.publicKey);
        } catch {
          sendJson(res, 400, errorBody('invalid_payload', 'publicKey 必须是 32 字节 Ed25519 公钥的 base64'));
          return;
        }
        const device = store.upsertDevice({ deviceId, name: body.name, publicKey: body.publicKey });
        sendJson(res, 200, { ok: true, device: { deviceId: device.deviceId, name: device.name, publicKey: device.publicKey, createdAt: device.createdAt, updatedAt: device.updatedAt } });
        return;
      }

      if (method === 'GET' && pathname === '/devices') {
        if (!requireAdmin(req, res)) return;
        sendJson(res, 200, { ok: true, devices: store.listDevices() });
        return;
      }

      if (method === 'GET' && pathname === '/clients') {
        if (!requireAdmin(req, res)) return;
        sendJson(res, 200, { ok: true, clients: store.listClients().map(publicClientView) });
        return;
      }

      const revokeMatch = /^\/clients\/([^/]+)\/revoke$/.exec(pathname);
      if (method === 'POST' && revokeMatch) {
        if (!requireAdmin(req, res)) return;
        const clientId = decodeURIComponent(revokeMatch[1]);
        const client = store.getClient(clientId);
        if (!client) {
          sendJson(res, 404, errorBody('not_found', '远程端不存在'));
          return;
        }
        const already = Boolean(client.revokedAt);
        if (!already) {
          pairing.revokeClient(clientId);
          hub.dropClient(clientId);
          notifyOpc(client.deviceId, 'client.revoked', { clientId, at: now() });
        }
        sendJson(res, 200, { ok: true, alreadyRevoked: already, client: publicClientView(store.getClient(clientId)) });
        return;
      }

      if (method === 'POST' && pathname === '/pair') {
        const body = await readJsonBody(req, res);
        if (body === null) return;
        const ip = req.socket.remoteAddress || 'unknown';
        const r = pairing.pair({
          code: body.code,
          clientName: body.clientName,
          clientType: body.clientType,
          ip,
        });
        if (!r.ok) {
          const status = httpStatusForError(r.error);
          const message =
            r.error === 'pair_locked'
              ? '配对码尝试次数过多，已临时锁定，请稍后再试'
              : r.error === 'pair_expired'
                ? '配对码已过期，请在 OPC 设置页重新生成'
                : r.error === 'pair_invalid'
                  ? '配对码不正确'
                  : r.error;
          sendJson(res, status, errorBody(r.error, message, r.retryAfterMs ? { retryAfterMs: r.retryAfterMs } : undefined));
          return;
        }
        notifyOpc(r.deviceId, 'pair.created', {
          clientId: r.clientId,
          name: r.client.name,
          type: r.client.type,
          permissions: r.permissions,
          at: now(),
        });
        sendJson(res, 200, {
          ok: true,
          clientId: r.clientId,
          accessToken: r.accessToken,
          permissions: r.permissions,
          deviceId: r.deviceId,
          client: publicClientView(r.client),
        });
        return;
      }

      if (method === 'POST' && pathname === '/session') {
        const r = pairing.issueTicket(bearerToken(req));
        if (!r.ok) {
          sendJson(res, 401, errorBody('unauthorized', '访问令牌无效或已被吊销，请重新配对'));
          return;
        }
        sendJson(res, 200, r);
        return;
      }

      if (method === 'POST' && pathname === '/command') {
        const client = pairing.authenticateTicket(bearerToken(req));
        if (!client) {
          sendJson(res, 401, errorBody('unauthorized', '会话票据无效或已过期，请先用访问令牌换票据'));
          return;
        }
        const raw = await readRawBody(req, maxFrameBytes);
        if (!raw.ok) {
          sendJson(res, httpStatusForError(raw.error), errorBody(raw.error, raw.error === 'frame_too_large' ? `帧超过 ${maxFrameBytes} 字节上限` : '读取请求体失败'));
          return;
        }
        let parsed;
        try {
          parsed = JSON.parse(raw.raw);
        } catch {
          sendJson(res, 400, errorBody('bad_frame', '请求体不是合法 JSON'));
          return;
        }
        const v = validateFrame(parsed);
        if (!v.ok) {
          sendJson(res, httpStatusForError(v.error), errorBody(v.error, v.message));
          return;
        }
        const result = await handleCommandFrame({ client, frame: v.frame });
        sendJson(res, result.status, result.body);
        return;
      }

      const cmdMatch = /^\/command\/([^/]+)$/.exec(pathname);
      if (method === 'GET' && cmdMatch) {
        const client = pairing.authenticateTicket(bearerToken(req));
        if (!client) {
          sendJson(res, 401, errorBody('unauthorized', '会话票据无效或已过期'));
          return;
        }
        const id = decodeURIComponent(cmdMatch[1]);
        queue.sweep(now());
        const entry = queue.get(client.clientId, id);
        if (!entry) {
          sendJson(res, 404, errorBody('not_found', '没有这条指令的记录（可能已过期清理或不属于当前远程端）'));
          return;
        }
        if (entry.state === 'done') {
          sendJson(res, 200, { ok: true, status: 'done', id, response: entry.result });
        } else {
          sendJson(res, 200, { ok: true, status: 'pending', id, expiresAt: entry.deadline });
        }
        return;
      }

      if (method === 'GET' && pathname === '/events') {
        const client = pairing.authenticateTicket(bearerToken(req));
        if (!client) {
          sendJson(res, 401, errorBody('unauthorized', '会话票据无效或已过期'));
          return;
        }
        if (!client.permissions.read && !client.permissions.approve) {
          sendJson(res, 403, errorBody('forbidden_command', '当前远程端没有读取事件的权限'));
          return;
        }
        const afterSeq = Number(url.searchParams.get('after') ?? 0);
        const waitRaw = Number(url.searchParams.get('wait') ?? 0);
        const waitMs = Number.isFinite(waitRaw) ? Math.min(Math.max(0, Math.floor(waitRaw)), 25_000) : 0;
        const snap = await hub.subscribeEvents({
          deviceId: client.deviceId,
          permissions: client.permissions,
          afterSeq,
          waitMs,
          clientId: client.clientId,
        });
        if (!snap.ok) {
          sendJson(res, 401, errorBody(snap.error ?? 'unauthorized', '远程端已被吊销或断开'));
          return;
        }
        sendJson(res, 200, snap);
        return;
      }

      sendJson(res, 404, errorBody('not_found', `未知接口：${method} ${pathname}`));
    } catch (error) {
      log('http handler error:', error?.message ?? error);
      sendJson(res, 500, errorBody('internal_error', '中继内部错误'));
    }
  });

  httpServer.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://relay.local');
    if (url.pathname === '/opc') {
      wssOpc.handleUpgrade(req, socket, head, ws => handleOpcConnection(ws));
      return;
    }
    if (url.pathname === '/client') {
      const ticket = url.searchParams.get('ticket') ?? '';
      const client = pairing.authenticateTicket(ticket);
      if (!client) {
        socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
      wssClient.handleUpgrade(req, socket, head, ws => handleClientConnection(ws, client));
      return;
    }
    socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
    socket.destroy();
  });

  // ── 心跳与清理 ────────────────────────────────────────────────────────────
  const heartbeatTimer = setInterval(() => {
    const t = now();
    for (const conn of hub.opc.values()) {
      if (t - conn.lastSeenAt > heartbeatIntervalMs * 2.5) {
        conn.close(4000, 'heartbeat timeout');
        continue;
      }
      conn.send({ v: PROTOCOL.version, id: crypto.randomUUID(), kind: 'ping', type: 'ping', ts: t, enc: null, payload: {} });
    }
  }, heartbeatIntervalMs);
  if (typeof heartbeatTimer.unref === 'function') heartbeatTimer.unref();

  const sweepTimer = setInterval(() => {
    try {
      pairing.cleanup();
      queue.sweep(now());
      limiter.sweep();
      for (const deviceId of [...nonces.keys()]) pruneNonces(deviceId);
    } catch (error) {
      log('sweep error:', error?.message ?? error);
    }
  }, sweepIntervalMs);
  if (typeof sweepTimer.unref === 'function') sweepTimer.unref();

  await new Promise((resolve, reject) => {
    const onError = err => reject(err);
    httpServer.once('error', onError);
    httpServer.listen(port, host, () => {
      httpServer.removeListener('error', onError);
      resolve();
    });
  });
  const actualPort = httpServer.address().port;

  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    clearInterval(heartbeatTimer);
    clearInterval(sweepTimer);
    for (const w of [...waiters.values()]) {
      try {
        w.resolve(null);
      } catch {
        /* ignore */
      }
    }
    waiters.clear();
    hub.closeAll();
    for (const wss of [wssOpc, wssClient]) {
      try {
        wss.close();
      } catch {
        /* ignore */
      }
    }
    await new Promise(resolve => {
      httpServer.close(() => resolve());
      if (typeof httpServer.closeAllConnections === 'function') httpServer.closeAllConnections();
    });
  };

  return {
    port: actualPort,
    host,
    url: `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${actualPort}`,
    httpServer,
    store,
    pairing,
    queue,
    hub,
    limiter,
    close,
  };
}

/** 从环境变量启动（CLI 入口） */
export async function startFromEnv(env = process.env) {
  const adminToken = env.RELAY_ADMIN_TOKEN ?? '';
  const port = Number(env.PORT ?? env.RELAY_PORT ?? 8787);
  const host = env.RELAY_HOST ?? '0.0.0.0';
  const dataDir = env.RELAY_DATA_DIR ? path.resolve(env.RELAY_DATA_DIR) : path.resolve(process.cwd(), 'data');
  const maxQueue = env.RELAY_MAX_QUEUE ? Number(env.RELAY_MAX_QUEUE) : undefined;
  const queueTtlMs = env.RELAY_QUEUE_TTL_MS ? Number(env.RELAY_QUEUE_TTL_MS) : undefined;
  const commandTimeoutMs = env.RELAY_COMMAND_TIMEOUT_MS ? Number(env.RELAY_COMMAND_TIMEOUT_MS) : undefined;
  const rateLimitMax = env.RELAY_RATE_LIMIT_MAX ? Number(env.RELAY_RATE_LIMIT_MAX) : undefined;

  const relay = await createRelayServer({
    adminToken,
    port: Number.isFinite(port) ? port : 8787,
    host,
    dataDir,
    ...(Number.isFinite(maxQueue) ? { maxQueue } : {}),
    ...(Number.isFinite(queueTtlMs) ? { queueTtlMs } : {}),
    ...(Number.isFinite(commandTimeoutMs) ? { commandTimeoutMs } : {}),
    ...(Number.isFinite(rateLimitMax) ? { rateLimitMax } : {}),
  });
  console.log(`opc-relay v${RELAY_VERSION}（协议 v${PROTOCOL.version}）已启动：${relay.url}  数据目录：${dataDir}`);
  console.log('健康检查：GET /healthz；部署 HTTPS 请放在 Caddy/Nginx 反代之后（见 deploy/）');
  return relay;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  startFromEnv()
    .then(relay => {
      const shutdown = () => {
        relay.close().finally(() => process.exit(0));
      };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
    })
    .catch(error => {
      console.error('[opc-relay] 启动失败：', error?.message ?? error);
      process.exit(1);
    });
}
