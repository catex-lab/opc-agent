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
/** 每次进程启动自动刷新 CLI 模型目录（缺键 = 开，与「每次启动都是最新清单」一致） */
export const STARTUP_MODEL_CATALOG_REFRESH_DEFAULT = true;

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

/** 策略形状的来源：偏好对象里与之相关的三项（服务端 Prefs / 前端镜像都满足） */
export interface StartupProbePolicySource {
  startupProbeEnabled?: boolean;
  startupProbeMode?: StartupProbeMode;
  startupProbeAgentIds?: string[];
}

export interface StartupProbePolicy {
  enabled: boolean;
  mode: StartupProbeMode;
  agentIds: string[];
}

/**
 * 把偏好收敛成 registry 用的策略 —— 启动块与运行期 PATCH 共用这一个出口。
 *
 * 两处各写一份「enabled !== false / mode ?? 'all' / ids ?? []」迟早分叉：
 * 用户运行期关掉开关后，若只有磁盘更新、registry 内存里还是启动时的旧策略，
 * 当前进程的 `ensureProbedInBackground()` 仍会兜底探测 —— 表现就是「关了没用」。
 * 缺键语义仍固定为「开启 + 全部」。
 */
export function toStartupProbePolicy(src: StartupProbePolicySource): StartupProbePolicy {
  return {
    enabled: src.startupProbeEnabled !== false,
    mode: src.startupProbeMode ?? STARTUP_PROBE_DEFAULT_MODE,
    agentIds: src.startupProbeAgentIds ? [...src.startupProbeAgentIds] : [],
  };
}
