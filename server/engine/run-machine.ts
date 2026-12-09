/**
 * 重做 P1：Run 状态机（纯函数）。
 *
 *   queued → starting → running ⇄ awaiting_permission → completed | failed | cancelled
 *   running → starting            （可恢复错误后的重试）
 *   * → interrupted → starting    （应用重启后按原生续接接回）
 *
 * 旧台账 `runs.status`（M01：running | finished | failed | stopped | interrupted）
 * 继续写，保证 sweepInterruptedRuns 等既有逻辑口径不变。
 */
import type { RunState } from './types.js';

const EDGES: Record<RunState, readonly RunState[]> = {
  queued: ['starting', 'cancelled'],
  starting: ['running', 'failed', 'cancelled', 'interrupted'],
  running: ['awaiting_permission', 'starting', 'completed', 'failed', 'cancelled', 'interrupted'],
  awaiting_permission: ['running', 'completed', 'failed', 'cancelled', 'interrupted'],
  interrupted: ['starting', 'failed', 'cancelled'],
  completed: [],
  failed: [],
  cancelled: [],
};

export const ALL_RUN_STATES = Object.keys(EDGES) as RunState[];

export function canTransition(from: RunState, to: RunState): boolean {
  return EDGES[from].includes(to);
}

export function isTerminal(state: RunState): boolean {
  return EDGES[state].length === 0;
}

export type LegacyRunStatus = 'running' | 'finished' | 'failed' | 'stopped' | 'interrupted';

/** 新状态 → M01 台账口径 */
export function legacyStatusOf(state: RunState): LegacyRunStatus {
  switch (state) {
    case 'completed':
      return 'finished';
    case 'failed':
      return 'failed';
    case 'cancelled':
      return 'stopped';
    case 'interrupted':
      return 'interrupted';
    default:
      return 'running';
  }
}
