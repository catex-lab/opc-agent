import { useEffect, useState } from 'react';

/**
 * 每秒滴答一次的「当前时间」。
 *
 * 只给「运行中 · 时长」这类活数字用：`active` 为 false 时不挂定时器，
 * 没人在跑就一个定时器都不留。返回毫秒时间戳，由调用方减 startedAt。
 */
export function useTicker(active: boolean, intervalMs = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [active, intervalMs]);
  return now;
}
