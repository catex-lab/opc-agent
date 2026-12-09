/**
 * 重做 P1：引擎唯一的计时入口。
 *
 * server/engine 下**只有本文件**允许出现 setTimeout（verify:engine-skeleton 静态检查）。
 * Supervisor 通过 Clock 注入计时，闸门用假时钟把「60 分钟长任务」「30 分钟后才审批」
 * 压到毫秒级验证。
 */
export interface TimerHandle {
  cancel(): void;
}

export interface Clock {
  now(): number;
  after(ms: number, fn: () => void): TimerHandle;
}

export const realClock: Clock = {
  now: () => Date.now(),
  after(ms, fn) {
    const t = setTimeout(fn, ms);
    // 不因为一个监管计时器吊住进程退出（Electron 主进程常驻，照常触发）
    t.unref?.();
    return { cancel: () => clearTimeout(t) };
  },
};
