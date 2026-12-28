/**
 * R-16：审批等待超时的可选档位（唯一登记处）。
 *
 * 默认 0 = 不限时 —— 与加这个设置之前逐字节一致（等待审批期间空闲计时暂停，
 * 人离开多久都不算 Agent 卡死）。可选 15 / 30 / 60 分钟；到点由 Supervisor
 * 对挂起的审批自动拒绝（reasonCode = timeout）并中止本轮，终态落
 * `failed / permission_timeout`。
 *
 * 只约束「人多久没答复」，与 Agent 执行空闲超时（ENGINE_IDLE_TIMEOUT_MS）
 * 互不混同；SDK / CLI 适配器自带的 5 分钟 PERMISSION_TIMEOUT 保持不动。
 */
export const PERMISSION_WAIT_OPTIONS_MS = [0, 15 * 60_000, 30 * 60_000, 60 * 60_000] as const;

export type PermissionWaitMs = (typeof PERMISSION_WAIT_OPTIONS_MS)[number];

export function isPermissionWaitMs(v: unknown): v is PermissionWaitMs {
  return typeof v === 'number' && (PERMISSION_WAIT_OPTIONS_MS as readonly number[]).includes(v);
}
