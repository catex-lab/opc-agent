import { describe, expect, it } from 'vitest';
import { lineDiff, toolMetaOf, hasFileEdits } from '../../shared/trace';

describe('trace 纯函数', () => {
  it('lineDiff 只数变化区，公共前后缀不算', () => {
    expect(lineDiff('a\nb\nc\n', 'a\nB\nc\n')).toEqual({ added: 1, removed: 1, known: true });
    expect(lineDiff('', 'one\ntwo\n')).toEqual({ added: 3, removed: 0, known: true });
    expect(lineDiff('same\n', 'same\n')).toEqual({ added: 0, removed: 0, known: true });
  });

  it('工具分类按名字 + 入参，不猜语义', () => {
    expect(toolMetaOf('Edit', { file_path: 'src/a.ts' }).category).toBe('edit');
    expect(toolMetaOf('Bash', { command: 'npm test' }).category).toBe('verify');
    expect(toolMetaOf('Read', { file_path: 'src/a.ts' }).category).toBe('read');
  });

  it('hasFileEdits 只认真实块，空数组/null 不算', () => {
    expect(hasFileEdits(undefined)).toBe(false);
    expect(hasFileEdits([])).toBe(false);
    expect(hasFileEdits([{ type: 'tool', name: 'Edit', status: 'done' }])).toBe(true);
  });
});
