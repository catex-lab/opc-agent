import { describe, expect, it } from 'vitest';
import {
  cronIntervalWarning,
  cronNextRun,
  cronPreview,
  MAX_FIRES_PER_DAY,
  parseCron,
} from '../../server/cron';

describe('cron 解析与触发语义', () => {
  it('接受 5 段并解析步进/列表/区间', () => {
    const parsed = parseCron('*/15 9-17 * * 1-5');
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.fields.minute).toEqual([0, 15, 30, 45]);
    expect(parsed.fields.hour).toEqual([9, 10, 11, 12, 13, 14, 15, 16, 17]);
    expect(parsed.fields.dow).toEqual([1, 2, 3, 4, 5]);
  });

  it('拒绝空表达式、段数错误与越界值', () => {
    expect(parseCron('').ok).toBe(false);
    expect(parseCron('* * * *').ok).toBe(false);
    expect(parseCron('* * * * * *').ok).toBe(false);
    expect(parseCron('60 * * * *').ok).toBe(false);
    expect(parseCron('* 24 * * *').ok).toBe(false);
  });

  it('把每天触发超过上限的高频表达式判为拒绝（真实调用 Agent 会烧额度）', () => {
    expect(MAX_FIRES_PER_DAY).toBe(6);
    expect(cronIntervalWarning('* * * * *')).toContain('每天最多');
    expect(cronIntervalWarning('0 9 * * *')).toBeNull();
    // 表达式不合法时不在这一层重复报错（parseCron 已经给了用户可读信息）
    expect(cronIntervalWarning('not a cron')).toBeNull();
  });

  it('nextRun 永远严格晚于 from，且分钟对齐', () => {
    const from = new Date('2026-12-15T10:07:42');
    const next = cronNextRun('30 12 * * *', from);
    expect(next).not.toBeNull();
    expect(next!.getHours()).toBe(12);
    expect(next!.getMinutes()).toBe(30);
    expect(next!.getSeconds()).toBe(0);
    expect(next!.getTime()).toBeGreaterThan(from.getTime());
  });

  it('不可能的日期（2 月 30 日）返回 null，预览按次数给但不伪造', () => {
    expect(cronNextRun('0 9 30 2 *', new Date('2026-12-15T10:00:00'))).toBeNull();
    const all = cronPreview('0 */6 * * *', 3, new Date('2026-12-15T10:00:00'));
    expect(all).toHaveLength(3);
    for (let i = 1; i < all.length; i++) {
      expect(all[i].getTime()).toBeGreaterThan(all[i - 1].getTime());
    }
  });
});
