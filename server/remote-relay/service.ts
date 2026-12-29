/**
 * OPC 远程中继客户端服务（批次 2 + 批次 3 / 多中继并行）。
 *
 * 生命周期（方案 §8.1 / §14.2）：
 *   - 启动时所有 `enabled=true` 的中继各自建立出站 WSS 长连接（互不顶替）；
 *     主中继 `activeRelayId` 只决定登记提示与默认配对目标；
 *   - 关闭开关 → 断开全部连接并停止重连；未配置 / 未开启 → 零连接零监听；
 *   - 不开启任何监听端口（只有出站 WSS）；
 *   - 订阅 RunHub 与审批收口点，把精简事件帧推给所有已连接中继。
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
import { RemoteRelayEventBridge } from './events.js';
import { buildRegisterCommand, generatePairCode, pairCodeHash, validateRelayUrl } from './pairing.js';
import { RemoteRelayStore } from './store.js';
import type {
  PendingPairCode,
  RelayClientStatus,
  RelayConnectionState,
  RemoteRelaySnapshot,
  RemoteClientRecord,
  RelayProfile,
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
  /** 审批答复出口（默认与 A228 共用 engine.respondPermissionAnywhere） */
  respondPermission?: (requestId: string, decision: import('../../shared/permissions.js').PermissionDecision) => string | null;
  /** 审批台账状态（区分「已处理」与「不存在」） */
  permissionRequestStatus?: (requestId: string) => string | null;
  /** 测试注入：替换全局 WebSocket */
  WebSocketImpl?: new (url: string) => WebSocketLike;
  createRelayClient?: (opts: RelayClientOptions) => RelayClient;
  log?: (...args: unknown[]) => void;
}

interface RelayInstance {
  relayId: string;
  url: string;
  deviceId: string;
  client: RelayClient;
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
  private readonly instances = new Map<string, RelayInstance>();
  private readonly statuses = new Map<string, RelayClientStatus>();
  private events: RemoteRelayEventBridge | null = null;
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
      ...(options.respondPermission ? { respondPermission: options.respondPermission } : {}),
      ...(options.permissionRequestStatus ? { permissionRequestStatus: options.permissionRequestStatus } : {}),
    });
  }

  /** 服务端 listen 成功后回填真实端口（打包态 PORT=0，必须用实际端口） */
  setPort(port: number): void {
    this.port = port;
    this.reconcile();
  }

  start(): void {
    this.reconcile();
  }

  /** 关闭：断开全部连接、停事件订阅与重连；不清配置（下次启动按配置恢复） */
  stop(): void {
    this.detachEvents();
    for (const id of [...this.instances.keys()]) this.disconnectOne(id);
    this.statuses.clear();
    this.pairCode = null;
  }

  getStore(): RemoteRelayStore {
    return this.store;
  }

  private log(...args: unknown[]): void {
    (this.opts.log ?? ((...a: unknown[]) => console.log('[RemoteRelay]', ...a)))(...args);
  }

  private disconnectOne(relayId: string): void {
    const inst = this.instances.get(relayId);
    this.instances.delete(relayId);
    this.statuses.set(relayId, { state: 'stopped' });
    if (inst) {
      try {
        inst.client.stop();
      } catch {
        /* ignore */
      }
    }
  }

  private attachEvents(): void {
    if (this.events) return;
    this.events = new RemoteRelayEventBridge({
      publish: frame => this.publishEvent(frame),
      hasApprover: () => this.store.listClients().some(c => c.revokedAt === null && c.permissions.approve),
      baseUrl: () => `http://127.0.0.1:${this.port ?? 0}`,
      token: () => process.env[OPC_LOCAL_TOKEN_ENV] ?? '',
      fetchImpl: this.fetchImpl,
      now: this.now,
      log: (...args: unknown[]) => this.log(...args),
    });
    this.events.start();
  }

  private detachEvents(): void {
    this.events?.stop();
    this.events = null;
  }

  /**
   * 把配置对齐到连接：所有 enabled 的中继各自持有独立 RelayClient；
   * URL / 设备身份变更时重建该条连接，禁用或删除时断开回收。
   */
  private reconcile(): void {
    if (this.port == null) {
      for (const relay of this.store.listRelays()) {
        if (relay.enabled) {
          this.statuses.set(relay.id, { state: 'connecting', detail: '等待本地服务就绪' });
        }
      }
      return;
    }
    this.attachEvents();
    const relays = this.store.listRelays();
    const wanted = new Set(relays.filter(r => r.enabled).map(r => r.id));
    for (const id of [...this.instances.keys()]) {
      if (!wanted.has(id)) this.disconnectOne(id);
    }
    for (const relay of relays) {
      if (!relay.enabled) {
        this.disconnectOne(relay.id);
        continue;
      }
      const existing = this.instances.get(relay.id);
      if (existing && existing.url === relay.url && existing.deviceId === relay.deviceId) continue;
      if (existing) this.disconnectOne(relay.id);
      const key = this.store.readPrivateKey(relay);
      if (!key.ok) {
        const detail =
          key.reason === 'no-key'
            ? '设备私钥已加密，但当前环境缺少系统凭据主密钥，无法解密连接'
            : key.reason === 'missing'
              ? '缺少设备私钥，请删除该中继配置后重新添加'
              : '设备私钥解密失败，请删除该中继配置后重新添加';
        this.statuses.set(relay.id, { state: 'error', detail, errorCode: 'internal_error' });
        continue;
      }
      const clientOpts: RelayClientOptions = {
        url: relay.url,
        deviceId: relay.deviceId,
        publicKey: relay.publicKey,
        privateKeyB64: key.privateKeyB64,
        ...(this.opts.WebSocketImpl ? { WebSocketImpl: this.opts.WebSocketImpl } : {}),
        now: this.now,
        onStatus: status => this.statuses.set(relay.id, status),
        onEvent: frame => this.handleEvent(frame, relay.id),
        onCommand: frame => this.handleCommand(frame, relay.id),
        log: (...args: unknown[]) => this.log(`[${relay.name}]`, ...args),
      };
      const client = this.opts.createRelayClient
        ? this.opts.createRelayClient(clientOpts)
        : new RelayClient(clientOpts);
      this.instances.set(relay.id, { relayId: relay.id, url: relay.url, deviceId: relay.deviceId, client });
      this.statuses.set(relay.id, { state: 'connecting', attempt: 1 });
      client.start();
    }
  }

  /** 推送一条事件帧到所有已连接且权限匹配的中继（§5.3 / §14.2） */
  private publishEvent(frame: RelayFrame): void {
    for (const relay of this.store.listRelays()) {
      if (!relay.enabled) continue;
      const inst = this.instances.get(relay.id);
      if (!inst || !inst.client.isConnected()) continue;
      if (frame.type === 'approval.requested') {
        const hasApprover = this.store
          .listClients(relay.id)
          .some(c => c.revokedAt === null && c.permissions.approve);
        if (!hasApprover) continue;
      }
      inst.client.sendEvent({ ...frame, relayId: relay.id, deviceId: relay.deviceId });
    }
  }

  // ── 配置管理 ──────────────────────────────────────────────────────────────
  createRelay(input: { name?: string; url: string; enabled?: boolean }):
    | { ok: true; relayId: string }
    | { ok: false; error: string } {
    const r = this.store.createRelay(input);
    if (!r.ok) return r;
    this.reconcile();
    return { ok: true, relayId: r.relay.id };
  }

  updateRelay(id: string, patch: { name?: string; url?: string; enabled?: boolean }):
    | { ok: true }
    | { ok: false; error: string; notFound?: boolean } {
    const r = this.store.updateRelay(id, patch);
    if (!r.ok) return r;
    if (patch.url !== undefined || patch.enabled !== undefined) this.reconcile();
    return { ok: true };
  }

  deleteRelay(id: string): { ok: boolean } {
    const ok = this.store.deleteRelay(id);
    if (ok) {
      this.disconnectOne(id);
      this.statuses.delete(id);
      this.reconcile();
    }
    return { ok };
  }

  activateRelay(id: string): { ok: boolean } {
    const active = this.store.setActiveRelay(id);
    if (active) this.reconcile();
    return { ok: active };
  }

  /** 总开关：一次打开 / 关闭全部中继（逐条启停仍可单独用 updateRelay） */
  setAllEnabled(enabled: boolean): { ok: true } | { ok: false; error: string } {
    const relays = this.store.listRelays();
    if (relays.length === 0) return { ok: false, error: '尚未配置中继，请先添加一条中继地址' };
    const changed: string[] = [];
    for (const relay of relays) {
      if (relay.enabled === enabled) continue;
      const r = this.store.updateRelay(relay.id, { enabled });
      if (!r.ok) return { ok: false, error: r.error };
      changed.push(relay.id);
    }
    if (changed.length > 0) this.reconcile();
    return { ok: true };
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
  private connectedRelay(relayId?: string): { ok: true; relay: RelayProfile; inst: RelayInstance } | { ok: false; error: string } {
    const relay = relayId
      ? this.store.getRelay(relayId)
      : (this.store.getActiveRelay() ?? this.store.listRelays().find(r => r.enabled) ?? null);
    if (!relay) return { ok: false, error: '尚未配置中继' };
    if (!relay.enabled) return { ok: false, error: '该中继已关闭，请先打开开关' };
    const inst = this.instances.get(relay.id);
    if (!inst || !inst.client.isConnected()) {
      return { ok: false, error: '中继未连接，无法完成操作，请稍后重试' };
    }
    return { ok: true, relay, inst };
  }

  async createPairCode(relayId?: string): Promise<
    | { ok: true; code: string; expiresAt: number; permissions: RelayPermissions; relayId: string; relayName: string }
    | { ok: false; error: string }
  > {
    const conn = this.connectedRelay(relayId);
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
    const res = await conn.inst.client.request(frame, PAIR_REQUEST_TIMEOUT_MS);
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
    return {
      ok: true,
      code,
      expiresAt: this.pairCode.expiresAt,
      permissions,
      relayId: conn.relay.id,
      relayName: conn.relay.name,
    };
  }

  async revokeClient(clientId: string): Promise<{ ok: true } | { ok: false; error: string }> {
    const id = typeof clientId === 'string' ? clientId.trim() : '';
    if (!id) return { ok: false, error: 'clientId 不能为空' };
    const record = this.store.getClient(id);
    if (!record) return { ok: false, error: '远程端不存在' };
    const conn = this.connectedRelay(record.relayId);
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
    const res = await conn.inst.client.request(frame, CONTROL_REQUEST_TIMEOUT_MS);
    if (!res) return { ok: false, error: '中继没有回应吊销请求，请稍后重试' };
    const payload = res.payload as { ok?: boolean; error?: string; message?: string };
    if (payload.ok === true || payload.error === 'not_found') {
      // not_found：中继侧已没有这条记录（可能已吊销/清理）——本地同样标记吊销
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

  private async handleCommand(frame: RelayFrame, relayId?: string): Promise<Record<string, unknown>> {
    const from = frame.from;
    const effectiveRelayId = relayId ?? this.store.getActiveRelay()?.id ?? '';
    const key = `${effectiveRelayId}:${from?.clientId ?? ''}:${frame.id}`;
    const cached = this.processed.get(key);
    if (cached) return cached;
    const running = this.inflight.get(key);
    if (running) return running;

    const task = (async (): Promise<Record<string, unknown>> => {
      const now = this.now();
      let record: RemoteClientRecord | null = from?.clientId ? this.store.getClient(from.clientId) : null;
      if (from?.clientId) {
        if (!record) {
          // 没收到 pair.created（例如 OPC 当时离线）：用中继附带的元数据补登记
          record = this.store.upsertClient({
            clientId: from.clientId,
            relayId: effectiveRelayId,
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

  private handleEvent(frame: RelayFrame, relayId?: string): void {
    const p = frame.payload as Record<string, unknown>;
    const effectiveRelayId = relayId ?? this.store.getActiveRelay()?.id ?? '';
    if (frame.type === 'pair.created') {
      const clientId = typeof p.clientId === 'string' ? p.clientId : '';
      if (!clientId) return;
      this.store.upsertClient({
        clientId,
        relayId: effectiveRelayId,
        name: typeof p.name === 'string' ? p.name : undefined,
        type: typeof p.type === 'string' ? p.type : undefined,
        permissions: p.permissions,
        at: typeof p.at === 'number' ? p.at : this.now(),
      });
      // 新远程端已配对：清掉当前待用配对码（一次性）
      if (this.pairCode?.relayId === effectiveRelayId) this.pairCode = null;
      return;
    }
    if (frame.type === 'client.revoked') {
      const clientId = typeof p.clientId === 'string' ? p.clientId : '';
      if (!clientId) return;
      this.store.revokeClientLocal(clientId, typeof p.at === 'number' ? p.at : this.now());
    }
  }

  // ── 状态快照 ──────────────────────────────────────────────────────────────
  private connectionStateOf(relay: RelayProfile): RelayConnectionState {
    if (!relay.enabled) return 'disabled';
    const s = this.statuses.get(relay.id);
    if (!s) return 'connecting';
    if (s.state === 'connected') return 'connected';
    if (s.state === 'connecting') return 'connecting';
    if (s.state === 'reconnecting') return 'reconnecting';
    if (s.state === 'error') return 'error';
    return 'connecting';
  }

  private detailOf(relay: RelayProfile): string {
    const s = this.statuses.get(relay.id);
    if (!relay.enabled) return '该中继已关闭';
    if (s?.state === 'connected') return s.relayVersion ? `已连接中继 v${s.relayVersion}` : '已连接';
    if (s?.state === 'connecting' || s?.state === 'reconnecting' || s?.state === 'error') {
      return s.detail || '正在连接中继…';
    }
    return '等待本地服务就绪';
  }

  private aggregate(relays: RelayProfile[]): { status: RelayConnectionState; detail: string } {
    if (relays.length === 0) {
      return { status: 'unconfigured', detail: '尚未配置中继：填写你自己的中继地址后保存' };
    }
    const enabled = relays.filter(r => r.enabled);
    if (enabled.length === 0) {
      return { status: 'disabled', detail: '远程访问已关闭，不产生任何连接' };
    }
    const states = enabled.map(r => this.connectionStateOf(r));
    const connected = states.filter(s => s === 'connected').length;
    const status: RelayConnectionState =
      connected > 0
        ? 'connected'
        : states.includes('connecting')
          ? 'connecting'
          : states.includes('reconnecting')
            ? 'reconnecting'
            : 'error';
    if (enabled.length === 1) {
      return { status, detail: this.detailOf(enabled[0]) };
    }
    if (status === 'connected' && connected < enabled.length) {
      const errs = enabled.filter(r => this.connectionStateOf(r) === 'error').map(r => `${r.name}：${this.detailOf(r)}`);
      return {
        status,
        detail: `${connected}/${enabled.length} 个中继已连接${errs.length ? `；${errs.join('；')}` : ''}`,
      };
    }
    return { status, detail: `${connected}/${enabled.length} 个中继已连接；${this.detailOf(enabled[0])}` };
  }

  snapshot(): RemoteRelaySnapshot {
    const now = this.now();
    const active = this.store.getActiveRelay();
    const relays = this.store.listRelays();
    const aggregated = this.aggregate(relays);
    const clients = this.store.listClients().map(c => ({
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
            ...(this.pairCode.relayId ? { relayId: this.pairCode.relayId } : {}),
            ...(this.pairCode.relayId
              ? { relayName: this.store.getRelay(this.pairCode.relayId)?.name }
              : {}),
          }
        : null;
    const primaryStatus = active ? this.statuses.get(active.id) : undefined;
    const connectedStatus = [...this.statuses.values()].find(s => s.state === 'connected');
    const versionStatus = connectedStatus ?? primaryStatus;
    // 私钥保护如实取最差一档：任一条明文降级就标 plaintext
    const keyProtection: 'encrypted' | 'plaintext' | 'none' = relays.some(
      r => this.store.keyProtectionOf(r) === 'plaintext'
    )
      ? 'plaintext'
      : relays.some(r => this.store.keyProtectionOf(r) === 'encrypted')
        ? 'encrypted'
        : 'none';
    return {
      enabled: relays.some(r => r.enabled),
      configured: relays.length > 0,
      status: aggregated.status,
      detail: aggregated.detail,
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
      relays: relays.map(r => ({
        id: r.id,
        name: r.name,
        url: r.url,
        enabled: r.enabled,
        active: r.id === active?.id,
        status: this.connectionStateOf(r),
        detail: this.detailOf(r),
        ...(this.statuses.get(r.id)?.relayVersion
          ? { relayVersion: this.statuses.get(r.id)!.relayVersion }
          : {}),
        ...(typeof this.statuses.get(r.id)?.protocolVersion === 'number'
          ? { protocolVersion: this.statuses.get(r.id)!.protocolVersion }
          : {}),
        ...(typeof this.statuses.get(r.id)?.nextRetryAt === 'number'
          ? { nextRetryAt: this.statuses.get(r.id)!.nextRetryAt }
          : {}),
        keyProtection: this.store.keyProtectionOf(r),
        deviceId: r.deviceId,
        registerCommand: buildRegisterCommand({
          relayUrl: r.url,
          deviceId: r.deviceId,
          publicKey: r.publicKey,
        }),
        createdAt: r.createdAt,
      })),
      activeRelayId: active?.id ?? null,
      clients,
      pairPermissions: this.store.getPairPermissions(),
      pairCode,
      audit: this.store.getAudit(),
      keyProtection,
      encryptionReady: isCredentialEncryptionReady(),
      ...(versionStatus?.relayVersion ? { relayVersion: versionStatus.relayVersion } : {}),
      ...(typeof versionStatus?.protocolVersion === 'number'
        ? { protocolVersion: versionStatus.protocolVersion }
        : {}),
      ...(typeof versionStatus?.nextRetryAt === 'number' ? { nextRetryAt: versionStatus.nextRetryAt } : {}),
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
