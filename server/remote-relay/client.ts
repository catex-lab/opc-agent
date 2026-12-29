/**
 * OPC ↔ 中继 WSS 长连接（方案 §5.1 / §8.1）。
 *
 * 用 Node 22+ / Electron 44 内置的全局 `WebSocket`（主仓库零新增依赖；
 * 批次 1 已实测 `ELECTRON_RUN_AS_NODE=1` 下 Node 24.21 可用）。
 *
 * 职责：
 *   - 出站连 `ws(s)://<中继>/opc`，首帧 `opc.hello`（Ed25519 签名）完成认证；
 *   - 心跳 25s（中继也发 ping；本端发 ping 并在 2.5× 心跳内无任何帧时判定死链）；
 *   - 断线指数退避重连：1s 起步 ×2，上限 60s，带 ±20% 抖动；
 *   - 收到 `command` 帧 → 交给上层执行器 → 回 `response` 帧（`replyTo`）；
 *   - 收到 `event` 帧（`pair.created` / `client.revoked`）→ 交给上层；
 *   - 不监听任何端口（纯出站连接）。
 */
import crypto from 'node:crypto';
import {
  REMOTE_RELAY_PROTOCOL,
  validateRelayFrame,
  type RelayFrame,
} from '../../shared/remote-relay.js';
import { describeRelayError, signOpcHello } from './pairing.js';
import type { RelayClientStatus } from './types.js';

export interface WebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: string, listener: (ev: unknown) => void): void;
}

export interface RelayClientOptions {
  /** 归一化后的中继 WS 地址（`wss://host`）——连接时自动拼 `/opc` */
  url: string;
  deviceId: string;
  publicKey: string;
  privateKeyB64: string;
  WebSocketImpl?: new (url: string) => WebSocketLike;
  now?: () => number;
  randomUUID?: () => string;
  randomBytes?: (n: number) => Buffer;
  heartbeatIntervalMs?: number;
  helloTimeoutMs?: number;
  minBackoffMs?: number;
  maxBackoffMs?: number;
  jitter?: (delayMs: number) => number;
  onStatus?: (status: RelayClientStatus) => void;
  onEvent?: (frame: RelayFrame) => void;
  onCommand?: (frame: RelayFrame) => Promise<Record<string, unknown>>;
  log?: (...args: unknown[]) => void;
}

const OPEN = 1;

function defaultJitter(delay: number): number {
  // ±20% 抖动：避免多个 OPC 同时掉线后同一毫秒重连
  return Math.round(delay * (0.8 + Math.random() * 0.4));
}

export class RelayClient {
  private readonly opts: RelayClientOptions;
  private readonly now: () => number;
  private readonly uuid: () => string;
  private readonly randomBytes: (n: number) => Buffer;
  private readonly heartbeatIntervalMs: number;
  private readonly helloTimeoutMs: number;
  private readonly minBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly jitter: (delayMs: number) => number;
  private readonly wsUrl: string;

  private ws: WebSocketLike | null = null;
  private generation = 0;
  private started = false;
  private stopped = false;
  private authed = false;
  private attempt = 0;
  private helloId: string | null = null;
  private helloReceived = false;
  private helloTimeout: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private lastMessageAt = 0;
  private lastDetail = '';
  private pending = new Map<string, { resolve: (frame: RelayFrame | null) => void; timer: ReturnType<typeof setTimeout> }>();

  constructor(options: RelayClientOptions) {
    this.opts = options;
    this.now = options.now ?? Date.now;
    this.uuid = options.randomUUID ?? (() => crypto.randomUUID());
    this.randomBytes = options.randomBytes ?? (n => crypto.randomBytes(n));
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? REMOTE_RELAY_PROTOCOL.limits.heartbeatIntervalMs;
    this.helloTimeoutMs = options.helloTimeoutMs ?? REMOTE_RELAY_PROTOCOL.limits.helloTimeoutMs;
    this.minBackoffMs = options.minBackoffMs ?? 1000;
    this.maxBackoffMs = options.maxBackoffMs ?? 60_000;
    this.jitter = options.jitter ?? defaultJitter;
    // 中继端点固定在 /opc（部署在反代根路径）
    this.wsUrl = `${options.url.replace(/\/+$/, '')}/opc`;
  }

  isConnected(): boolean {
    return Boolean(this.ws && this.authed && this.ws.readyState === OPEN);
  }

  isStarted(): boolean {
    return this.started && !this.stopped;
  }

  /** 当前退避尝试次数（诊断/测试用） */
  attemptCount(): number {
    return this.attempt;
  }

  private log(...args: unknown[]): void {
    this.opts.log?.(...args);
  }

  private emitStatus(status: RelayClientStatus): void {
    try {
      this.opts.onStatus?.(status);
    } catch {
      /* 状态回调异常不影响连接 */
    }
  }

  private newWs(): WebSocketLike {
    const Ctor = this.opts.WebSocketImpl ?? (globalThis as unknown as { WebSocket?: new (u: string) => WebSocketLike }).WebSocket;
    if (!Ctor) throw new Error('当前运行环境没有内置 WebSocket（需要 Node 22+ / Electron 44+）');
    return new Ctor(this.wsUrl);
  }

  start(): void {
    if (this.started && !this.stopped) return;
    this.started = true;
    this.stopped = false;
    this.attempt = 0;
    this.lastDetail = '';
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    this.clearTimers();
    this.rejectPending();
    const ws = this.ws;
    this.ws = null;
    this.authed = false;
    this.helloId = null;
    if (ws) {
      try {
        ws.close(1000, 'client stopped');
      } catch {
        /* ignore */
      }
    }
    this.emitStatus({ state: 'stopped' });
  }

  private clearTimers(): void {
    if (this.helloTimeout) {
      clearTimeout(this.helloTimeout);
      this.helloTimeout = null;
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private rejectPending(): void {
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.resolve(null);
    }
    this.pending.clear();
  }

  private sendFrame(frame: RelayFrame): boolean {
    const ws = this.ws;
    if (!ws || ws.readyState !== OPEN) return false;
    try {
      ws.send(JSON.stringify(frame));
      return true;
    } catch (e) {
      this.log('发送帧失败:', (e as Error)?.message);
      return false;
    }
  }

  /**
   * 发一条控制命令并等待 `replyTo` 对应的响应帧。
   * 超时 / 连接断开返回 null（调用方给出人话错误）。
   */
  request(frame: RelayFrame, timeoutMs: number): Promise<RelayFrame | null> {
    if (!this.isConnected()) return Promise.resolve(null);
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        this.pending.delete(frame.id);
        resolve(null);
      }, timeoutMs);
      if (typeof (timer as { unref?: () => void }).unref === 'function') {
        (timer as unknown as { unref: () => void }).unref();
      }
      this.pending.set(frame.id, { resolve, timer });
      if (!this.sendFrame(frame)) {
        clearTimeout(timer);
        this.pending.delete(frame.id);
        resolve(null);
      }
    });
  }

  /**
   * 向中继推送一条事件帧（方案 §5.3）。
   * 未认证/已断开时静默丢弃，绝不缓存或重发——远程端离线时只保留最近状态快照。
   */
  sendEvent(frame: RelayFrame): boolean {
    if (!this.isConnected()) return false;
    return this.sendFrame(frame);
  }

  private connect(): void {
    if (this.stopped) return;
    this.clearTimers();
    this.attempt += 1;
    const gen = ++this.generation;
    this.emitStatus({
      state: this.attempt <= 1 ? 'connecting' : 'reconnecting',
      attempt: this.attempt,
      ...(this.lastDetail ? { detail: this.lastDetail } : {}),
    });

    let ws: WebSocketLike;
    try {
      ws = this.newWs();
    } catch (e) {
      this.scheduleReconnect(`无法建立连接：${(e as Error)?.message ?? String(e)}`);
      return;
    }
    this.ws = ws;
    this.authed = false;
    this.helloReceived = false;
    this.lastMessageAt = this.now();

    ws.addEventListener('open', () => {
      if (gen !== this.generation) return;
      this.lastMessageAt = this.now();
      try {
        this.sendHello();
      } catch (e) {
        this.failConnection(gen, `握手失败：${(e as Error)?.message ?? String(e)}`, 'internal_error');
      }
    });

    ws.addEventListener('message', (rawEv: unknown) => {
      if (gen !== this.generation) return;
      this.lastMessageAt = this.now();
      const data = (rawEv as { data?: unknown })?.data;
      const text = typeof data === 'string' ? data : data != null ? String(data) : '';
      if (!text) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        return;
      }
      const checked = validateRelayFrame(parsed);
      if (!checked.ok) {
        if (checked.error === 'unsupported_version') {
          this.lastDetail = describeRelayError('unsupported_version');
          this.failConnection(gen, this.lastDetail, 'unsupported_version');
        }
        return;
      }
      this.handleFrame(gen, checked.frame);
    });

    ws.addEventListener('close', (ev: unknown) => {
      if (gen !== this.generation) return;
      this.onSocketClosed(ev);
    });

    ws.addEventListener('error', () => {
      if (gen !== this.generation) return;
      // close 事件随后会到；这里只记原因
      if (!this.lastDetail) this.lastDetail = '无法连接中继服务器（网络错误或地址不可达）';
    });
  }

  private sendHello(): void {
    const ts = this.now();
    const nonce = this.randomBytes(16).toString('hex');
    const sig = signOpcHello(this.opts.privateKeyB64, { deviceId: this.opts.deviceId, ts, nonce });
    const id = this.uuid();
    this.helloId = id;
    const frame: RelayFrame = {
      v: REMOTE_RELAY_PROTOCOL.version,
      id,
      kind: 'command',
      type: 'opc.hello',
      ts,
      enc: null,
      payload: {
        deviceId: this.opts.deviceId,
        publicKey: this.opts.publicKey,
        ts,
        nonce,
        sig,
      },
    };
    if (!this.sendFrame(frame)) {
      throw new Error('无法发送握手帧');
    }
    this.helloTimeout = setTimeout(() => {
      if (this.helloReceived) return;
      this.failConnection(this.generation, '握手超时（10 秒内中继没有回应）', 'opc_timeout');
    }, this.helloTimeoutMs);
    if (typeof (this.helloTimeout as { unref?: () => void }).unref === 'function') {
      (this.helloTimeout as unknown as { unref: () => void }).unref();
    }
  }

  private handleFrame(gen: number, frame: RelayFrame): void {
    if (gen !== this.generation) return;
    switch (frame.kind) {
      case 'ping': {
        this.sendFrame({
          v: REMOTE_RELAY_PROTOCOL.version,
          id: frame.id,
          kind: 'pong',
          type: 'pong',
          ts: this.now(),
          enc: null,
          payload: { ts: this.now() },
        });
        return;
      }
      case 'pong':
        return;
      case 'response': {
        if (frame.replyTo && this.helloId && frame.replyTo === this.helloId) {
          this.handleHelloResponse(gen, frame);
          return;
        }
        if (frame.replyTo) {
          const p = this.pending.get(frame.replyTo);
          if (p) {
            clearTimeout(p.timer);
            this.pending.delete(frame.replyTo);
            p.resolve(frame);
          }
        }
        return;
      }
      case 'event': {
        try {
          this.opts.onEvent?.(frame);
        } catch (e) {
          this.log('事件处理异常:', (e as Error)?.message);
        }
        return;
      }
      case 'command': {
        void this.handleIncomingCommand(gen, frame);
        return;
      }
      default:
        return;
    }
  }

  private handleHelloResponse(gen: number, frame: RelayFrame): void {
    if (gen !== this.generation) return;
    this.helloReceived = true;
    if (this.helloTimeout) {
      clearTimeout(this.helloTimeout);
      this.helloTimeout = null;
    }
    const payload = frame.payload as {
      ok?: boolean;
      error?: string;
      message?: string;
      protocolVersion?: number;
      relayVersion?: string;
    };
    if (payload.ok === true) {
      this.authed = true;
      this.attempt = 0;
      this.lastDetail = '';
      this.emitStatus({
        state: 'connected',
        relayVersion: payload.relayVersion,
        protocolVersion: payload.protocolVersion,
        ...(payload.relayVersion ? { detail: `中继 v${payload.relayVersion}` } : {}),
      });
      this.startHeartbeat(gen);
      return;
    }
    const code = typeof payload.error === 'string' ? payload.error : 'internal_error';
    const detail = describeRelayError(code, payload.message);
    this.failConnection(gen, detail, code);
  }

  private async handleIncomingCommand(gen: number, frame: RelayFrame): Promise<void> {
    let payload: Record<string, unknown>;
    try {
      payload = (await this.opts.onCommand?.(frame)) ?? {
        ok: false,
        error: 'internal_error',
        message: '没有配置命令执行器',
      };
    } catch (e) {
      payload = { ok: false, error: 'internal_error', message: `本地执行失败：${(e as Error)?.message ?? String(e)}` };
    }
    if (gen !== this.generation) return;
    this.sendFrame({
      v: REMOTE_RELAY_PROTOCOL.version,
      id: this.uuid(),
      kind: 'response',
      type: frame.type,
      ts: this.now(),
      enc: null,
      replyTo: frame.id,
      payload,
    });
  }

  private startHeartbeat(gen: number): void {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = setInterval(() => {
      if (gen !== this.generation) return;
      const elapsed = this.now() - this.lastMessageAt;
      if (elapsed > this.heartbeatIntervalMs * 2.5) {
        this.failConnection(gen, '心跳超时（长时间没有收到中继数据）', 'opc_timeout');
        return;
      }
      this.sendFrame({
        v: REMOTE_RELAY_PROTOCOL.version,
        id: this.uuid(),
        kind: 'ping',
        type: 'ping',
        ts: this.now(),
        enc: null,
        payload: {},
      });
    }, this.heartbeatIntervalMs);
    if (typeof (this.heartbeatTimer as { unref?: () => void }).unref === 'function') {
      (this.heartbeatTimer as unknown as { unref: () => void }).unref();
    }
  }

  /** 认证失败 / 心跳超时 / 握手超时：主动断开并进入退避重连 */
  private failConnection(gen: number, detail: string, errorCode?: string): void {
    if (gen !== this.generation) return;
    this.lastDetail = detail;
    this.authed = false;
    this.emitStatus({ state: 'error', detail, errorCode, attempt: this.attempt });
    const ws = this.ws;
    // 使当前连接的回调全部失效（避免 close 再排一次重连）
    this.generation += 1;
    if (ws) {
      try {
        ws.close(4401, 'handshake failed');
      } catch {
        /* ignore */
      }
    }
    this.ws = null;
    this.clearTimers();
    this.rejectPending();
    this.scheduleReconnect(detail, Boolean(errorCode));
  }

  private onSocketClosed(ev: unknown): void {
    const wasAuthed = this.authed;
    this.authed = false;
    this.ws = null;
    this.clearTimers();
    this.rejectPending();
    if (this.stopped) return;
    const detail = wasAuthed
      ? '连接已断开，正在重连'
      : this.lastDetail || '无法连接中继服务器（连接被关闭）';
    if (!wasAuthed && this.lastDetail && this.lastDetail !== '连接已断开，正在重连') {
      this.scheduleReconnect(detail, true);
    } else {
      this.scheduleReconnect(detail, false);
    }
    void ev;
  }

  private scheduleReconnect(detail: string, isError = false): void {
    if (this.stopped) return;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    const exp = Math.min(this.maxBackoffMs, this.minBackoffMs * 2 ** Math.max(0, this.attempt - 1));
    const delay = Math.max(0, this.jitter(exp));
    const nextRetryAt = this.now() + delay;
    this.emitStatus({
      state: isError ? 'error' : 'reconnecting',
      detail,
      attempt: this.attempt,
      nextRetryAt,
    });
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
    if (typeof (this.reconnectTimer as { unref?: () => void }).unref === 'function') {
      (this.reconnectTimer as unknown as { unref: () => void }).unref();
    }
  }
}
