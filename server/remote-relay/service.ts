/**
 * OPC 远程中继客户端服务（批次 2）：把「连接 + 命令执行 + 配对/吊销 + 审计」
 * 收在一个进程内单例里，供本地管理 API 与启动块共用。
 *
 * 生命周期（方案 §8.1）：
 *   - 启动时若激活的中继配置为开启 → 自动连接；未开启 / 未配置 → 零连接零监听；
 *   - 关闭开关 → 立即断开并停止重连；
 *   - 不开启任何监听端口（只有出站 WSS）。
 */
import crypto from 'node:crypto';
import path from 'node:path';
import {
  REMOTE_RELAY_PROTOCOL,
  relayCommandAllowed,
  normalizeRelayPermissions,
  type RelayFrame,
  type RelayPermissions,
} from '../../shared/remote-relay.js';
import { isCredentialEncryptionReady } from '../credential-crypto.js';
import { validateDirectory } from '../workspaceDir.js';
import { listProjects } from '../db.js';
import { normalizeProjectPath } from '../project-key.js';
import { runHub, type ActiveRun } from '../run-hub.js';
import type { RunEvent } from '../../shared/blocks.js';
import { OPC_LOCAL_TOKEN_ENV } from '../../shared/harness-protocol.js';
import { RelayClient, type RelayClientOptions, type WebSocketLike } from './client.js';
import { RemoteCommandExecutor } from './commands.js';
import { buildRegisterCommand, generatePairCode, pairCodeHash, validateRelayUrl } from './pairing.js';
import { RemoteRelayStore } from './store.js';
import type {
  PendingPairCode,
  RelayClientStatus,
  RelayConnectionState,
  RemoteRelaySnapshot,
  RemoteClientRecord,
} from './types.js';

const PAIR_REQUEST_TIMEOUT_MS = 10_000;
const CONTROL_REQUEST_TIMEOUT_MS = 10_000;
const HEALTHZ_TIMEOUT_MS = 5_000;
const PROCESSED_CACHE_MAX = 500;
const ONLINE_WINDOW_MS = 5 * 60 * 1000;

export interface RemoteRelayServiceOptions {
  store?: RemoteRelayStore;
  now?: () => number;
  fetchImpl?: typeof fetch;
  activeRuns?: () => ActiveRun[];
  replayRun?: (runId: string, after: number) => RunEvent[] | null;
  stopRun?: (runId: string) => boolean;
  isWorkspaceAllowed?: (cwd: string) => { ok: true } | { ok: false; error: string };
  /** 测试注入：替换全局 WebSocket */
  WebSocketImpl?: new (url: string) => WebSocketLike;
  createRelayClient?: (opts: RelayClientOptions) => RelayClient;
  log?: (...args: unknown[]) => void;
}

/** 默认的 cwd 授权判定：必须是用户已有项目（工作区）目录，且真实存在 */
export function defaultWorkspaceAllowed(cwd: string): { ok: true } | { ok: false; error: string } {
  if (typeof cwd !== 'string' || !cwd.trim()) return { ok: false, error: 'cwd 不能为空' };
  if (!path.isAbsolute(cwd)) return { ok: false, error: 'cwd 必须是绝对路径' };
  const resolved = path.resolve(cwd);
  if (validateDirectory(resolved) !== 'ok') {
    return { ok: false, error: '工作目录不存在或不是目录' };
  }
  const norm = (p: string) => normalizeProjectPath(p);
  let projects: ReturnType<typeof listProjects> = [];
  try {
    projects = listProjects();
  } catch {
    projects = [];
  }
  const allowed = projects.some(p => typeof p.path === 'string' && p.path && norm(p.path) === norm(resolved));
  if (!allowed) {
    return { ok: false, error: '该目录不在已授权工作区内：请先在 OPC 里把它作为项目打开过一次' };
  }
  return { ok: true };
}

export class RemoteRelayService {
  private readonly store: RemoteRelayStore;
  private readonly opts: RemoteRelayServiceOptions;
  private readonly now: () => number;
  private readonly executor: RemoteCommandExecutor;
  private readonly fetchImpl: typeof fetch;
  private client: RelayClient | null = null;
  private clientStatus: RelayClientStatus = { state: 'stopped' };
  private pairCode: PendingPairCode | null = null;
  private port: number | null = null;
  private processed = new Map<string, Record<string, unknown>>();
  private inflight = new Map<string, Promise<Record<string, unknown>>>();

  constructor(options: RemoteRelayServiceOptions = {}) {
    this.opts = options;
    this.now = options.now ?? Date.now;
    this.store = options.store ?? new RemoteRelayStore({ now: this.now });
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.executor = new RemoteCommandExecutor({
      baseUrl: () => `http://127.0.0.1:${this.port ?? 0}`,
      token: () => process.env[OPC_LOCAL_TOKEN_ENV] ?? '',
      fetchImpl: this.fetchImpl,
      now: this.now,
      activeRuns: options.activeRuns ?? (() => runHub.activeRuns()),
      replayRun: options.replayRun ?? ((runId, after) => runHub.replay(runId, after)),
      stopRun: options.stopRun ?? (runId => runHub.stop(runId)),
      isWorkspaceAllowed: options.isWorkspaceAllowed ?? defaultWorkspaceAllowed,
    });
  }

  /** 服务端 listen 成功后回填真实端口（打包态 PORT=0，必须用实际端口） */
  setPort(port: number): void {
    this.port = port;
    this.maybeStart();
  }

  start(): void {
    this.maybeStart();
  }

  /** 关闭：断开连接并停止重连；不清配置（下次启动按配置恢复） */
  stop(): void {
    this.disconnectClient();
    this.pairCode = null;
    this.clientStatus = { state: 'stopped' };
  }

  getStore(): RemoteRelayStore {
    return this.store;
  }

  private log(...args: unknown[]): void {
    (this.opts.log ?? ((...a: unknown[]) => console.log('[RemoteRelay]', ...a)))(...args);
  }

  private disconnectClient(): void {
    const c = this.client;
    this.client = null;
    this.clientStatus = { state: 'stopped' };
    if (c) {
      try {
        c.stop();
      } catch {
        /* ignore */
      }
    }
  }

  private maybeStart(): void {
    if (this.client) return;
    const active = this.store.getActiveRelay();
    if (!active || !active.enabled) return;
    if (this.port == null) {
      this.clientStatus = { state: 'connecting', detail: '等待本地服务就绪' };
      return;
    }
    const key = this.store.readPrivateKey(active);
    if (!key.ok) {
      const detail =
        key.reason === 'no-key'
          ? '设备私钥已加密，但当前环境缺少系统凭据主密钥，无法解密连接'
          : key.reason === 'missing'
            ? '缺少设备私钥，请删除该中继配置后重新添加'
            : '设备私钥解密失败，请删除该中继配置后重新添加';
      this.clientStatus = { state: 'error', detail, errorCode: 'internal_error' };
      return;
    }
    const clientOpts: RelayClientOptions = {
      url: active.url,
      deviceId: active.deviceId,
      publicKey: active.publicKey,
      privateKeyB64: key.privateKeyB64,
      ...(this.opts.WebSocketImpl ? { WebSocketImpl: this.opts.WebSocketImpl } : {}),
      now: this.now,
      onStatus: status => {
        this.clientStatus = status;
      },
      onEvent: frame => this.handleEvent(frame),
      onCommand: frame => this.handleCommand(frame),
      log: (...args: unknown[]) => this.log(...args),
    };
    const client = this.opts.createRelayClient
      ? this.opts.createRelayClient(clientOpts)
      : new RelayClient(clientOpts);
    this.client = client;
    this.clientStatus = { state: 'connecting', attempt: 1 };
    client.start();
  }

  private restart(): void {
    this.disconnectClient();
    this.pairCode = null;
    this.maybeStart();
  }

  // ── 配置管理 ──────────────────────────────────────────────────────────────
  createRelay(input: { name?: string; url: string; enabled?: boolean }):
    | { ok: true; relayId: string }
    | { ok: false; error: string } {
    const r = this.store.createRelay(input);
    if (!r.ok) return r;
    if (this.store.getActiveRelay()?.id === r.relay.id) this.restart();
    return { ok: true, relayId: r.relay.id };
  }

  updateRelay(id: string, patch: { name?: string; url?: string; enabled?: boolean }):
    | { ok: true }
    | { ok: false; error: string; notFound?: boolean } {
    const r = this.store.updateRelay(id, patch);
    if (!r.ok) return r;
    if (this.store.getActiveRelay()?.id === id) {
      const touchesConnection = patch.url !== undefined || patch.enabled !== undefined;
      if (touchesConnection) this.restart();
    }
    return { ok: true };
  }

  deleteRelay(id: string): { ok: boolean } {
    const wasActive = this.store.getActiveRelay()?.id === id;
    const ok = this.store.deleteRelay(id);
    if (ok && wasActive) this.restart();
    return { ok };
  }

  activateRelay(id: string): { ok: boolean } {
    const ok = this.store.setActiveRelay(id);
    if (ok) this.restart();
    return { ok };
  }

  setPairPermissions(input: unknown): { ok: true; permissions: RelayPermissions } | { ok: false; error: string } {
    return this.store.setPairPermissions(input);
  }

  // ── 测试连接（healthz + 版本协商，不配对也能测） ──────────────────────────
  async testConnection(url: unknown): Promise<{
    ok: boolean;
    reachable: boolean;
    compatible?: boolean;
    relayVersion?: string;
    protocolVersion?: number;
    message: string;
  }> {
    const check = validateRelayUrl(url);
    if (!check.ok) return { ok: false, reachable: false, message: check.error };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), HEALTHZ_TIMEOUT_MS);
    try {
      const res = await this.fetchImpl(`${check.httpBase}/healthz`, { signal: controller.signal });
      if (!res.ok) {
        return { ok: false, reachable: false, message: `中继健康检查返回 HTTP ${res.status}` };
      }
      const data = (await res.json().catch(() => null)) as {
        ok?: boolean;
        name?: string;
        version?: string;
        protocolVersion?: number;
      } | null;
      if (!data || data.ok !== true || data.name !== 'opc-relay') {
        return { ok: false, reachable: false, message: '该地址不像 OPC 中继服务（/healthz 响应不符）' };
      }
      const protocolVersion = typeof data.protocolVersion === 'number' ? data.protocolVersion : 0;
      const compatible = protocolVersion === REMOTE_RELAY_PROTOCOL.version;
      const relayVersion = typeof data.version === 'string' ? data.version : '';
      return {
        ok: compatible,
        reachable: true,
        compatible,
        relayVersion,
        protocolVersion,
        message: compatible
          ? `中继可达：v${relayVersion || '?'}，协议 v${protocolVersion}`
          : `中继可达，但协议版本不兼容（中继 v${protocolVersion}，本端需要 v${REMOTE_RELAY_PROTOCOL.version}）`,
      };
    } catch (e) {
      const aborted = (e as Error)?.name === 'AbortError';
      return {
        ok: false,
        reachable: false,
        message: aborted ? '连接超时（5 秒内没有响应）' : `无法连接：${(e as Error)?.message ?? String(e)}`,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  // ── 配对码 / 吊销 ─────────────────────────────────────────────────────────
  private activeConnectedRelay() {
    const relay = this.store.getActiveRelay();
    if (!relay) return { ok: false as const, error: '尚未配置中继' };
    if (!relay.enabled) return { ok: false as const, error: '远程访问已关闭，请先打开总开关' };
    if (!this.client || !this.client.isConnected()) {
      return { ok: false as const, error: '中继未连接，无法完成操作，请稍后重试' };
    }
    return { ok: true as const, relay };
  }

  async createPairCode(): Promise<
    | { ok: true; code: string; expiresAt: number; permissions: RelayPermissions }
    | { ok: false; error: string }
  > {
    const conn = this.activeConnectedRelay();
    if (!conn.ok) return { ok: false, error: conn.error };
    const permissions = normalizeRelayPermissions(this.store.getPairPermissions());
    if (!permissions.read && !permissions.dispatch && !permissions.approve) {
      return { ok: false, error: '请先开启至少一项权限（只读 / 派活 / 审批）' };
    }
    const now = this.now();
    const code = generatePairCode();
    const expiresAt = now + REMOTE_RELAY_PROTOCOL.limits.pairCodeTtlMs;
    const frame: RelayFrame = {
      v: REMOTE_RELAY_PROTOCOL.version,
      id: crypto.randomUUID(),
      kind: 'command',
      type: 'pair.create',
      ts: now,
      enc: null,
      payload: { codeHash: pairCodeHash(code), expiresAt, permissions },
    };
    const res = await this.client!.request(frame, PAIR_REQUEST_TIMEOUT_MS);
    if (!res) return { ok: false, error: '中继没有回应配对请求，请检查连接后重试' };
    const payload = res.payload as { ok?: boolean; error?: string; message?: string; expiresAt?: number };
    if (payload.ok !== true) {
      return { ok: false, error: payload.message || payload.error || '中继拒绝了配对请求' };
    }
    this.pairCode = {
      code,
      relayId: conn.relay.id,
      expiresAt: typeof payload.expiresAt === 'number' ? payload.expiresAt : expiresAt,
      permissions,
    };
    return { ok: true, code, expiresAt: this.pairCode.expiresAt, permissions };
  }

  async revokeClient(clientId: string): Promise<{ ok: true } | { ok: false; error: string }> {
    const id = typeof clientId === 'string' ? clientId.trim() : '';
    if (!id) return { ok: false, error: 'clientId 不能为空' };
    const record = this.store.getClient(id);
    if (!record) return { ok: false, error: '远程端不存在' };
    const conn = this.activeConnectedRelay();
    if (!conn.ok) return { ok: false, error: `${conn.error}（离线时无法同步吊销，请稍后重试）` };
    const frame: RelayFrame = {
      v: REMOTE_RELAY_PROTOCOL.version,
      id: crypto.randomUUID(),
      kind: 'command',
      type: 'client.revoke',
      ts: this.now(),
      enc: null,
      payload: { clientId: id },
    };
    const res = await this.client!.request(frame, CONTROL_REQUEST_TIMEOUT_MS);
    if (!res) return { ok: false, error: '中继没有回应吊销请求，请稍后重试' };
    const payload = res.payload as { ok?: boolean; error?: string; message?: string };
    if (payload.ok === true) {
      this.store.revokeClientLocal(id, this.now());
      return { ok: true };
    }
    if (payload.error === 'not_found') {
      // 中继侧已没有这条记录（可能已吊销/清理）——本地同样标记吊销
      this.store.revokeClientLocal(id, this.now());
      return { ok: true };
    }
    return { ok: false, error: payload.message || payload.error || '中继拒绝了吊销请求' };
  }

  // ── 入站帧处理 ────────────────────────────────────────────────────────────
  private rememberProcessed(key: string, payload: Record<string, unknown>): void {
    this.processed.set(key, payload);
    if (this.processed.size > PROCESSED_CACHE_MAX) {
      const oldest = this.processed.keys().next().value;
      if (oldest !== undefined) this.processed.delete(oldest);
    }
  }

  private async handleCommand(frame: RelayFrame): Promise<Record<string, unknown>> {
    const from = frame.from;
    const key = `${from?.clientId ?? ''}:${frame.id}`;
    const cached = this.processed.get(key);
    if (cached) return cached;
    const running = this.inflight.get(key);
    if (running) return running;

    const task = (async (): Promise<Record<string, unknown>> => {
      const now = this.now();
      const relayId = this.store.getActiveRelay()?.id ?? '';
      let record: RemoteClientRecord | null = from?.clientId ? this.store.getClient(from.clientId) : null;
      if (from?.clientId) {
        if (!record) {
          // 没收到 pair.created（例如 OPC 当时离线）：用中继附带的元数据补登记
          record = this.store.upsertClient({
            clientId: from.clientId,
            relayId,
            name: from.name,
            type: from.type,
            permissions: from.permissions,
            at: now,
          });
        } else {
          this.store.touchClient(from.clientId, now);
        }
      }
      const clientName = record?.name || from?.name || '远程端';
      const clientId = record?.clientId || from?.clientId;
      const permissions: RelayPermissions | null = record
        ? record.permissions
        : from?.permissions
          ? normalizeRelayPermissions(from.permissions)
          : null;

      let payload: Record<string, unknown>;
      if (record?.revokedAt) {
        payload = { ok: false, error: 'unauthorized', message: '该远程端已被吊销' };
        this.store.appendAudit({
          ts: now,
          clientId,
          clientName,
          command: frame.type,
          ok: false,
          summary: '远程端已吊销',
          error: 'unauthorized',
        });
        this.rememberProcessed(key, payload);
        return payload;
      }
      if (permissions && !relayCommandAllowed(permissions, frame.type)) {
        payload = { ok: false, error: 'forbidden_command', message: '当前远程端没有这项权限' };
        this.store.appendAudit({
          ts: now,
          clientId,
          clientName,
          command: frame.type,
          ok: false,
          summary: '权限不足',
          error: 'forbidden_command',
        });
        this.rememberProcessed(key, payload);
        return payload;
      }
      const outcome = await this.executor.execute(frame, {
        clientId,
        clientName,
        clientType: record?.type || from?.type,
        permissions,
      });
      payload = outcome.payload;
      const okFlag = payload.ok !== false;
      this.store.appendAudit({
        ts: now,
        clientId,
        clientName,
        command: frame.type,
        ok: okFlag,
        summary: outcome.audit.summary,
        agentId: outcome.audit.agentId,
        sessionId: outcome.audit.sessionId,
        runId: outcome.audit.runId,
        error: okFlag ? undefined : String(payload.error ?? 'error'),
      });
      this.rememberProcessed(key, payload);
      return payload;
    })();

    this.inflight.set(key, task);
    try {
      return await task;
    } catch (e) {
      const payload = {
        ok: false,
        error: 'internal_error',
        message: `本地处理失败：${(e as Error)?.message ?? String(e)}`,
      };
      this.rememberProcessed(key, payload);
      return payload;
    } finally {
      this.inflight.delete(key);
    }
  }

  private handleEvent(frame: RelayFrame): void {
    const p = frame.payload as Record<string, unknown>;
    const relayId = this.store.getActiveRelay()?.id ?? '';
    if (frame.type === 'pair.created') {
      const clientId = typeof p.clientId === 'string' ? p.clientId : '';
      if (!clientId) return;
      this.store.upsertClient({
        clientId,
        relayId,
        name: typeof p.name === 'string' ? p.name : undefined,
        type: typeof p.type === 'string' ? p.type : undefined,
        permissions: p.permissions,
        at: typeof p.at === 'number' ? p.at : this.now(),
      });
      // 新远程端已配对：清掉当前待用配对码（一次性）
      this.pairCode = null;
      return;
    }
    if (frame.type === 'client.revoked') {
      const clientId = typeof p.clientId === 'string' ? p.clientId : '';
      if (!clientId) return;
      this.store.revokeClientLocal(clientId, typeof p.at === 'number' ? p.at : this.now());
    }
  }

  // ── 状态快照 ──────────────────────────────────────────────────────────────
  snapshot(): RemoteRelaySnapshot {
    const now = this.now();
    const active = this.store.getActiveRelay();
    const configured = Boolean(active);
    const enabled = active?.enabled === true;
    let status: RelayConnectionState;
    let detail = '';
    if (!active) {
      status = 'unconfigured';
      detail = '尚未配置中继：填写你自己的中继地址后保存';
    } else if (!active.enabled) {
      status = 'disabled';
      detail = '远程访问已关闭，不产生任何连接';
    } else {
      const s = this.clientStatus;
      if (s.state === 'connected') {
        status = 'connected';
        detail = s.relayVersion ? `已连接中继 v${s.relayVersion}` : '已连接';
      } else if (s.state === 'connecting') {
        status = 'connecting';
        detail = s.detail || '正在连接中继…';
      } else if (s.state === 'reconnecting') {
        status = 'reconnecting';
        detail = s.detail || '连接已断开，正在重连';
      } else if (s.state === 'error') {
        status = 'error';
        detail = s.detail || '连接出错';
      } else {
        status = 'connecting';
        detail = '等待本地服务就绪';
      }
    }
    const clients = this.store.listClients(active?.id).map(c => ({
      clientId: c.clientId,
      relayId: c.relayId,
      name: c.name,
      type: c.type,
      permissions: { ...c.permissions },
      pairedAt: c.pairedAt,
      lastSeenAt: c.lastSeenAt,
      online: !c.revokedAt && now - c.lastSeenAt <= ONLINE_WINDOW_MS,
      revokedAt: c.revokedAt,
    }));
    const pairCode =
      this.pairCode && this.pairCode.expiresAt > now
        ? {
            code: this.pairCode.code,
            expiresAt: this.pairCode.expiresAt,
            permissions: { ...this.pairCode.permissions },
          }
        : null;
    return {
      enabled,
      configured,
      status,
      detail,
      relay: active
        ? {
            id: active.id,
            name: active.name,
            url: active.url,
            enabled: active.enabled,
            deviceId: active.deviceId,
            publicKey: active.publicKey,
            createdAt: active.createdAt,
            updatedAt: active.updatedAt,
          }
        : null,
      relays: this.store.listRelays().map(r => ({
        id: r.id,
        name: r.name,
        url: r.url,
        enabled: r.enabled,
        active: r.id === active?.id,
        deviceId: r.deviceId,
        createdAt: r.createdAt,
      })),
      activeRelayId: active?.id ?? null,
      clients,
      pairPermissions: this.store.getPairPermissions(),
      pairCode,
      audit: this.store.getAudit(),
      keyProtection: this.store.keyProtectionOf(active),
      encryptionReady: isCredentialEncryptionReady(),
      ...(this.clientStatus.relayVersion ? { relayVersion: this.clientStatus.relayVersion } : {}),
      ...(typeof this.clientStatus.protocolVersion === 'number'
        ? { protocolVersion: this.clientStatus.protocolVersion }
        : {}),
      ...(typeof this.clientStatus.nextRetryAt === 'number' ? { nextRetryAt: this.clientStatus.nextRetryAt } : {}),
      registerHint: active
        ? {
            deviceId: active.deviceId,
            publicKey: active.publicKey,
            relayUrl: active.url,
            command: buildRegisterCommand({
              relayUrl: active.url,
              deviceId: active.deviceId,
              publicKey: active.publicKey,
            }),
          }
        : null,
    };
  }
}

let singleton: RemoteRelayService | null = null;

export function getRemoteRelayService(): RemoteRelayService {
  if (!singleton) singleton = new RemoteRelayService();
  return singleton;
}

/** 启动块调用：拿到真实端口后回填；按配置决定是否连接（未开启零连接） */
export function startRemoteRelay(options: { port: number }): RemoteRelayService {
  const svc = getRemoteRelayService();
  svc.setPort(options.port);
  svc.start();
  return svc;
}

/** 退出清理（shutdown 调用）：断开连接、停止重连 */
export function stopRemoteRelay(): void {
  if (singleton) {
    try {
      singleton.stop();
    } catch {
      /* ignore */
    }
  }
}

/** 仅测试用：重置单例 */
export function resetRemoteRelayServiceForTests(): void {
  if (singleton) {
    try {
      singleton.stop();
    } catch {
      /* ignore */
    }
  }
  singleton = null;
}
