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

export type RunListener = (msg: RunMessage) => void;

export interface StartRunInput {
  sessionId: string;
  agentId: string;
  port: AgentPort;
  open: OpenContext;
  input: PromptBlock[];
  options?: SuperviseOptions;
  runId?: string;
}

interface LiveRun {
  run: SupervisedRun;
  listeners: Set<RunListener>;
}

export class RunService {
  private readonly store: RunStore;
  private readonly defaults: SuperviseOptions;
  private readonly live = new Map<string, LiveRun>();

  constructor(store: RunStore, defaults: SuperviseOptions = {}) {
    this.store = store;
    this.defaults = defaults;
  }

  start(input: StartRunInput): { runId: string; done: Promise<RunOutcome> } {
    const runId = input.runId ?? randomUUID();
    this.store.create(runId, input.sessionId, input.agentId);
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
          fan({ kind: 'event', runId, seq, event });
        },
        onResumeToken: token => this.store.setResumeToken(runId, token),
      },
      { ...this.defaults, ...(input.options ?? {}) }
    );

    this.live.set(runId, { run, listeners });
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
    for (const e of this.store.eventsAfter(runId, afterSeq)) {
      listener({ kind: 'event', runId, seq: e.seq, event: e.event });
    }
    const fresh = this.store.get(runId) ?? row;
    listener({
      kind: 'state',
      runId,
      state: fresh.state,
      attempt: fresh.attempts,
      ...(fresh.errorClass ? { errorClass: fresh.errorClass } : {}),
      ...(fresh.errorMessage ? { message: fresh.errorMessage } : {}),
    });
    const live = this.live.get(runId);
    if (!live || isTerminal(fresh.state)) return () => {};
    live.listeners.add(listener);
    return () => {
      live.listeners.delete(listener);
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

  get(runId: string): RunRow | null {
    return this.store.get(runId);
  }

  isLive(runId: string): boolean {
    return this.live.has(runId);
  }

  listenerCount(runId: string): number {
    return this.live.get(runId)?.listeners.size ?? 0;
  }
}
