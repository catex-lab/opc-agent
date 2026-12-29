/**
 * OPC 远程中继帧协议 v1 —— 主仓库（OPC 侧）镜像。
 *
 * 与 `relay/lib/protocol.mjs` 逐字段一致（常量、白名单、权限映射、纯函数行为），
 * 由 `scripts/verify-remote-relay.ts` 做漂移比对并带文件级反向探针 —— 改一边
 * 必须同步改另一边，否则闸门判红。
 *
 * 本文件是纯 TypeScript：不 import node:* / electron / DOM，前端与 Electron 主进程
 * 都能安全引用（前端只读常量与类型，不碰密钥）。
 */

export const REMOTE_RELAY_PROTOCOL = {
  version: 1,
  kinds: ['command', 'event', 'response', 'ping', 'pong'],
  /** 远程端 → 本地 OPC 的白名单命令与所需权限级（方案 §6） */
  commands: {
    'agents.list': 'read',
    'runs.active': 'read',
    'run.status': 'read',
    'ping': 'read',
    'chat.send': 'dispatch',
    'group.send': 'dispatch',
    'run.stop': 'dispatch',
    'approval.respond': 'approve',
  },
  events: [
    'run.started',
    'run.progress',
    'run.finished',
    'approval.requested',
    'agent.status',
    'pair.created',
    'client.revoked',
  ],
  permissions: ['read', 'dispatch', 'approve'],
  errors: [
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
  ],
  limits: {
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
  },
  pairCodeAlphabet: 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789',
  signing: {
    opcHelloPrefix: 'opc-hello-v1',
  },
} as const;

export type RelayFrameKind = (typeof REMOTE_RELAY_PROTOCOL.kinds)[number];
export type RelayPermission = (typeof REMOTE_RELAY_PROTOCOL.permissions)[number];
export type RelayErrorCode = (typeof REMOTE_RELAY_PROTOCOL.errors)[number];
export type RelayCommandType = keyof typeof REMOTE_RELAY_PROTOCOL.commands;
export type RelayEventType = (typeof REMOTE_RELAY_PROTOCOL.events)[number];

export interface RelayPermissions {
  read: boolean;
  dispatch: boolean;
  approve: boolean;
}

/** 中继转发命令帧时附带的来源远程端元数据（批次 2；OPC 写审计与二次权限校验用） */
export interface RelayFrameFrom {
  clientId: string;
  name?: string;
  type?: string;
  permissions?: RelayPermissions;
}

export interface RelayFrame {
  v: number;
  id: string;
  kind: RelayFrameKind;
  type: string;
  ts: number;
  enc: null;
  payload: Record<string, unknown>;
  replyTo?: string;
  from?: RelayFrameFrom;
  /** 方案 §14.2 预留：多中继 / 多设备共用同一中继时区分来源 */
  relayId?: string;
  deviceId?: string;
}

export const OPC_HELLO_TYPE = 'opc.hello';
export const RELAY_CONTROL_TYPES = ['opc.hello', 'pair.create', 'client.revoke'] as const;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

export type FrameValidation =
  | { ok: true; frame: RelayFrame }
  | { ok: false; error: RelayErrorCode; message: string };

/** 校验一帧（已 JSON.parse 的对象）；规则与 relay/lib/protocol.mjs 的 validateFrame 完全一致 */
export function validateRelayFrame(raw: unknown): FrameValidation {
  if (!isPlainObject(raw)) return { ok: false, error: 'bad_frame', message: '帧必须是 JSON 对象' };
  const v = raw.v;
  if (typeof v !== 'number' || !Number.isInteger(v)) {
    return { ok: false, error: 'bad_frame', message: 'v 必须是整数' };
  }
  if (v !== REMOTE_RELAY_PROTOCOL.version) {
    return {
      ok: false,
      error: 'unsupported_version',
      message: `协议版本不兼容：收到 v${v}，本端只支持 v${REMOTE_RELAY_PROTOCOL.version}，请升级另一端的 OPC / 中继程序`,
    };
  }
  const { maxIdLength, maxTypeLength } = REMOTE_RELAY_PROTOCOL.limits;
  if (typeof raw.id !== 'string' || raw.id.length === 0 || raw.id.length > maxIdLength) {
    return { ok: false, error: 'bad_frame', message: 'id 必须是 1~64 字符的字符串' };
  }
  if (typeof raw.kind !== 'string' || !(REMOTE_RELAY_PROTOCOL.kinds as readonly string[]).includes(raw.kind)) {
    return { ok: false, error: 'bad_frame', message: `kind 必须是 ${REMOTE_RELAY_PROTOCOL.kinds.join('/')} 之一` };
  }
  if (typeof raw.type !== 'string' || raw.type.length === 0 || raw.type.length > maxTypeLength) {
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
    if (typeof raw.replyTo !== 'string' || raw.replyTo.length === 0 || raw.replyTo.length > maxIdLength) {
      return { ok: false, error: 'bad_frame', message: 'replyTo 必须是 1~64 字符的字符串' };
    }
  }
  return {
    ok: true,
    frame: {
      ...(raw as unknown as RelayFrame),
      v: REMOTE_RELAY_PROTOCOL.version,
      enc: null,
      payload: (raw.payload as Record<string, unknown> | undefined) ?? {},
    },
  };
}

export function relayPermissionForCommand(type: string): RelayPermission | null {
  const table = REMOTE_RELAY_PROTOCOL.commands as Record<string, RelayPermission>;
  return Object.prototype.hasOwnProperty.call(table, type) ? table[type] : null;
}

export function relayCommandAllowed(permissions: Partial<RelayPermissions> | null | undefined, type: string): boolean {
  const need = relayPermissionForCommand(type);
  if (!need) return false;
  return Boolean(permissions) && (permissions as Record<string, unknown>)[need] === true;
}

export function normalizeRelayPermissions(input: unknown): RelayPermissions {
  const src = isPlainObject(input) ? input : {};
  return { read: src.read === true, dispatch: src.dispatch === true, approve: src.approve === true };
}

export function isValidRelayPermissions(input: unknown): input is RelayPermissions {
  if (!isPlainObject(input)) return false;
  return REMOTE_RELAY_PROTOCOL.permissions.every(p => typeof input[p] === 'boolean');
}

export function normalizePairCode(raw: unknown): string {
  return String(raw ?? '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
}

export function isPairCodeFormat(code: unknown): code is string {
  if (typeof code !== 'string' || code.length !== REMOTE_RELAY_PROTOCOL.limits.pairCodeLength) return false;
  for (const ch of code) {
    if (!REMOTE_RELAY_PROTOCOL.pairCodeAlphabet.includes(ch)) return false;
  }
  return true;
}

export function opcHelloSigningString(input: { deviceId: string; ts: number; nonce: string }): string {
  return `${REMOTE_RELAY_PROTOCOL.signing.opcHelloPrefix}\n${String(input.deviceId)}\n${String(input.ts)}\n${String(input.nonce)}`;
}

/** 错误码 → 人话提示（设置页 / 远程端状态展示用；不含任何内部路径） */
export function relayErrorText(error: string): string {
  switch (error) {
    case 'unsupported_version':
      return '协议版本不兼容，请升级另一端的 OPC / 中继程序';
    case 'opc_offline_expired':
      return '本地 OPC 当时不在线，这条指令已过期，请确认电脑端已开机并打开 OPC 后重发';
    case 'pair_locked':
      return '配对码尝试次数过多，已临时锁定，请稍后再试或重新生成配对码';
    case 'pair_expired':
      return '配对码已过期，请在 OPC 设置页重新生成';
    case 'pair_invalid':
      return '配对码不正确，请核对 OPC 设置页显示的 8 位配对码';
    case 'forbidden_command':
      return '当前远程端没有这项权限';
    case 'unauthorized':
      return '访问令牌无效或已被吊销，请重新配对';
    default:
      return error;
  }
}
