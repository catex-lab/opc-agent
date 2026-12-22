/**
 * 重做 P1：MockPort —— 契约测试与全链路演练用的可编排端口。
 *
 * 也是「端口该长什么样」的最小参照：不设计时器（等待由注入的 sleep 驱动）、
 * 响应 signal、权限请求真等答复、续接令牌经 init 事件上报。
 */
import type { AgentEvent, PermissionDecision } from '../../agents/types.js';
import {
  PortError,
  type AgentPort,
  type OpenContext,
  type PortCapabilities,
  type PortSession,
  type PromptBlock,
} from '../types.js';

export type MockStep =
  | { emit: AgentEvent }
  /** 等待 ms（由注入的 sleep 实现；端口自身不碰计时器） */
  | { wait: number }
  /** 发 permission_request 并等答复；答复后继续 */
  | { permission: string; toolName?: string }
  /** 以错误结束本轮：event = 发 error 事件；throw = 抛 PortError */
  | { fail: string; mode?: 'event' | 'throw'; retryable?: boolean }
  /** 永不产出，直到 signal 中止 */
  | { hang: true };

export interface MockPortOptions {
  agentId?: string;
  caps?: Partial<PortCapabilities>;
  /** 端口声明的启动看门狗（透传给 Supervisor；不设 = 只受空闲窗口约束） */
  startupStallMs?: number;
  /** 固定脚本，或按尝试序号（从 1 起）给脚本——用于模拟「第一次失败、重试成功」 */
  script: MockStep[] | ((attempt: number) => MockStep[]);
  sleep?: (ms: number) => Promise<void>;
  /** open() 抛错（模拟建会话失败）；按尝试序号返回 null = 不抛 */
  openError?: (openNo: number) => PortError | Error | null;
}

const untilAbort = (signal: AbortSignal): Promise<void> =>
  new Promise<void>(resolve => {
    if (signal.aborted) resolve();
    else signal.addEventListener('abort', () => resolve(), { once: true });
  });

export class MockPort implements AgentPort {
  readonly agentId: string;
  readonly startupStallMs?: number;
  private readonly opts: MockPortOptions;

  /** 观测量（闸门断言用） */
  opens = 0;
  sends = 0;
  cancels = 0;
  closes = 0;
  lastOpen: OpenContext | null = null;
  lastInput: PromptBlock[] | null = null;
  readonly replies: Array<{ requestId: string; decision: PermissionDecision }> = [];

  private readonly waiters = new Map<string, () => void>();

  constructor(opts: MockPortOptions) {
    this.opts = opts;
    this.agentId = opts.agentId ?? 'mock';
    if (typeof opts.startupStallMs === 'number') this.startupStallMs = opts.startupStallMs;
  }

  capabilities(): PortCapabilities {
    return {
      loadSession: true,
      images: false,
      resources: false,
      appendSystemPrompt: true,
      approval: 'interactive',
      mcp: false,
      ...(this.opts.caps ?? {}),
    };
  }

  async open(ctx: OpenContext): Promise<PortSession> {
    this.opens += 1;
    this.lastOpen = ctx;
    const err = this.opts.openError?.(this.opens) ?? null;
    if (err) throw err;
    return this.createSession(ctx);
  }

  private createSession(ctx: OpenContext): PortSession {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const port = this;
    let token: string | null = ctx.resumeToken ?? `mock-${ctx.sessionId}`;
    const sleep = this.opts.sleep ?? (() => Promise.resolve());

    async function* send(input: PromptBlock[], signal: AbortSignal): AsyncGenerator<AgentEvent> {
      port.sends += 1;
      port.lastInput = input;
      const attemptNo = port.sends;
      const script = typeof port.opts.script === 'function' ? port.opts.script(attemptNo) : port.opts.script;
      yield { type: 'init', sessionId: ctx.sessionId, resumeToken: token };
      for (const step of script) {
        if (signal.aborted) return;
        if ('emit' in step) {
          yield step.emit;
        } else if ('wait' in step) {
          await Promise.race([sleep(step.wait), untilAbort(signal)]);
        } else if ('permission' in step) {
          const requestId = step.permission;
          const answered = new Promise<void>(resolve => port.waiters.set(requestId, resolve));
          yield {
            type: 'permission_request',
            requestId,
            toolName: step.toolName ?? 'Bash',
            input: {},
          };
          await Promise.race([answered, untilAbort(signal)]);
          port.waiters.delete(requestId);
        } else if ('fail' in step) {
          if (step.mode === 'throw') throw new PortError(step.fail, step.retryable ?? false);
          yield { type: 'error', message: step.fail };
          return;
        } else if ('hang' in step) {
          await untilAbort(signal);
          return;
        }
      }
    }

    return {
      send,
      respondPermission(requestId, decision) {
        const w = port.waiters.get(requestId);
        if (!w) return false;
        port.replies.push({ requestId, decision });
        w();
        return true;
      },
      async cancel() {
        port.cancels += 1;
      },
      resumeToken: () => token,
      async close() {
        port.closes += 1;
        token = token ?? null;
      },
    };
  }
}
