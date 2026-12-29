/**
 * 启动探测偏好的前端读写口。
 *
 * 与 cdpPref / mcpExitPref 同款：首帧注入是事实来源，localStorage 只是
 * 镜像（`npm run dev` 与既有闸门都读它），服务端 `/api/preferences` 才是
 * 「下次启动还认不认得」的落点。三份必须写同一组键，分叉就会表现成
 * 「界面切了、重启后又回去了」。
 */
import {
  isStartupProbeAgentId,
  isStartupProbeMode,
  MAX_STARTUP_PROBE_AGENTS,
  STARTUP_MODEL_CATALOG_REFRESH_DEFAULT,
  STARTUP_PROBE_DEFAULT_ENABLED,
  STARTUP_PROBE_DEFAULT_MODE,
  type StartupProbeMode,
} from '../shared/startup-probe';
import { bootPref, pushPrefs } from './prefs';

const KEY_ENABLED = 'opc.startupProbeEnabled';
const KEY_MODEL_CATALOG_REFRESH = 'opc.startupModelCatalogRefresh';
const KEY_MODE = 'opc.startupProbeMode';
const KEY_IDS = 'opc.startupProbeAgentIds';

export interface StartupProbePref {
  enabled: boolean;
  mode: StartupProbeMode;
  agentIds: string[];
}

function localGet(key: string): string | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function localSet(key: string, value: string): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(key, value);
  } catch {
    /* 隐私模式 / 存储被禁：服务端偏好仍是事实来源 */
  }
}

function readEnabled(): boolean {
  const injected = bootPref('startupProbeEnabled');
  if (typeof injected === 'boolean') return injected;
  const saved = localGet(KEY_ENABLED);
  if (saved === '1') return true;
  if (saved === '0') return false;
  return STARTUP_PROBE_DEFAULT_ENABLED;
}

/** 启动自动刷新 CLI 模型目录：注入 > localStorage 镜像 > 默认 true */
export function readStartupModelCatalogRefresh(): boolean {
  const injected = bootPref('startupModelCatalogRefresh');
  if (typeof injected === 'boolean') return injected;
  const saved = localGet(KEY_MODEL_CATALOG_REFRESH);
  if (saved === '1') return true;
  if (saved === '0') return false;
  return STARTUP_MODEL_CATALOG_REFRESH_DEFAULT;
}

export function saveStartupModelCatalogRefresh(enabled: boolean): void {
  localSet(KEY_MODEL_CATALOG_REFRESH, enabled ? '1' : '0');
  pushPrefs({ startupModelCatalogRefresh: enabled });
}

function readMode(): StartupProbeMode {
  const injected = bootPref('startupProbeMode');
  if (isStartupProbeMode(injected)) return injected;
  const saved = localGet(KEY_MODE);
  if (isStartupProbeMode(saved)) return saved;
  return STARTUP_PROBE_DEFAULT_MODE;
}

function readAgentIds(): string[] {
  const injected = bootPref('startupProbeAgentIds');
  if (Array.isArray(injected) && injected.every(isStartupProbeAgentId)) {
    return [...injected];
  }
  const saved = localGet(KEY_IDS);
  if (saved) {
    try {
      const parsed: unknown = JSON.parse(saved);
      if (
        Array.isArray(parsed) &&
        parsed.length <= MAX_STARTUP_PROBE_AGENTS &&
        parsed.every(isStartupProbeAgentId)
      ) {
        return [...parsed];
      }
    } catch {
      /* 手改坏的镜像直接当没设过 */
    }
  }
  return [];
}

export function readStartupProbePref(): StartupProbePref {
  return { enabled: readEnabled(), mode: readMode(), agentIds: readAgentIds() };
}

/**
 * 保存一份完整偏好。
 *
 * selected 且名单为空时**不落盘**：服务端也会 400 拒掉这种组合，与其让
 * 用户下一次刷新看到「明明选了却没存上」，不如界面上明确提示还差一步。
 */
export function saveStartupProbePref(next: StartupProbePref): StartupProbePref {
  if (next.mode === 'selected' && next.agentIds.length === 0) return next;
  const prev = readStartupProbePref();
  const patch: Parameters<typeof pushPrefs>[0] = {};
  if (prev.enabled !== next.enabled) patch.startupProbeEnabled = next.enabled;
  if (prev.mode !== next.mode) patch.startupProbeMode = next.mode;
  if (
    prev.agentIds.length !== next.agentIds.length ||
    prev.agentIds.some((id, i) => id !== next.agentIds[i])
  ) {
    patch.startupProbeAgentIds = next.agentIds;
  }
  localSet(KEY_ENABLED, next.enabled ? '1' : '0');
  localSet(KEY_MODE, next.mode);
  localSet(KEY_IDS, JSON.stringify(next.agentIds));
  if (Object.keys(patch).length) pushPrefs(patch);
  return next;
}
