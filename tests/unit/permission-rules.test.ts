import { describe, expect, it } from 'vitest';
import { BUILTIN_NOTE, sanitizeRules } from '../../server/permission-rules';

describe('permission-rules 校验', () => {
  it('坏行丢弃而不是整批拒绝', () => {
    expect(sanitizeRules(null)).toEqual([]);
    expect(sanitizeRules('not-array')).toEqual([]);
    const rules = sanitizeRules([
      null,
      42,
      { tool: '' },
      { tool: 'Bash', decision: 'maybe' },
      { tool: 'Bash', decision: 'deny', match: '  rm -rf  ', note: ' 危险 ' },
    ]);
    expect(rules).toEqual([{ tool: 'Bash', decision: 'deny', match: 'rm -rf', note: '危险' }]);
  });

  it('只允许 deny/allow 两种决策，且最多 50 条', () => {
    expect(sanitizeRules([{ tool: 'Edit', decision: 'allow' }])).toEqual([
      { tool: 'Edit', decision: 'allow' },
    ]);
    const many = Array.from({ length: 60 }, (_, i) => ({ tool: `T${i}`, decision: 'deny' }));
    expect(sanitizeRules(many)).toHaveLength(50);
  });

  it('内建说明如实声明「自定义只能追加」', () => {
    expect(BUILTIN_NOTE).toContain('不接受自定义');
    expect(BUILTIN_NOTE).toContain('追加');
  });
});
