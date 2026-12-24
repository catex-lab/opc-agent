/**
 * 紧凑耗时格式（后台运行会话用）：`m:ss`，满一小时起 `h:mm:ss`。
 *
 * 与执行轨迹的「47 分 42 秒」不是同一场景：会话行宽度只有几十像素，
 * 要的是能一眼扫过的短数字，所以用冒号形式、不带单位。
 */
export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const ss = String(s).padStart(2, '0');
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${ss}`;
  return `${m}:${ss}`;
}
