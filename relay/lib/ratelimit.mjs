/**
 * 滑动窗口限流（单进程内存态）。方案 §4.4：命令类 60/分钟（按远程端计）。
 */
export class SlidingWindowLimiter {
  constructor({ windowMs, max, now = Date.now }) {
    this.windowMs = windowMs;
    this.max = max;
    this.now = now;
    /** key → 命中时间戳数组（升序） */
    this.hits = new Map();
  }

  /** 记一次命中并判断是否放行：{ allowed, retryAfterMs, remaining } */
  hit(key) {
    const now = this.now();
    const cutoff = now - this.windowMs;
    let arr = this.hits.get(key) ?? [];
    arr = arr.filter(t => t > cutoff);
    if (arr.length >= this.max) {
      this.hits.set(key, arr);
      return { allowed: false, retryAfterMs: Math.max(1, arr[0] + this.windowMs - now), remaining: 0 };
    }
    arr.push(now);
    this.hits.set(key, arr);
    return { allowed: true, retryAfterMs: 0, remaining: this.max - arr.length };
  }

  reset(key) {
    this.hits.delete(key);
  }

  sweep() {
    const cutoff = this.now() - this.windowMs;
    for (const [key, arr] of this.hits) {
      const kept = arr.filter(t => t > cutoff);
      if (kept.length === 0) this.hits.delete(key);
      else this.hits.set(key, kept);
    }
  }
}
