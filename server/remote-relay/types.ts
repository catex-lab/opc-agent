/**
 * OPC 远程中继（批次 2）本地类型定义。
 *
 * 帧协议本身在 `shared/remote-relay.ts`（与 `relay/lib/protocol.mjs` 镜像）；
 * 这里只定义 OPC 侧落盘与管理 API 用到的本地结构。
 */
import type { RelayPermissions } from '../../shared/remote-relay.js';

/** 一条中继配置（方案 §14.2：多中继并行在线；主中继仅决定登记提示与默认配对目标） */
export interface RelayProfile {
  id: string;
  name: string;
  /** 归一化后的中继地址：`wss://host[:port]`；本机调试允许 `ws://127.0.0.1:...` */
  url: string;
  enabled: boolean;
  /** 设备 ID（中继管理端登记用） */
  deviceId: string;
  /** Ed25519 公钥（裸 32 字节 base64），登记到中继；可公开 */
  publicKey: string;
  /** 设备私钥（PKCS#8 DER base64）加密后的信封 JSON 文本（有主密钥时） */
  privateKeyEnc?: string;
  /** 设备私钥明文（PKCS#8 DER base64）；仅在没有凭据加密主密钥的环境里降级使用 */
  privateKeyPlain?: string;
  createdAt: number;
  updatedAt: number;
}

/** 已配对的远程端（本地名单，与中继侧双删） */
export interface RemoteClientRecord {
  clientId: string;
  relayId: string;
  name: string;
  /** 远程端自报类型：muse / office / generic … */
  type: string;
  permissions: RelayPermissions;
  pairedAt: number;
  /** 最近一次有活动（配对 / 命令到达）的时间 */
  lastSeenAt: number;
  revokedAt: number | null;
}

/**
 * 审计日志一条（方案 §4.4）：只记时间、远程端名、命令、目标、结果摘要，
 * **不记消息正文**（chat.send 只记「消息 N 字」）。
 */
export interface AuditEntry {
  ts: number;
  clientId?: string;
  clientName: string;
  command: string;
  ok: boolean;
  summary: string;
  agentId?: string;
  sessionId?: string;
  runId?: string;
  error?: string;
}

/** 当前有效的配对码（明文只活在本进程内存里，不落盘） */
export interface PendingPairCode {
  code: string;
  relayId: string;
  expiresAt: number;
  permissions: RelayPermissions;
}

/** `data/remote-relay.json` 落盘结构 */
export interface RelayStoreData {
  version: 1;
  activeRelayId: string | null;
  relays: RelayProfile[];
  clients: RemoteClientRecord[];
  /** 生成配对码时授予新远程端的权限（默认全关） */
  pairPermissions: RelayPermissions;
  /** 最近 100 条远程操作日志（新→旧或旧→新由读取方决定；落盘按追加顺序） */
  audit: AuditEntry[];
}

/** 连接状态（设置页状态灯） */
export type RelayConnectionState =
  | 'unconfigured'
  | 'disabled'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'error';

/** 管理 API `GET /api/remote-relay/state` 的返回形状 */
export interface RemoteRelaySnapshot {
  enabled: boolean;
  configured: boolean;
  status: RelayConnectionState;
  /** 状态补充说明（人话；连接出错时是原因） */
  detail: string;
  relay: {
    id: string;
    name: string;
    url: string;
    enabled: boolean;
    deviceId: string;
    publicKey: string;
    createdAt: number;
    updatedAt: number;
  } | null;
  relays: Array<{
    id: string;
    name: string;
    url: string;
    enabled: boolean;
    /** 主中继（登记提示 / 默认配对目标），不代表其它中继离线 */
    active: boolean;
    status: RelayConnectionState;
    detail?: string;
    relayVersion?: string;
    protocolVersion?: number;
    nextRetryAt?: number;
    keyProtection: 'encrypted' | 'plaintext' | 'none';
    deviceId: string;
    /** 该中继专属的设备登记命令（逐条中继各自登记公钥） */
    registerCommand: string;
    createdAt: number;
  }>;
  activeRelayId: string | null;
  clients: Array<{
    clientId: string;
    relayId: string;
    name: string;
    type: string;
    permissions: RelayPermissions;
    pairedAt: number;
    lastSeenAt: number;
    online: boolean;
    revokedAt: number | null;
  }>;
  pairPermissions: RelayPermissions;
  pairCode: {
    code: string;
    expiresAt: number;
    permissions: RelayPermissions;
    relayId?: string;
    relayName?: string;
  } | null;
  audit: AuditEntry[];
  /** 设备私钥保护方式：系统凭据加密 / 明文降级 / 无可用配置 */
  keyProtection: 'encrypted' | 'plaintext' | 'none';
  encryptionReady: boolean;
  relayVersion?: string;
  protocolVersion?: number;
  nextRetryAt?: number;
  /** 首次使用登记设备公钥的说明（设置页直接展示） */
  registerHint: { deviceId: string; publicKey: string; relayUrl: string; command: string } | null;
}

/** 连接层状态回调 */
export interface RelayClientStatus {
  state: 'connecting' | 'connected' | 'reconnecting' | 'error' | 'stopped';
  detail?: string;
  attempt?: number;
  nextRetryAt?: number;
  relayVersion?: string;
  protocolVersion?: number;
  /** 连接出错时的协议错误码（来自中继响应帧 payload.error） */
  errorCode?: string;
}
