/**
 * RunHub / 审批事件 → 精简事件帧（方案 §5.3 / §8.1，批次 3）。
 *
 * 边界（与 `mcp-exit.ts` 同一条纪律）：
 *   - 只订阅 RunHub 实时增量与唯一审批收口点 `permissionMeta`；
 *   - **不转发 SSE 原帧**（原帧含内部事件、本地路径、完整正文与凭据线索）；
 *   - 进度只给一行摘要：截断 200 字、抹掉常见本机路径、按 run 节流；
 *   - `approval.requested` 只含 requestId / 工具名 / 输入摘要，不含完整工具参数；
 *   - 远程端离线时事件帧直接丢弃，不排队（中继只保留事件环，重连先对齐名册）。
 */
import crypto from 'node:crypto';
import {
  REMOTE_RELAY_PROTOCOL,
  type RelayEventType,
  type RelayFrame,
} from '../../shared/remote-relay.js';
import type { RunEvent } from '../../shared/blocks.js';
import { OPC_TOKEN_HEADER } from '../../shared/harness-protocol.js';
import { runHub } from '../run-hub.js';
import { addPendingPermissionListener, type PendingPermissionMeta } from '../agents/permissionMeta.js';
import { redactRelayText } from './commands.js';

const MAX_PROGRESS_CHARS = 200;
const PROGRESS_THROTTLE_MS = 1200;
const AGENT_REFRESH_DEBOUNCE_MS = 300;
const MAX_TRACKED_RUNS = 500;

interface TrackedRun {
  runId: string;
  sessionId: string;
  agentId: string;
  startedAt: number;
  lastProgressAt: number;
  lastProgress: string;
  error?: string;
}

export interface RelayEventBridgeOptions {
  /** 事件帧出口（service 注入：按权限推给已连接的中继） */
  publish: (frame: RelayFrame) => void;
  /** 是否存在任何有审批权限的活跃远程端（没有就不外发审批请求） */
  hasApprover: () => boolean;
  baseUrl?: () => string;
  token?: () => string;
  fetchImpl?: typeof fetch;
  now?: () => number;
  randomUUID?: () => string;
  progressIntervalMs?: number;
  agentRefreshDebounceMs?: number;
  log?: (...args: unknown[]) => void;
}

export class RemoteRelayEventBridge {
  private readonly opts: RelayEventBridgeOptions;
  private readonly now: () => number;
  private readonly uuid: () => string;
  private readonly progressIntervalMs: number;
  private readonly agentRefreshDebounceMs: number;
  private readonly runs = new Map<string, TrackedRun>();
  private lastAgentStatuses: Map<string, string> | null = null;
  private unsubscribeRun: (() => void) | null = null;
  private unsubscribeApproval: (() => void) | null = null;
  private agentTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: RelayEventBridgeOptions) {
    this.opts = options;
    this.now = options.now ?? Date.now;
    this.uuid = options.randomUUID ?? (() => crypto.randomUUID());
    this.progressIntervalMs = options.progressIntervalMs ?? PROGRESS_THROTTLE_MS;
    this.agentRefreshDebounceMs = options.agentRefreshDebounceMs ?? AGENT_REFRESH_DEBOUNCE_MS;
  }

  start(): void {
    if (this.unsubscribeRun) return;
    this.unsubscribeRun = runHub.subscribeAll(ev => this.onRunEvent(ev));
    this.unsubscribeApproval = addPendingPermissionListener(meta => this.onApprovalRequested(meta));
    void this.refreshAgentStatuses();
  }

  stop(): void {
    this.unsubscribeRun?.();
    this.unsubscribeRun = null;
    this.unsubscribeApproval?.();
    this.unsubscribeApproval = null;
    if (this.agentTimer) {
      clearTimeout(this.agentTimer);
      this.agentTimer = null;
    }
    this.runs.clear();
    this.lastAgentStatuses = null;
  }

  isStarted(): boolean {
    return this.unsubscribeRun !== null;
  }

  private log(...args: unknown[]): void {
    this.opts.log?.(...args);
  }

  private emit(type: RelayEventType, payload: Record<string, unknown>): void {
    const frame: RelayFrame = {
      v: REMOTE_RELAY_PROTOCOL.version,
      id: this.uuid(),
      kind: 'event',
      type,
      ts: this.now(),
      enc: null,
      payload,
    };
    try {
      this.opts.publish(frame);
    } catch (e) {
      this.log('事件帧推送失败:', (e as Error)?.message);
    }
  }

  private track(runId: string): TrackedRun | null {
    const found = this.runs.get(runId);
    if (found) return found;
    if (this.runs.size >= MAX_TRACKED_RUNS) {
      const oldest = this.runs.keys().next().value;
      if (oldest !== undefined) this.runs.delete(oldest);
    }
    return null;
  }

  private onRunEvent(ev: RunEvent): void {
    if (ev.type === 'run_start') {
      const tracked: TrackedRun = {
        runId: ev.runId,
        sessionId: ev.sessionId,
        agentId: ev.agentId,
        startedAt: this.now(),
        lastProgressAt: 0,
        lastProgress: '',
      };
      this.runs.set(ev.runId, tracked);
      this.emit('run.started', {
        runId: ev.runId,
        sessionId: ev.sessionId,
        agentId: ev.agentId,
        startedAt: tracked.startedAt,
      });
      this.scheduleAgentRefresh();
      return;
    }
    if (ev.type === 'block_delta' && ev.channel === 'text') {
      const run = this.track(ev.runId);
      if (!run) return;
      const line = ev.delta.trim().split('\n').filter(Boolean).pop() ?? '';
      if (!line) return;
      const now = this.now();
      if (now - run.lastProgressAt < this.progressIntervalMs) return;
      const progress = redactRelayText(line, MAX_PROGRESS_CHARS);
      if (!progress || progress === run.lastProgress) return;
      run.lastProgressAt = now;
      run.lastProgress = progress;
      this.emit('run.progress', {
        runId: run.runId,
        sessionId: run.sessionId,
        agentId: run.agentId,
        status: 'running',
        elapsedMs: Math.max(0, now - run.startedAt),
        progress,
      });
      return;
    }
    if (ev.type === 'error' && ev.scope === 'run') {
      const run = this.track(ev.runId);
      if (run) run.error = redactRelayText(ev.message, MAX_PROGRESS_CHARS);
      return;
    }
    if (ev.type === 'run_end') {
      const run = this.track(ev.runId) ?? {
        runId: ev.runId,
        sessionId: '',
        agentId: '',
        startedAt: this.now(),
        lastProgressAt: 0,
        lastProgress: '',
      };
      this.runs.delete(ev.runId);
      const error = ev.status === 'error' ? (run.error || '运行失败') : undefined;
      this.emit('run.finished', {
        runId: ev.runId,
        sessionId: run.sessionId,
        agentId: run.agentId,
        status: ev.status,
        ...(typeof ev.durationMs === 'number' ? { durationMs: ev.durationMs } : {}),
        ...(error ? { error } : {}),
      });
      this.scheduleAgentRefresh();
    }
  }

  /** 审批请求（唯一收口点 permissionMeta；与 A228 通知并列，互不顶替） */
  notifyApprovalRequested(meta: PendingPermissionMeta): void {
    this.onApprovalRequested(meta);
  }

  private onApprovalRequested(meta: PendingPermissionMeta): void {
    if (!this.opts.hasApprover()) return;
    this.emit('approval.requested', {
      requestId: meta.requestId,
      agentId: meta.agentId,
      sessionId: meta.sessionId,
      toolName: meta.toolName,
      inputSummary: redactRelayText(meta.inputSummary ?? '', MAX_PROGRESS_CHARS),
    });
  }

  private scheduleAgentRefresh(): void {
    if (this.agentTimer) clearTimeout(this.agentTimer);
    this.agentTimer = setTimeout(() => {
      this.agentTimer = null;
      void this.refreshAgentStatuses();
    }, this.agentRefreshDebounceMs);
    if (typeof (this.agentTimer as { unref?: () => void }).unref === 'function') {
      (this.agentTimer as unknown as { unref: () => void }).unref();
    }
  }

  /** 拉取本地名册并把状态变化翻成 agent.status（首次全量，之后只发变化项） */
  async refreshAgentStatuses(): Promise<void> {
    const baseUrl = this.opts.baseUrl?.() ?? 'http://127.0.0.1:0';
    const token = this.opts.token?.() ?? '';
    const fetchImpl = this.opts.fetchImpl ?? fetch;
    try {
      const res = await fetchImpl(`${baseUrl}/api/agents`, {
        headers: token ? { [OPC_TOKEN_HEADER]: token } : {},
      });
      if (!res.ok) return;
      const data = (await res.json().catch(() => null)) as { agents?: unknown } | null;
      if (!Array.isArray(data?.agents)) return;
      const busyIds = new Set(runHub.activeRuns().map(r => r.agentId).filter(Boolean));
      const current = new Map<string, string>();
      for (const raw of data.agents) {
        if (!raw || typeof raw !== 'object') continue;
        const a = raw as Record<string, unknown>;
        if (typeof a.id !== 'string' || !a.id) continue;
        const statusObj = a.status && typeof a.status === 'object' ? (a.status as Record<string, unknown>) : {};
        const availability = typeof statusObj.availability === 'string' ? statusObj.availability : 'unknown';
        const status = busyIds.has(a.id)
          ? 'busy'
          : availability === 'ready'
            ? 'online'
            : availability === 'needs-auth'
              ? 'needs_login'
              : 'offline';
        current.set(a.id, status);
      }
      const first = this.lastAgentStatuses === null;
      const prev = this.lastAgentStatuses ?? new Map<string, string>();
      this.lastAgentStatuses = current;
      for (const [agentId, status] of current) {
        if (first || prev.get(agentId) !== status) {
          this.emit('agent.status', { agentId, status });
        }
      }
      for (const agentId of prev.keys()) {
        if (!current.has(agentId)) {
          this.emit('agent.status', { agentId, status: 'offline' });
        }
      }
    } catch {
      /* 事件旁路失败不影响本地功能 */
    }
  }
}
