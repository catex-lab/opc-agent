/**
 * OPC 远程中继帧协议 v1 —— 中继侧实现（唯一运行时副本）。
 *
 * 与主仓库 `shared/remote-relay.ts` 是镜像：常量逐字段一致、纯函数行为一致，
 * 由 `scripts/verify-remote-relay.ts` 做漂移比对（并带文件级反向探针）。
 * 改这里必须同步改那边，否则闸门判红。
 *
 * 为什么 relay 目录不放 TypeScript：
 *   - 用户要把 `relay/` 原样丢到自己的服务器（Altare / serv00 / VPS / Docker），
 *     Node ≥22 直接 `node server.mjs` 就能跑，不需要构建步骤；
 *   - 唯一运行时依赖是 `ws`（Node 22 没有内置 WebSocket 服务端）。
 *
 * 这里只放纯函数与常量，不碰网络、不碰文件系统、不读时钟（时钟由调用方传入）。
 */

/** 协议版本；`v` 字段不相等时握手阶段必须明确报错，不许静默降级。 */
export const PROTOCOL = Object.freeze({
  version: 1,
  kinds: Object.freeze(['command', 'event', 'response', 'ping', 'pong']),
  /**
   * 远程端 → 本地 OPC 的白名单命令与所需权限级（方案 §6）。
   * 不在这张表里的 type 一律 `unsupported`，不转发、不猜测。
   */
  commands: Object.freeze({
    'agents.list': 'read',
    'runs.active': 'read',
    'run.status': 'read',
    'ping': 'read',
    'chat.send': 'dispatch',
    'group.send': 'dispatch',
    'run.stop': 'dispatch',
    'approval.respond': 'approve',
  }),
  /**
   * OPC → 远程端的事件帧类型。
   * `pair.created` / `client.revoked` 是中继 → OPC 的管理通知（同走 event 帧），
   * OPC 不许自己发这两种类型。
   */
  events: Object.freeze([
    'run.started',
    'run.progress',
    'run.finished',
    'approval.requested',
    'agent.status',
    'pair.created',
    'client.revoked',
  ]),
  permissions: Object.freeze(['read', 'dispatch', 'approve']),
  errors: Object.freeze([
    'unsupported_version',
    'unsupported',
    'bad_frame',
    'invalid_payload',
    'unauthorized',
    'forbidden_command',
    'rate_limited',
    'frame_too_large',
    'not_found',
    'opc_offline_expired',
    'opc_timeout',
    'queue_full',
    'pair_invalid',
    'pair_expired',
    'pair_locked',
    'device_not_registered',
    'bad_signature',
    'stale_timestamp',
    'replayed_nonce',
    'already_processed',
    'internal_error',
  ]),
  limits: Object.freeze({
    maxFrameBytes: 262144,
    maxIdLength: 64,
    maxTypeLength: 128,
    heartbeatIntervalMs: 25000,
    helloTimeoutMs: 10000,
    helloMaxSkewMs: 300000,
    pairCodeLength: 8,
    pairCodeTtlMs: 600000,
    pairLockThreshold: 5,
    pairLockMs: 900000,
    ticketTtlMs: 3600000,
    queueTtlMs: 1800000,
    rateLimitWindowMs: 60000,
    rateLimitMax: 60,
    commandTimeoutMs: 30000,
    defaultMaxQueue: 100,
    eventRingSize: 500,
  }),
  /** 去掉了易混字符 0/O/1/I 的 32 字符表；8 位 ≈ 40 bit 熵，10 分钟过期且单次使用 */
  pairCodeAlphabet: 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789',
  signing: Object.freeze({
    opcHelloPrefix: 'opc-hello-v1',
  }),
});

/** OPC 长连接握手（opc.hello）里允许的字段名（仅用于文档化与测试） */
export const OPC_HELLO_TYPE = 'opc.hello';
/** 管理类命令（OPC ↔ 中继之间，不属于远程端白名单） */
export const RELAY_CONTROL_TYPES = Object.freeze(['opc.hello', 'pair.create', 'client.revoke']);

export function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

/**
 * 校验一帧（已 JSON.parse 的对象）。返回 `{ ok: true, frame }` 或
 * `{ ok: false, error, message }`；`error` 一定取自 PROTOCOL.errors。
 */
export function validateFrame(raw) {
  if (!isPlainObject(raw)) return { ok: false, error: 'bad_frame', message: '帧必须是 JSON 对象' };
  const v = raw.v;
  if (typeof v !== 'number' || !Number.isInteger(v)) {
    return { ok: false, error: 'bad_frame', message: 'v 必须是整数' };
  }
  if (v !== PROTOCOL.version) {
    return {
      ok: false,
      error: 'unsupported_version',
      message: `协议版本不兼容：收到 v${v}，本端只支持 v${PROTOCOL.version}，请升级另一端的 OPC / 中继程序`,
    };
  }
  if (typeof raw.id !== 'string' || raw.id.length === 0 || raw.id.length > PROTOCOL.limits.maxIdLength) {
    return { ok: false, error: 'bad_frame', message: 'id 必须是 1~64 字符的字符串' };
  }
  if (typeof raw.kind !== 'string' || !PROTOCOL.kinds.includes(raw.kind)) {
    return { ok: false, error: 'bad_frame', message: `kind 必须是 ${PROTOCOL.kinds.join('/')} 之一` };
  }
  if (typeof raw.type !== 'string' || raw.type.length === 0 || raw.type.length > PROTOCOL.limits.maxTypeLength) {
    return { ok: false, error: 'bad_frame', message: 'type 必须是 1~128 字符的字符串' };
  }
  if (typeof raw.ts !== 'number' || !Number.isFinite(raw.ts) || raw.ts <= 0) {
    return { ok: false, error: 'bad_frame', message: 'ts 必须是正数（毫秒时间戳）' };
  }
  if (raw.enc !== null && raw.enc !== undefined) {
    return { ok: false, error: 'bad_frame', message: 'enc 字段为二期端到端加密预留，v1 必须为 null' };
  }
  if (raw.payload !== undefined && !isPlainObject(raw.payload)) {
    return { ok: false, error: 'bad_frame', message: 'payload 必须是 JSON 对象' };
  }
  if (raw.replyTo !== undefined) {
    if (typeof raw.replyTo !== 'string' || raw.replyTo.length === 0 || raw.replyTo.length > PROTOCOL.limits.maxIdLength) {
      return { ok: false, error: 'bad_frame', message: 'replyTo 必须是 1~64 字符的字符串' };
    }
  }
  return {
    ok: true,
    frame: {
      ...raw,
      v: PROTOCOL.version,
      enc: null,
      payload: raw.payload ?? {},
    },
  };
}

/** 文本帧是否超过大小上限（UTF-8 字节数） */
export function exceedsFrameLimit(text) {
  return Buffer.byteLength(text, 'utf8') > PROTOCOL.limits.maxFrameBytes;
}

export function permissionForCommand(type) {
  return Object.prototype.hasOwnProperty.call(PROTOCOL.commands, type) ? PROTOCOL.commands[type] : null;
}

/** 远程端权限表（{read, dispatch, approve}）是否允许执行该命令 */
export function commandAllowed(permissions, type) {
  const need = permissionForCommand(type);
  if (!need) return false;
  return isPlainObject(permissions) && permissions[need] === true;
}

/** 归一化后的权限对象：三项都显式成布尔，缺省 false */
export function normalizePermissions(input) {
  const src = isPlainObject(input) ? input : {};
  return {
    read: src.read === true,
    dispatch: src.dispatch === true,
    approve: src.approve === true,
  };
}

export function isValidPermissions(input) {
  if (!isPlainObject(input)) return false;
  for (const p of PROTOCOL.permissions) {
    if (typeof input[p] !== 'boolean') return false;
  }
  return true;
}

/** 配对码归一化：去分隔符、转大写；不改写易混字符（O/0/I/1 不在字母表里，直接判格式不合法） */
export function normalizePairCode(raw) {
  return String(raw ?? '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
}

export function isPairCodeFormat(code) {
  if (typeof code !== 'string' || code.length !== PROTOCOL.limits.pairCodeLength) return false;
  for (const ch of code) {
    if (!PROTOCOL.pairCodeAlphabet.includes(ch)) return false;
  }
  return true;
}

/** OPC 握手签名的规范化字符串（双方必须逐字节一致，否则验签永远失败） */
export function opcHelloSigningString({ deviceId, ts, nonce }) {
  return `${PROTOCOL.signing.opcHelloPrefix}\n${String(deviceId)}\n${String(ts)}\n${String(nonce)}`;
}

/** 统一的响应帧（成功） */
export function makeResponseFrame({ replyTo, type, payload, id, ts }) {
  return {
    v: PROTOCOL.version,
    id: id ?? globalThis.crypto.randomUUID(),
    kind: 'response',
    type,
    ts: ts ?? Date.now(),
    enc: null,
    replyTo,
    payload: payload ?? { ok: true },
  };
}

/** 统一的响应帧（失败）；`error` 必须来自 PROTOCOL.errors */
export function makeErrorResponseFrame({ replyTo, type, error, message, id, ts, extra }) {
  return makeResponseFrame({
    replyTo,
    type,
    id,
    ts,
    payload: { ok: false, error, message: String(message ?? ''), ...(extra ?? {}) },
  });
}

/** 错误码 → HTTP 状态码（HTTP 接入层用；WS 帧不需要） */
export function httpStatusForError(error) {
  switch (error) {
    case 'unauthorized':
    case 'bad_signature':
    case 'stale_timestamp':
    case 'replayed_nonce':
    case 'device_not_registered':
      return 401;
    case 'forbidden_command':
      return 403;
    case 'not_found':
    case 'pair_invalid':
      return 404;
    case 'pair_expired':
      return 410;
    case 'rate_limited':
    case 'pair_locked':
      return 429;
    case 'frame_too_large':
      return 413;
    case 'queue_full':
      return 503;
    case 'opc_timeout':
      return 504;
    case 'unsupported_version':
    case 'unsupported':
    case 'bad_frame':
    case 'invalid_payload':
      return 400;
    default:
      return 500;
  }
}
