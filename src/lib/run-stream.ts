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
}

export function createRunStream<T extends RunStreamRun>(opts: RunStreamOptions<T>): RunStreamEngine<T> {
  const runs = new Map<string, T>();
  const runByMessage = new Map<string, string>();
  const lastSeq = new Map<string, number>();
  const dirty = new Set<string>();

  /** 本端停止把手；首连 fetch 用它，断了也不能复用（abort 后永久失效） */
  const controller = new AbortController();
  let attemptAbort: AbortController = controller;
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
      // 重连后的 attempt 与首连不是同一只把手，两个都要掐
      attemptAbort.abort();
      controller.abort();
      if (stopOpts.drain !== false) engine.drain();
    },
    signal: controller.signal,
    isStopped: () => stopped,
    isSilentReconnect: () => silentReconnect,

    async consume(resp, abortTarget = attemptAbort) {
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

    async consumeWithReconnect(resp) {
      try {
        await engine.consume(resp, attemptAbort);
      } catch (err) {
        // 用户点停止造成的异常是我们自己发起的，接回去等于「停了还在长字」
        if (stopped) throw err;
        const active = [...runs.values()].filter(r => r.streaming);
        if (active.length === 0) throw err;
        if (silentReconnect) opts.onSilentReconnect?.();
        for (const run of active) {
          if (stopped) throw err;
          const after = lastSeq.get(run.runId) ?? 0;
          if (after <= 0) continue;
          // 旧 signal 一旦 abort 就永久失效，重连必须换新把手
          attemptAbort = new AbortController();
          const resumed = await opts.resume(run, after, attemptAbort.signal);
          if (!resumed.ok) {
            opts.onResumeNotOk?.(resumed);
            continue;
          }
          await engine.consume(resumed, attemptAbort);
        }
      }
    },
  };

  return engine;
}
