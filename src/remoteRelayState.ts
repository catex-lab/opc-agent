/**
 * 远程访问状态的前端视图层（批次 2）。
 *
 * 把 `GET /api/remote-relay/state` 的原始 JSON 归一成固定形状：
 *   · 闸门夹具里 `/api/**` 兜底返回 `{}`，组件不能因为缺字段崩；
 *   · 设置页「远程访问」与通讯录「远程入口」共用同一份归一化，避免两处
 *     各写一套 `?? []` 漏字段。
 *
 * 变更通知：设置页做写操作后调 `notifyRemoteRelayChanged()`，通讯录的轮询
 * 订阅者立刻重拉一次，不用等下一个轮询周期。
 */
import { useCallback, useEffect, useState } from 'react';
import { api } from './api';

export type RelayConnectionStatus =
  | 'unconfigured'
  | 'disabled'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'error';

export interface RelayPermissionsView {
  read: boolean;
  dispatch: boolean;
  approve: boolean;
}

export interface RemoteRelayClientView {
  clientId: string;
  relayId: string;
  name: string;
  type: string;
  permissions: RelayPermissionsView;
  pairedAt: number;
  lastSeenAt: number;
  online: boolean;
  revokedAt: number | null;
}

export interface RemoteRelayAuditView {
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

export interface RemoteRelayRelayView {
  id: string;
  name: string;
  url: string;
  enabled: boolean;
  /** 主中继（登记提示 / 默认配对目标），不代表其它中继离线 */
  active: boolean;
  status: RelayConnectionStatus;
  detail?: string;
  relayVersion?: string;
  protocolVersion?: number;
  nextRetryAt?: number;
  keyProtection: 'encrypted' | 'plaintext' | 'none';
  deviceId: string;
  registerCommand: string;
  createdAt: number;
}

export interface RemoteRelayActiveRelayView {
  id: string;
  name: string;
  url: string;
  enabled: boolean;
  deviceId: string;
  publicKey: string;
  createdAt: number;
  updatedAt: number;
}

export interface RemoteRelayRegisterHintView {
  deviceId: string;
  publicKey: string;
  relayUrl: string;
  command: string;
}

export interface RemoteRelayStateView {
  configured: boolean;
  enabled: boolean;
  status: RelayConnectionStatus;
  detail: string;
  relay: RemoteRelayActiveRelayView | null;
  relays: RemoteRelayRelayView[];
  activeRelayId: string | null;
  clients: RemoteRelayClientView[];
  pairPermissions: RelayPermissionsView;
  pairCode: {
    code: string;
    expiresAt: number;
    permissions: RelayPermissionsView;
    relayId?: string;
    relayName?: string;
  } | null;
  audit: RemoteRelayAuditView[];
  keyProtection: 'encrypted' | 'plaintext' | 'none';
  encryptionReady: boolean;
  relayVersion?: string;
  protocolVersion?: number;
  nextRetryAt?: number;
  registerHint: RemoteRelayRegisterHintView | null;
}

const EMPTY_PERMISSIONS: RelayPermissionsView = { read: false, dispatch: false, approve: false };

export const EMPTY_REMOTE_RELAY_STATE: RemoteRelayStateView = {
  configured: false,
  enabled: false,
  status: 'unconfigured',
  detail: '',
  relay: null,
  relays: [],
  activeRelayId: null,
  clients: [],
  pairPermissions: EMPTY_PERMISSIONS,
  pairCode: null,
  audit: [],
  keyProtection: 'none',
  encryptionReady: false,
  registerHint: null,
};

const STATUSES: RelayConnectionStatus[] = [
  'unconfigured',
  'disabled',
  'connecting',
  'connected',
  'reconnecting',
  'error',
];

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function str(v: unknown, fallback = ''): string {
  return typeof v === 'string' ? v : fallback;
}

function num(v: unknown, fallback = 0): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

function bool(v: unknown, fallback = false): boolean {
  return typeof v === 'boolean' ? v : fallback;
}

function permissionsOf(v: unknown): RelayPermissionsView {
  if (!isRecord(v)) return { ...EMPTY_PERMISSIONS };
  return {
    read: v.read === true,
    dispatch: v.dispatch === true,
    approve: v.approve === true,
  };
}

export function normalizeRemoteRelaySnapshot(raw: unknown): RemoteRelayStateView {
  if (!isRecord(raw)) return { ...EMPTY_REMOTE_RELAY_STATE };
  const statusRaw = str(raw.status, 'unconfigured');
  const status = (STATUSES as string[]).includes(statusRaw)
    ? (statusRaw as RelayConnectionStatus)
    : 'unconfigured';

  const relayRaw = raw.relay;
  const relay: RemoteRelayActiveRelayView | null =
    isRecord(relayRaw) && typeof relayRaw.id === 'string'
      ? {
          id: relayRaw.id,
          name: str(relayRaw.name),
          url: str(relayRaw.url),
          enabled: relayRaw.enabled === true,
          deviceId: str(relayRaw.deviceId),
          publicKey: str(relayRaw.publicKey),
          createdAt: num(relayRaw.createdAt),
          updatedAt: num(relayRaw.updatedAt),
        }
      : null;

  const relays: RemoteRelayRelayView[] = Array.isArray(raw.relays)
    ? raw.relays.filter(isRecord).map(r => {
        const statusRaw = str(r.status, r.enabled === true ? 'connecting' : 'disabled');
        const protectionRaw = str(r.keyProtection, 'none');
        return {
          id: str(r.id),
          name: str(r.name),
          url: str(r.url),
          enabled: r.enabled === true,
          active: r.active === true,
          status: (STATUSES as string[]).includes(statusRaw) ? (statusRaw as RelayConnectionStatus) : 'connecting',
          ...(typeof r.detail === 'string' ? { detail: r.detail } : {}),
          ...(typeof r.relayVersion === 'string' ? { relayVersion: r.relayVersion } : {}),
          ...(typeof r.protocolVersion === 'number' ? { protocolVersion: r.protocolVersion } : {}),
          ...(typeof r.nextRetryAt === 'number' ? { nextRetryAt: r.nextRetryAt } : {}),
          keyProtection:
            protectionRaw === 'encrypted' || protectionRaw === 'plaintext' ? protectionRaw : 'none',
          deviceId: str(r.deviceId),
          registerCommand: str(r.registerCommand),
          createdAt: num(r.createdAt),
        };
      })
    : [];

  const clients: RemoteRelayClientView[] = Array.isArray(raw.clients)
    ? raw.clients.filter(isRecord).map(c => ({
        clientId: str(c.clientId),
        relayId: str(c.relayId),
        name: str(c.name),
        type: str(c.type, 'generic') || 'generic',
        permissions: permissionsOf(c.permissions),
        pairedAt: num(c.pairedAt),
        lastSeenAt: num(c.lastSeenAt),
        online: c.online === true,
        revokedAt: typeof c.revokedAt === 'number' ? c.revokedAt : null,
      }))
    : [];

  const audit: RemoteRelayAuditView[] = Array.isArray(raw.audit)
    ? raw.audit.filter(isRecord).map(a => ({
        ts: num(a.ts),
        clientId: typeof a.clientId === 'string' ? a.clientId : undefined,
        clientName: str(a.clientName, '—'),
        command: str(a.command),
        ok: a.ok === true,
        summary: str(a.summary),
        agentId: typeof a.agentId === 'string' ? a.agentId : undefined,
        sessionId: typeof a.sessionId === 'string' ? a.sessionId : undefined,
        runId: typeof a.runId === 'string' ? a.runId : undefined,
        error: typeof a.error === 'string' ? a.error : undefined,
      }))
    : [];

  const pairCodeRaw = raw.pairCode;
  const pairCode =
    isRecord(pairCodeRaw) && typeof pairCodeRaw.code === 'string' && typeof pairCodeRaw.expiresAt === 'number'
      ? {
          code: pairCodeRaw.code,
          expiresAt: pairCodeRaw.expiresAt,
          permissions: permissionsOf(pairCodeRaw.permissions),
          ...(typeof pairCodeRaw.relayId === 'string' ? { relayId: pairCodeRaw.relayId } : {}),
          ...(typeof pairCodeRaw.relayName === 'string' ? { relayName: pairCodeRaw.relayName } : {}),
        }
      : null;

  const hintRaw = raw.registerHint;
  const registerHint =
    isRecord(hintRaw) && typeof hintRaw.command === 'string'
      ? {
          deviceId: str(hintRaw.deviceId),
          publicKey: str(hintRaw.publicKey),
          relayUrl: str(hintRaw.relayUrl),
          command: hintRaw.command,
        }
      : null;

  const keyProtectionRaw = str(raw.keyProtection, 'none');
  const keyProtection =
    keyProtectionRaw === 'encrypted' || keyProtectionRaw === 'plaintext' ? keyProtectionRaw : 'none';

  return {
    configured: bool(raw.configured, relay !== null),
    enabled: bool(raw.enabled, false),
    status,
    detail: str(raw.detail),
    relay,
    relays,
    activeRelayId: typeof raw.activeRelayId === 'string' ? raw.activeRelayId : null,
    clients,
    pairPermissions: permissionsOf(raw.pairPermissions),
    pairCode,
    audit,
    keyProtection,
    encryptionReady: raw.encryptionReady === true,
    ...(typeof raw.relayVersion === 'string' ? { relayVersion: raw.relayVersion } : {}),
    ...(typeof raw.protocolVersion === 'number' ? { protocolVersion: raw.protocolVersion } : {}),
    ...(typeof raw.nextRetryAt === 'number' ? { nextRetryAt: raw.nextRetryAt } : {}),
    registerHint,
  };
}

type Listener = () => void;
const listeners = new Set<Listener>();

/** 设置页写操作成功后调用：通知其他订阅者（通讯录）立刻重拉状态 */
export function notifyRemoteRelayChanged(): void {
  for (const fn of listeners) {
    try {
      fn();
    } catch {
      /* ignore */
    }
  }
}

function subscribeRemoteRelayChanged(fn: Listener): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export interface RemoteRelaySnapshotHook {
  state: RemoteRelayStateView;
  loading: boolean;
  error: string | null;
  refresh: () => Promise<void>;
  /** 把写接口响应里的 `state` 直接套到视图上（省一次往返） */
  applySnapshot: (raw: unknown) => void;
}

/**
 * 读远程访问状态并定期刷新。`pollMs <= 0` 时不轮询（只挂载拉一次 + 订阅变更通知）。
 */
export function useRemoteRelaySnapshot(pollMs = 15000): RemoteRelaySnapshotHook {
  const [state, setState] = useState<RemoteRelayStateView>(EMPTY_REMOTE_RELAY_STATE);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const res = await api.get('/api/remote-relay/state');
      const data: unknown = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(isRecord(data) ? str(data.error, '') || null : null);
        return;
      }
      setState(normalizeRemoteRelaySnapshot(data));
      setError(null);
    } catch {
      // 网络失败保留旧状态，不把界面清空
    } finally {
      setLoading(false);
    }
  }, []);

  const applySnapshot = useCallback((raw: unknown) => {
    setState(normalizeRemoteRelaySnapshot(raw));
  }, []);

  useEffect(() => {
    void refresh();
    const timer = pollMs > 0 ? window.setInterval(() => void refresh(), pollMs) : null;
    const unsubscribe = subscribeRemoteRelayChanged(() => void refresh());
    return () => {
      if (timer !== null) window.clearInterval(timer);
      unsubscribe();
    };
  }, [pollMs, refresh]);

  return { state, loading, error, refresh, applySnapshot };
}

/** 权限摘要文案（只读 / 派活 / 审批），无权限时返回 null 由调用方兜底 */
export function permissionLabels(
  permissions: RelayPermissionsView,
  labels: { read: string; dispatch: string; approve: string }
): string[] {
  const out: string[] = [];
  if (permissions.read) out.push(labels.read);
  if (permissions.dispatch) out.push(labels.dispatch);
  if (permissions.approve) out.push(labels.approve);
  return out;
}

/** 时间格式：同一天只显示时分秒，跨天带月日 */
export function formatRelayTime(ts: number, now = Date.now()): string {
  if (!ts || !Number.isFinite(ts)) return '—';
  const d = new Date(ts);
  const n = new Date(now);
  const pad = (x: number) => String(x).padStart(2, '0');
  const hms = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  const sameDay =
    d.getFullYear() === n.getFullYear() && d.getMonth() === n.getMonth() && d.getDate() === n.getDate();
  if (sameDay) return hms;
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${hms}`;
}
