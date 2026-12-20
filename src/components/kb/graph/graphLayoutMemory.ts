/**
 * 知识库关系图谱布局记忆（P2）。
 *
 * 按「范围 + 索引版本」缓存节点位置与用户拖过的固定节点。
 * 只读 localStorage；版本变化时键值不同，旧缓存自然失效，不做迁移。
 */

export interface LayoutPoint {
  x: number;
  y: number;
}

export interface LayoutMemory {
  positions: Record<string, LayoutPoint>;
  pinned: string[];
}

const KEY_PREFIX = 'opc.kb.graph.layout.';
const MAX_NODES = 400;

function storageOrNull(): Storage | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage;
  } catch {
    return null;
  }
}

function isFinitePoint(value: unknown): value is LayoutPoint {
  if (!value || typeof value !== 'object') return false;
  const point = value as Record<string, unknown>;
  return typeof point.x === 'number' && Number.isFinite(point.x) &&
    typeof point.y === 'number' && Number.isFinite(point.y);
}

export function readLayoutMemory(key: string, storage?: Storage | null): LayoutMemory {
  const store = storage === undefined ? storageOrNull() : storage;
  if (!store || !key) return { positions: {}, pinned: [] };
  try {
    const raw = store.getItem(`${KEY_PREFIX}${key}`);
    if (!raw) return { positions: {}, pinned: [] };
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const positions: Record<string, LayoutPoint> = {};
    for (const [id, point] of Object.entries(parsed.positions ?? {})) {
      if (isFinitePoint(point)) positions[id] = { x: point.x, y: point.y };
    }
    const pinned = Array.isArray(parsed.pinned)
      ? parsed.pinned.filter((id): id is string => typeof id === 'string' && id in positions)
      : [];
    return { positions, pinned: pinned.slice(0, MAX_NODES) };
  } catch {
    return { positions: {}, pinned: [] };
  }
}

export function writeLayoutMemory(
  key: string,
  memory: LayoutMemory,
  storage?: Storage | null
): void {
  const store = storage === undefined ? storageOrNull() : storage;
  if (!store || !key) return;
  const positions: Record<string, LayoutPoint> = {};
  for (const [id, point] of Object.entries(memory.positions)) {
    if (!isFinitePoint(point)) continue;
    if (Object.keys(positions).length >= MAX_NODES) break;
    positions[id] = { x: point.x, y: point.y };
  }
  const pinned = memory.pinned.filter(id => id in positions).slice(0, MAX_NODES);
  try {
    store.setItem(`${KEY_PREFIX}${key}`, JSON.stringify({ positions, pinned }));
  } catch {
    /* 隐私模式 / 配额不足时静默降级为不记忆，不影响图谱本身 */
  }
}

export function clearLayoutMemory(key: string, storage?: Storage | null): void {
  const store = storage === undefined ? storageOrNull() : storage;
  if (!store || !key) return;
  try {
    store.removeItem(`${KEY_PREFIX}${key}`);
  } catch {
    /* 同上 */
  }
}
