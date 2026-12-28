/**
 * 重做 P2/P3：把一条 run 包成 `AsyncIterable<AgentEvent>`。
 *
 * 为什么需要这层：`routes/chat.ts` 的执行链已经是「拿到事件流 → 投影成 block
 * → 写 SSE」，那段投影/落库/心跳有几百行且与通道无关。换引擎只换**事件源**：
 * 新执行层走 v2 的 Run，其它通道仍走 registry。这样一次改动只碰几行，不会把
 * 已经稳定的投影层再改一遍。
 *
 * 为什么与通道无关：入参只要 `AgentPort`。ACP（P2）与 Codex app-server（P3）
 * 共用同一个包装 —— 多写一份只会让「断开只退订」这条语义分叉。
 *
 * 与旧路径的语义差异（方案 §3-4）：
 *   · 消费方中途停止迭代（客户端断开）**只退订**，run 照常跑完；
 *   · 停不停由 `cancel()`（用户点停止）或 Agent 自己结束决定。
 */
import type { AgentEvent } from '../agents/types.js';
import { isTerminal } from './run-machine.js';
import type { RunService } from './service.js';
import type { SuperviseOptions } from './supervisor.js';
import type { PromptBlock, RunOutcome } from './types.js';

export interface PortRunInput {
  /** 复用聊天侧已经发给前端的 runId —— 两本台账必须是同一个 id，否则重连查不到 */
  runId?: string;
  sessionId: string;
  agentId: string;
  port: import('./types.js').AgentPort;
  open: import('./types.js').OpenContext;
  input: PromptBlock[];
  /** 本次 run 的监管参数（群聊把 idleMs 覆盖透传给 supervisor） */
  options?: SuperviseOptions;
  /** R-21 批 3：DB 投影回落需要的元信息，全部可选 */
  messageId?: string;
  modelEffective?: string;
  source?: string;
  capabilitiesJson?: string;
}

export interface PortRunHandle {
  runId: string;
  /** 事件流：先回放已落库的，再接实时；迭代结束 = 这一轮结束 */
  stream: AsyncIterable<AgentEvent>;
  /** 用户点停止（不是断开） */
  cancel(): void;
  done: Promise<RunOutcome>;
}

export function startPortRun(service: RunService, input: PortRunInput): PortRunHandle {
  const started = service.start({
    ...(input.runId ? { runId: input.runId } : {}),
    sessionId: input.sessionId,
    agentId: input.agentId,
    port: input.port,
    open: input.open,
    input: input.input,
    ...(input.options ? { options: input.options } : {}),
    messageId: input.messageId,
    modelEffective: input.modelEffective,
    source: input.source,
    capabilitiesJson: input.capabilitiesJson,
  });

  async function* events(): AsyncGenerator<AgentEvent> {
    const queue = new EventQueue();
    let sawErrorEvent = false;
    // subscribe 是同步的：它先把库里已有的事件回放给 listener，再接实时。
    // 所以「start 之后、订阅之前」产生的事件不会丢。
    const unsubscribe = service.subscribe(started.runId, 0, msg => {
      if (msg.kind === 'event') {
        if (msg.event.type === 'error') sawErrorEvent = true;
        queue.push(msg.event);
      } else if (isTerminal(msg.state)) {
        // 终态为 failed 且流内尚未收到 error 事件（例如 port.open() 抛错、
        // 空闲超时 idle_timeout、预算超限或零产出结束）时，补推一条 error 事件，
        // 避免上层误判为「正常结束」而静默吞掉报错。
        if (msg.state === 'failed' && !sawErrorEvent) {
          queue.push({ type: 'error', message: msg.message || '执行失败' });
        }
        queue.close();
      }
    });
    try {
      for await (const ev of queue) yield ev;
    } finally {
      // 消费方提前退出（客户端断开 / 上层 break）= 只是「不看了」。
      // 绝不在这里 cancel：任务生命周期与连接无关（方案 §3-4）。
      unsubscribe();
      queue.close();
    }
  }

  return {
    runId: started.runId,
    stream: events(),
    cancel: () => void service.cancel(started.runId),
    done: started.done,
  };
}

/** 极简事件队列（close 之后 push 一律丢弃） */
class EventQueue implements AsyncIterable<AgentEvent> {
  private readonly items: AgentEvent[] = [];
  private waiter: (() => void) | null = null;
  private closed = false;

  push(ev: AgentEvent): void {
    if (this.closed) return;
    this.items.push(ev);
    this.wake();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.wake();
  }

  private wake(): void {
    const w = this.waiter;
    this.waiter = null;
    w?.();
  }

  async *[Symbol.asyncIterator](): AsyncIterator<AgentEvent> {
    for (;;) {
      if (this.items.length) {
        yield this.items.shift()!;
        continue;
      }
      if (this.closed) return;
      await new Promise<void>(resolve => {
        this.waiter = resolve;
      });
    }
  }
}
