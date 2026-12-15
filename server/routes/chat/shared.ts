/**
 * chat 路由各域共用的纯函数（从 chat.ts 原样迁出）。
 */

/**
 * P5：请求体里的可选时长预算（定时任务用）。只有正整数毫秒才生效；
 * 老客户端不带、带垃圾值都当「无上限」——上限由用户开启（方案 §3-2），
 * 不因为一个坏字段就把整轮对话变成 400。
 */
export function parseBudgetMs(raw: unknown): number | undefined {
  return typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? raw : undefined;
}
