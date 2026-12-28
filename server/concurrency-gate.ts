/**
 * 并发闸门（A244 信号量 → R-02：排队中的一棒必须可取消）。
 *
 * ## 为什么单独抽出来
 *
 * 原先这段信号量内联在 `turn-runner.ts` 里：`waiters: Array<() => void>`，
 * 只认「有人释放名额」，不认 `AbortSignal`。后果（2026-12-28 审计 R-02 核实）：
 * 群聊广播 6 人、并发上限 3 时点停止，前 3 个被取消，后 3 个拿到名额后照样
 * 起进程、跑完整轮、落库 —— 用户以为停了，额度实际还在烧。
 *
 * 抽成零依赖纯模块有两个目的：
 *   1. 闸门自己可以被单元测试逐条打（取消后不再授予、名额计数不越界、监听不泄漏）；
 *   2. `turn-runner.ts` 只负责「拿到名额 → 跑 / 没拿到 → 直接返回 aborted」的接线，
 *      不把并发会计学埋在几百行执行代码里。
 *
 * ## 语义
 *
 * - `acquire(signal)` 返回 `Promise<boolean>`：`true` = 拿到名额（必须配对 `release()`）；
 *   `false` = 已被取消 / 信号已中止（**未占名额，不要 release**）。
 * - `maxConcurrency` 为 `0`/`undefined`/负数 = 不限（工作流路径保持原行为）：
 *   此时 `acquire` 只做「信号是否已中止」判定，不做排队。
 * - 排队期间收到 abort：立刻从队列摘除并 `resolve(false)`，不占名额、不唤醒别人。
 * - `release()` 跳过已取消的等待者；重复/多余 `release()` 不把 `active` 打成负数。
 */
export interface ConcurrencyGate {
  /** 申请名额；被中止时返回 false（未占名额） */
  acquire(signal?: AbortSignal): Promise<boolean>;
  /** 释放名额（必须与成功 acquire 配对） */
  release(): void;
  /** 当前占用名额（诊断/测试用） */
  activeCount(): number;
  /** 当前排队等待数（诊断/测试用，不含已取消的） */
  pendingCount(): number;
}

interface Waiter {
  cancelled: boolean;
  grant: () => void;
}

export function createConcurrencyGate(maxConcurrency: number | undefined): ConcurrencyGate {
  const max = maxConcurrency ?? 0;

  // 不限并发：只回答「信号是否已经中止」，不做排队。
  if (!Number.isFinite(max) || max <= 0) {
    return {
      acquire: async (signal?: AbortSignal) => !signal?.aborted,
      release: () => {},
      activeCount: () => 0,
      pendingCount: () => 0,
    };
  }

  let active = 0;
  const waiters: Waiter[] = [];

  const removeWaiter = (w: Waiter) => {
    const i = waiters.indexOf(w);
    if (i >= 0) waiters.splice(i, 1);
  };

  return {
    acquire(signal?: AbortSignal): Promise<boolean> {
      if (signal?.aborted) return Promise.resolve(false);
      if (active < max) {
        active += 1;
        return Promise.resolve(true);
      }
      return new Promise<boolean>(resolve => {
        const onAbort = () => {
          if (waiter.cancelled) return;
          waiter.cancelled = true;
          removeWaiter(waiter);
          signal?.removeEventListener('abort', onAbort);
          resolve(false);
        };
        const waiter: Waiter = {
          cancelled: false,
          grant: () => {
            signal?.removeEventListener('abort', onAbort);
            resolve(true);
          },
        };
        waiters.push(waiter);
        signal?.addEventListener('abort', onAbort, { once: true });
      });
    },

    release(): void {
      if (active <= 0) return;
      active -= 1;
      // 跳过已取消的等待者（它们已 resolve(false) 且不在队列里，这里是兜底）
      while (waiters.length > 0) {
        const next = waiters.shift()!;
        if (next.cancelled) continue;
        active += 1;
        next.grant();
        return;
      }
    },

    activeCount: () => active,
    pendingCount: () => waiters.length,
  };
}
