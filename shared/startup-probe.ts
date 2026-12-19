/**
 * 启动探测偏好 —— 服务端校验与前端设置页共用的唯一一份枚举。
 *
 * 缺键语义固定为「开启 + 全部」，也就是加这个功能之前的启动行为：
 * 老用户的 preferences.json 一个字都不改，表现逐字节一致。
 */
export type StartupProbeMode = 'all' | 'selected';

export function isStartupProbeMode(value: unknown): value is StartupProbeMode {
  return value === 'all' || value === 'selected';
}

export const STARTUP_PROBE_DEFAULT_ENABLED = true;
export const STARTUP_PROBE_DEFAULT_MODE: StartupProbeMode = 'all';

/** 名单上限：防止手改 preferences.json 时塞进一个几万项的数组拖慢启动 */
export const MAX_STARTUP_PROBE_AGENTS = 64;
export const MAX_STARTUP_PROBE_AGENT_ID_LEN = 200;

/** Agent id 必须是去空白的非空字符串；不做 trim 静默纠正 */
export function isStartupProbeAgentId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_STARTUP_PROBE_AGENT_ID_LEN &&
    value === value.trim()
  );
}
