/**
 * 重做 P1：RunService —— Run 的生命周期**与界面连接无关**（方案 §3-4 / §4.1）。
 *
 *   · start() 落库后交给 Supervisor 跑；之后谁订阅、谁断开，都不影响这一轮。
 *   · subscribe(after) 先从库回放 seq > after 的事件，再接实时流；退订**从不**中止 run。
 *   · 只有 cancel()（用户点停止）或 Agent 自己结束会让 run 进入终态。
 */
import { randomUUID } from 'node:crypto';
import type { AgentEvent, PermissionDecision } from '../agents/types.js';
import { isTerminal } from './run-machine.js';
import type { RunRow, RunStore } from './run-store.js';
import { supervise, type StateDetail, type SupervisedRun, type SuperviseOptions } from './supervisor.js';
import type { AgentPort, OpenContext, PromptBlock, RunOutcome, RunState } from './types.js';

export type RunMessage =
  | { kind: 'event'; runId: string; seq: number; event: AgentEvent }
  | {
      kind: 'state';
      runId: string;
      state: RunState;
      attempt?: number;
      errorClass?: string;
      message?: string;
      retry?: StateDetail['retry'];
    };

/** 监听器返回 `false` 表示「写失败/已关闭」：service 会停止派发并自退订 */
export type RunListener = (msg: RunMessage) => void | boolean;

export interface StartRunInput {
  sessionId: string;
  agentId: string;
  port: AgentPort;
  open: OpenContext;
  input: PromptBlock[];
  options?: SuperviseOptions;
  runId?: string;
  /** R-21 批 3：DB 投影回落需要的元信息，全部可选（老夹具零影响） */
  messageId?: string;
  modelEffective?: string;
  source?: string;
  capabilitiesJson?: string;
}

interface LiveRun {
  run: SupervisedRun;
  listeners: Set<RunListener>;
  /** 权限答复只带 requestId，路由要靠它回一句「是哪个 Agent 认领的」 */
  agentId: string;
}

export class RunService {
  private readonly store: RunStore;
  /** 全局默认监管参数；传函数时每次 start 现取（偏好热更新无需重启） */
  private readonly defaults: SuperviseOptions | (() => SuperviseOptions);
  private readonly live = new Map<string, LiveRun>();

  constructor(store: RunStore, defaults: SuperviseOptions | (() => SuperviseOptions) = {}) {
    this.store = store;
    this.defaults = defaults;
  }

  start(input: StartRunInput): { runId: string; done: Promise<RunOutcome> } {
    const runId = input.runId ?? randomUUID();
    this.store.create(runId, input.sessionId, input.agentId, new Date(), {
      messageId: input.messageId,
      modelEffective: input.modelEffective,
      source: input.source,
      capabilitiesJson: input.capabilitiesJson,
    });
    const listeners = new Set<RunListener>();
    const fan = (msg: RunMessage): void => {
      for (const l of [...listeners]) {
        try {
          l(msg);
        } catch (err) {
          // 单个订阅者写失败（客户端已断开）不能影响 run 与其他订阅者
          console.warn('[Engine] 订阅者回调失败:', (err as Error)?.message);
        }
      }
    };

    const defaults = typeof this.defaults === 'function' ? this.defaults() : this.defaults;
    const run = supervise(
      input.port,
      input.open,
      input.input,
      {
        onState: (state, d) => {
          this.store.setState(runId, state, {
            attempts: d.attempt,
            ...(d.errorClass ? { errorClass: d.errorClass } : {}),
            ...(d.message ? { errorMessage: d.message } : {}),
          });
          fan({
            kind: 'state',
            runId,
            state,
            attempt: d.attempt,
            ...(d.errorClass ? { errorClass: d.errorClass } : {}),
            ...(d.message ? { message: d.message } : {}),
            ...(d.retry ? { retry: d.retry } : {}),
          });
        },
        onEvent: event => {
          const seq = this.store.appendEvent(runId, event);
          // R-19：审批请求一到达就记入台账（pending），重启对账时据此把仍挂起的
          // 请求置为 interrupted —— 不留「日志里有过、台账查不到」的孤儿审批
          if (event.type === 'permission_request') {
            this.store.recordPermissionRequest({
              requestId: event.requestId,
              runId,
              sessionId: input.sessionId,
              agentId: input.agentId,
              toolName: event.toolName,
            });
          }
          fan({ kind: 'event', runId, seq, event });
        },
        // R-19：答复/超时/收尾三种收口路径都落到台账；落库失败不影响审批主链
        onPermissionResolved: (requestId, decision) => {
          const status =
            decision.behavior === 'allow'
              ? 'approved'
              : decision.reasonCode === 'timeout'
                ? 'expired'
                : decision.reasonCode === 'cancelled'
                  ? 'interrupted'
                  : 'denied';
          this.store.resolvePermissionRequest(requestId, status);
        },
        onResumeToken: token => this.store.setResumeToken(runId, token),
      },
      { ...defaults, ...(input.options ?? {}) }
    );

    this.live.set(runId, { run, listeners, agentId: input.agentId });
    const done = run.done.then(outcome => {
      this.live.delete(runId);
      listeners.clear();
      return outcome;
    });
    return { runId, done };
  }

  /**
   * 订阅：同步回放库里 seq > afterSeq 的事件与当前状态，然后接实时流。
   * 返回退订函数；退订只是「不再看」，run 照常跑完。
   */
  subscribe(runId: string, afterSeq: number, listener: RunListener): () => void {
    const row = this.store.get(runId);
    if (!row) throw new Error(`run 不存在: ${runId}`);
    let lastSentSeq = Math.max(0, Math.floor(afterSeq) || 0);
    let closed = false;
    let wrapped: RunListener | null = null;
    const live = this.live.get(runId);
    const detach = (): void => {
      if (live && wrapped) live.listeners.delete(wrapped);
    };
    const deliver = (msg: RunMessage): boolean => {
      if (closed) return false;
      if (msg.kind === 'event') {
        // 回放与实时流可能各送来一次同一个 seq：按 seq 去重，保证恰好一次、按序
        if (msg.seq <= lastSentSeq) return true;
        lastSentSeq = msg.seq;
      }
      let keep = true;
      try {
        keep = listener(msg) !== false;
      } catch (err) {
        // 单个订阅者写失败（客户端已断开）不能影响 run 与其他订阅者
        console.warn('[Engine] 订阅者回调失败:', (err as Error)?.message);
        keep = false;
      }
      if (!keep) {
        closed = true;
        detach();
        return false;
      }
      return true;
    };

    // 先挂载、再回放：即便将来回放或派发变异步，注册前产生的事件也会进入回放，
    // 或经实时流到达后被 seq 去重 —— 「读完库、还没挂监听」的空窗不再存在。
    if (live) {
      wrapped = (msg: RunMessage): void => {
        deliver(msg);
      };
      live.listeners.add(wrapped);
    }

    for (const e of this.store.eventsAfter(runId, lastSentSeq)) {
      if (!deliver({ kind: 'event', runId, seq: e.seq, event: e.event })) break;
    }
    if (!closed) {
      const fresh = this.store.get(runId) ?? row;
      deliver({
        kind: 'state',
        runId,
        state: fresh.state,
        attempt: fresh.attempts,
        ...(fresh.errorClass ? { errorClass: fresh.errorClass } : {}),
        ...(fresh.errorMessage ? { message: fresh.errorMessage } : {}),
      });
      if (!closed && (!live || isTerminal(fresh.state))) {
        // 终态（或 run 已不在内存里）：发完回放与终态 state 就收口，不留死订阅
        closed = true;
        detach();
      }
    }
    return () => {
      closed = true;
      detach();
    };
  }

  cancel(runId: string): boolean {
    const live = this.live.get(runId);
    if (!live) return false;
    live.run.cancel();
    return true;
  }

  respondPermission(runId: string, requestId: string, decision: PermissionDecision): boolean {
    return this.live.get(runId)?.run.respondPermission(requestId, decision) ?? false;
  }

  /**
   * 按 requestId 找活的 run 并答复，返回命中的 agentId（没命中 = null）。
   *
   * 为什么需要它：`POST /api/permission-response` 只知道 requestId —— 权限请求
   * 可能是任何通道发来的，路由没有 runId。旧路径靠 registry 全局扫，v2 路径
   * 用这个方法扫活着的 run，两边接口形状一致，路由只需按顺序试。
   */
  respondPermissionAnywhere(requestId: string, decision: PermissionDecision): string | null {
    for (const [, live] of this.live) {
      if (live.run.respondPermission(requestId, decision)) return live.agentId;
    }
    return null;
  }

  get(runId: string): RunRow | null {
    return this.store.get(runId);
  }

  /** R-17/R-19：供启动对账（recovery.ts）与旧审批路由查台账，共用同一个 RunStore */
  getStore(): RunStore {
    return this.store;
  }

  /** R-19：按 requestId 查审批台账（判断「已处理 / 已因重启失效」） */
  getPermissionRequest(requestId: string) {
    return this.store.getPermissionRequest(requestId);
  }

  isLive(runId: string): boolean {
    return this.live.has(runId);
  }

  listenerCount(runId: string): number {
    return this.live.get(runId)?.listeners.size ?? 0;
  }
}
