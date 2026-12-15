import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// projector 的传递依赖会打开 SQLite；先把数据目录指到临时目录，绝不碰真实 data/
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opc-vitest-projector-'));
process.env.OPC_DATA_DIR = tmpDir;
const { RunProjector, summarizePermissionInput } = await import('../../server/agents/projector');

const meta = {
  runId: 'run-1',
  sessionId: 's-1',
  messageId: 'm-1',
  agentId: 'agent-1',
};

describe('RunProjector 纯投影', () => {
  it('init 只发一次 run_start，后续 init 只更新来源', () => {
    const p = new RunProjector(meta);
    const first = p.push({ type: 'init' });
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({ type: 'run_start', runId: 'run-1' });
    const second = p.push({ type: 'init', source: 'cli' });
    expect(second).toEqual([]);
    expect(p.lastSeq).toBe(1);
  });

  it('文本增量合入同一个块，seq 严格递增', () => {
    const p = new RunProjector(meta);
    p.push({ type: 'init' });
    const a = p.push({ type: 'text', content: '你' });
    const b = p.push({ type: 'text', content: '好' });
    expect(a.length + b.length).toBeGreaterThan(0);
    expect(p.blockList.some(block => block.type === 'text' && 'text' in block && String((block as any).text).includes('你好'))).toBe(true);
    const seqs = [...a, ...b].map(e => e.seq);
    expect(seqs).toEqual([...seqs].sort((x, y) => x - y));
    expect(Math.min(...seqs)).toBeGreaterThan(1);
  });

  it('fullMessage 重复下发会被吞掉（断线重连重放不能双份正文）', () => {
    const p = new RunProjector(meta);
    p.push({ type: 'init' });
    expect(p.push({ type: 'text', content: '整段', fullMessage: true }).length).toBeGreaterThan(0);
    expect(p.push({ type: 'text', content: '整段', fullMessage: true })).toEqual([]);
  });

  it('工具块只认第一次 id，重复上报不新增块', () => {
    const p = new RunProjector(meta);
    p.push({ type: 'init' });
    p.push({ type: 'tool', id: 'tc-1', name: 'Bash', input: { command: 'ls' } });
    const before = p.blockList.length;
    p.push({ type: 'tool', id: 'tc-1', name: 'Bash', input: { command: 'ls' } });
    expect(p.blockList.length).toBe(before);
  });

  it('权限输入摘要压成一行并隐去敏感内容', () => {
    expect(summarizePermissionInput(undefined)).toBe('');
    expect(summarizePermissionInput({ command: 'npm   test' })).toBe('{"command":"npm test"}');
    expect(summarizePermissionInput({ key: 'sk-abcdefghijklmnopqrstuvwxyz' })).toContain('含敏感内容'); // secret-scan:ignore 固定夹具，不是真实 Key
    const long = 'x'.repeat(300);
    const out = summarizePermissionInput(long);
    expect(out.length).toBeLessThanOrEqual(202);
    expect(out.endsWith('…')).toBe(true);
  });
});
