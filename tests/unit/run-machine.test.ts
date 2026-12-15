import { describe, expect, it } from 'vitest';
import {
  ALL_RUN_STATES,
  canTransition,
  isTerminal,
  legacyStatusOf,
} from '../../server/engine/run-machine';

describe('run-machine 状态边', () => {
  it('终态不能再转移，非终态至少有一条出边', () => {
    const terminals = ALL_RUN_STATES.filter(isTerminal);
    expect(terminals.sort()).toEqual(['cancelled', 'completed', 'failed']);
    for (const state of ALL_RUN_STATES.filter(s => !isTerminal(s))) {
      const next = ALL_RUN_STATES.filter(to => canTransition(state, to));
      expect(next.length, `${state} 至少有一条出边`).toBeGreaterThan(0);
    }
  });

  it('允许主链路与中断后恢复', () => {
    expect(canTransition('queued', 'starting')).toBe(true);
    expect(canTransition('starting', 'running')).toBe(true);
    expect(canTransition('running', 'awaiting_permission')).toBe(true);
    expect(canTransition('awaiting_permission', 'running')).toBe(true);
    expect(canTransition('running', 'completed')).toBe(true);
    expect(canTransition('interrupted', 'starting')).toBe(true);
  });

  it('拒绝跳过与终态复活（假绿最常见的状态漂移）', () => {
    expect(canTransition('queued', 'completed')).toBe(false);
    expect(canTransition('queued', 'running')).toBe(false);
    expect(canTransition('completed', 'running')).toBe(false);
    expect(canTransition('failed', 'starting')).toBe(false);
    expect(canTransition('cancelled', 'interrupted')).toBe(false);
  });

  it('新状态到 M01 旧台账口径一一对应', () => {
    expect(legacyStatusOf('queued')).toBe('running');
    expect(legacyStatusOf('running')).toBe('running');
    expect(legacyStatusOf('completed')).toBe('finished');
    expect(legacyStatusOf('failed')).toBe('failed');
    expect(legacyStatusOf('cancelled')).toBe('stopped');
    expect(legacyStatusOf('interrupted')).toBe('interrupted');
  });
});
