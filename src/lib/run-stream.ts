import { sealOpenBlocks, type Block } from '../../shared/blocks';
import { readSseStream } from './sse-parse';
import { createSilenceWatchdog } from './sse-watchdog';

/**
 * 流式会话引擎（批次 3.3）：单聊与群聊共用的**机制层**。
 *
 * 这里只管「流怎么活着」，不管「事件翻译成哪种气泡」：
 *   · run 表（多 run：群聊多个 Agent 并发；单 run：一对一对话）
 *   · rAF + 120ms 兜底定时器的帧合并（Electron 窗口被遮挡时 rAF 不触发）
 *   · stopped / abort 把手（用户主动停止 ≠ 断线，不能自动接回去）
 *   · after-seq 断线重连（每次重连换一只全新的 AbortController）
 *   · 块级收口 seal（SSE 被掐断后服务端补发的 block_close 到不了）
 *   · 每 attempt 一只静默看门狗（心跳帧也算活跃）
 *
 * 两个 hook 只留领域映射：run_start 里怎么造气泡、block_delta 写到哪个字段、
 * 重连提示挂在哪个消息上。新增第三条流入口时应复用这里，而不是再抄一遍状态机。
 */

export interface RunStreamRun {
  runId: string;
  blocks: Block[];
  streaming: boolean;
}

export interface RunStreamEngine<T extends RunStreamRun> {
  /** 领域层可读的 run 表；runId → 本轮状态 */
  runs: Map<string, T>;
  /** messageId → runId（turn_done 等事件只带 messageId） */
  runByMessage: Map<string, string>;
  addRun: (run: T, messageId?: string) => void;
  handleEvent: (data: any) => void;
  /** 消费一条流；abortTarget 省略时用当前 attempt 的把手 */
  consume: (resp: Response, abortTarget?: AbortController) => Promise<void>;
  consumeWithReconnect: (resp: Response) => Promise<void>;
  /** 单个 run 的续接循环（R-21，由 consumeWithReconnect 并行调用） */
  resumeLoop: (run: T, fatal: unknown[]) => Promise<void>;
  schedule: (runId: string) => void;
  noteSeq: (runId: string, seq: number) => void;
  /** 就地收口某一轮的开块；返回是否真的动过 */
  seal: (run: T) => boolean;
  /** 收口所有轮并立刻提交（停止/错误出口用，不等下一帧） */
  sealAll: () => void;
  drain: () => void;
  dispose: () => void;
  stop: (opts?: { notifyServer?: boolean; drain?: boolean }) => void;
  /** 给首连 fetch 的 signal */
  signal: AbortSignal;
  isStopped: () => boolean;
  /** 本轮是否发生过静默超时（领域层据此显示「正在重连」） */
  isSilentReconnect: () => boolean;
}

export interface RunStreamOptions<T extends RunStreamRun> {
  /** 把一条 run 的当前状态提交到 UI（rAF/兜底定时器到点，或立即收口时调用） */
  flush: (run: T) => void;
  /** 领域事件映射；ctx 就是引擎本体，可 noteSeq/schedule/读写 runs */
  onEvent: (data: any, ctx: RunStreamEngine<T>) => void;
  /** 按 after 游标续接一条 run 的流 */
  resume: (run: T, after: number, signal: AbortSignal) => Promise<Response>;
  /** 用户停止时通知服务端中止子进程；不传表示调用方自己负责 */
  stopRun?: (run: T) => void;
  onSilentReconnect?: () => void;
  onChunk?: () => void;
  /** 续接请求失败时调用；不传则安静跳过（群聊历史行为），单聊用它报错 */
  onResumeNotOk?: (resp: Response) => void;
  /** R-21：某个 run 连续断线达到上限仍无法恢复时上报（默认只收口不打扰） */
  onResumeExhausted?: (run: T, err: unknown) => void;
  /**
   * R-21：重连退避序列（每次重连前等待毫秒）；默认 500/1000/2000/2000/2000，
   * 另受总时长 2 分钟上限约束。测试可注入短序列避免真等。
   */
  reconnectBackoffMs?: readonly number[];
}

const DEFAULT_RECONNECT_BACKOFF_MS = [500, 1000, 2000, 2000, 2000] as const;
const MAX_RECONNECT_TOTAL_MS = 2 * 60 * 1000;
const waitMs = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

export function createRunStream<T extends RunStreamRun>(opts: RunStreamOptions<T>): RunStreamEngine<T> {
  const runs = new Map<string, T>();
  const runByMessage = new Map<string, string>();
  const lastSeq = new Map<string, number>();
  const dirty = new Set<string>();

  /** 本端停止把手；首连 fetch 用它，断了也不能复用（abort 后永久失效） */
  const controller = new AbortController();
  /**
   * R-21：每次续接各自持有一只把手（与 run 一一对应）。
   * 旧实现用单值 `attemptAbort`，一只静默看门狗 abort 会连带掐断其它 run 的流；
   * 现在 stop() 遍历全部 abort，各 run 独立退订/重连。
   */
  const attemptAborts = new Set<AbortController>();
  const newAttempt = (): AbortController => {
    const c = new AbortController();
    attemptAborts.add(c);
    return c;
  };
  let stopped = false;
  let silentReconnect = false;
  let rafId: number | null = null;
  let fallbackTimer: ReturnType<typeof setTimeout> | null = null;

  const commit = () => {
    rafId = null;
    if (fallbackTimer != null) {
      clearTimeout(fallbackTimer);
      fallbackTimer = null;
    }
    for (const id of dirty) {
      const run = runs.get(id);
      if (run) opts.flush(run);
    }
    dirty.clear();
  };

  const engine: RunStreamEngine<T> = {
    runs,
    runByMessage,
    addRun(run, messageId) {
      runs.set(run.runId, run);
      if (messageId) runByMessage.set(messageId, run.runId);
    },
    handleEvent(data) {
      opts.onEvent(data, engine);
    },
    schedule(runId) {
      dirty.add(runId);
      // 两条路谁先到都只提交一次（commit 开头取消另一条）。
      // rAF 省渲染，定时器保证后台窗口也有 120ms 上限。
      if (rafId == null) rafId = requestAnimationFrame(commit);
      if (fallbackTimer == null) fallbackTimer = setTimeout(commit, 120);
    },
    noteSeq(runId, seq) {
      lastSeq.set(runId, seq);
    },
    seal(run) {
      return sealOpenBlocks(run.blocks);
    },
    sealAll() {
      for (const run of runs.values()) {
        if (engine.seal(run)) opts.flush(run);
      }
    },
    drain() {
      for (const run of runs.values()) {
        const sealed = engine.seal(run);
        if (!run.streaming && !sealed) continue;
        run.streaming = false;
        opts.flush(run);
      }
    },
    dispose() {
      if (rafId != null) cancelAnimationFrame(rafId);
      if (fallbackTimer != null) clearTimeout(fallbackTimer);
      rafId = null;
      fallbackTimer = null;
    },
    stop(stopOpts = {}) {
      if (stopped) return;
      stopped = true;
      if (stopOpts.notifyServer !== false) {
        for (const run of runs.values()) {
          if (!run.streaming) continue;
          opts.stopRun?.(run);
        }
      }
      // 重连后的每只 attempt 与首连不是同一只把手，全部要掐
      for (const c of attemptAborts) c.abort();
      controller.abort();
      if (stopOpts.drain !== false) engine.drain();
    },
    signal: controller.signal,
    isStopped: () => stopped,
    isSilentReconnect: () => silentReconnect,

    async consume(resp, abortTarget = controller) {
      const watchdog = createSilenceWatchdog({
        onSilent: () => {
          silentReconnect = true;
          // 只 abort 本次读流，让它落到 consumeWithReconnect 的 catch 走 seq 续接；
          // 绝不在这里置 stopped，那是「用户主动停止」的专属标记。
          abortTarget.abort();
        },
      });
      watchdog.start();
      try {
        await readSseStream(resp, data => engine.handleEvent(data), {
          onChunk: () => {
            watchdog.touch();
            opts.onChunk?.();
          },
        });
      } finally {
        watchdog.stop();
      }
    },

    /**
     * R-21：单个 run 的续接循环。
     * 每只 run 独立持有一只新的 AbortController、独立 `after` 游标与退避计数；
     * 续接流再次断开会继续循环恢复，直到流正常结束、用户停止或达到上限。
     */
    async resumeLoop(run: T, fatal: unknown[]): Promise<void> {
      const backoffs = opts.reconnectBackoffMs ?? DEFAULT_RECONNECT_BACKOFF_MS;
      const startedAt = Date.now();
      const exhaust = (err: unknown): void => {
        // 明确收口：不把「永久转圈」留给用户界面
        if (engine.seal(run)) opts.flush(run);
        run.streaming = false;
        opts.flush(run);
        opts.onResumeExhausted?.(run, err);
      };
      for (let attempt = 0; attempt <= backoffs.length && !stopped && run.streaming; attempt += 1) {
        if (attempt > 0) {
          const wait = backoffs[attempt - 1] ?? backoffs[backoffs.length - 1] ?? 0;
          if (Date.now() - startedAt + wait > MAX_RECONNECT_TOTAL_MS) {
            exhaust(new Error('断线重连超过总时长上限'));
            return;
          }
          await waitMs(wait);
          if (stopped || !run.streaming) return;
        }
        // 读本轮最新的 after（续接补回帧后游标会前进），after=0 也允许续接
        const after = lastSeq.get(run.runId) ?? 0;
        // 旧 signal 一旦 abort 就永久失效，重连必须换新把手（每 run 各自一只）
        const attemptAbort = newAttempt();
        let resumed: Response;
        try {
          resumed = await opts.resume(run, after, attemptAbort.signal);
        } catch (err) {
          if (stopped) return;
          if (attempt === backoffs.length) {
            exhaust(err);
            return;
          }
          continue;
        }
        if (!resumed.ok) {
          try {
            // 单聊用它抛「断线重连失败」；群聊不传则安静跳过（历史行为）
            opts.onResumeNotOk?.(resumed);
          } catch (err) {
            fatal.push(err);
          }
          return;
        }
        try {
          await engine.consume(resumed, attemptAbort);
          // 正常读完 = 服务端回放 + 实时流已收口，本 run 完成
          return;
        } catch (err) {
          if (stopped) return;
          if (attempt === backoffs.length || Date.now() - startedAt > MAX_RECONNECT_TOTAL_MS) {
            exhaust(err);
            return;
          }
        }
      }
    },

    async consumeWithReconnect(resp) {
      try {
        // 首连的 fetch 用的是 controller.signal
        await engine.consume(resp, controller);
      } catch (err) {
        // 用户点停止造成的异常是我们自己发起的，接回去等于「停了还在长字」
        if (stopped) throw err;
        const active = [...runs.values()].filter(r => r.streaming);
        if (active.length === 0) throw err;
        if (silentReconnect) opts.onSilentReconnect?.();
        // 多 run 并行续接：一个 run 的流阻塞/失败不再拖住其它 run
        const fatal: unknown[] = [];
        await Promise.allSettled(active.map(run => engine.resumeLoop(run, fatal)));
        // 保留单聊 onResumeNotOk 抛错向上传播的语义
        if (fatal.length > 0) throw fatal[0];
      }
    },
  };

  return engine;
}
