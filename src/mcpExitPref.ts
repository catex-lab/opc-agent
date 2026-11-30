/**
 * C6：外部委派（localhost MCP 出口）开关偏好。
 *
 * 默认关：出口能让本机其它进程把任务交给 Agent，不默认开。
 * 沿用全局偏好链路（bootPref 首帧注入 > localStorage 镜像 > 默认），
 * 与 cdpPref 同款：localStorage 是镜像，不许删。
 */
import { bootPref, pushPrefs } from './prefs';

const STORAGE_KEY = 'opc.mcpExitEnabled';

export function readMcpExitEnabled(): boolean {
  const injected = bootPref('mcpExitEnabled');
  if (typeof injected === 'boolean') return injected;
  try {
    const saved = window.localStorage.getItem(STORAGE_KEY);
    if (saved === '1') return true;
    if (saved === '0') return false;
  } catch {
    /* 隐私模式 / 存储被禁：用默认值 */
  }
  return false;
}

export function saveMcpExitEnabled(enabled: boolean): boolean {
  try {
    window.localStorage.setItem(STORAGE_KEY, enabled ? '1' : '0');
  } catch {
    /* 同 readMcpExitEnabled */
  }
  pushPrefs({ mcpExitEnabled: enabled });
  return enabled;
}
