import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Block } from '../../shared/blocks';
import { createRunStream, type RunStreamRun } from '../../src/lib/run-stream';

interface TestRun extends RunStreamRun {
  messageId: string;
}

/** 只需 body.getReader() 的假响应；fail=true 时第一次 read 就断线 */
function fakeResponse(frames: string[] = [], fail = false): Response {
  let index = 0;
  return {
    ok: true,
    body: {
      getReader() {
        return {
          async read() {
            if (fail) throw new Error('断线');
            if (index >= frames.length) return { done: true };
            return { done: false, value: new TextEncoder().encode(frames[index++]) };
          },
        };
      },
    },
  } as unknown as Response;
}

const makeRun = (): TestRun => ({
  runId: 'r1',
  messageId: 'm1',
  streaming: true,
  blocks: [{ id: 'b1', type: 'text', text: '半截', state: 'streaming' }] as Block[],
});

afterEach(() => vi.unstubAllGlobals());

describe('共享流式引擎', () => {
  it('按 seq 重连：换新的 AbortController，并把续接帧继续喂给领域映射', async () => {
    const events: any[] = [];
    const resumeSignals: AbortSignal[] = [];
    let afterSeen = -1;
    const engine = createRunStream<TestRun>({
      flush: () => {},
      onEvent: data => events.push(data),
      resume: async (_run, after, signal) => {
        afterSeen = after;
        resumeSignals.push(signal);
        return fakeResponse(['data: {"type":"resumed"}\n\n']);
      },
    });
    engine.addRun(makeRun());
    engine.noteSeq('r1', 7);

    await engine.consumeWithReconnect(fakeResponse([], true));

    expect(afterSeen).toBe(7);
    expect(events).toEqual([{ type: 'resumed' }]);
    expect(resumeSignals).toHaveLength(1);
    expect(resumeSignals[0]).not.toBe(engine.signal);
  });

  it('用户停止：不重连、掐断 signal、逐轮收口并通知服务端', async () => {
    const stoppedRuns: string[] = [];
    const resumed = vi.fn(async () => fakeResponse());
    const engine = createRunStream<TestRun>({
      flush: () => {},
      onEvent: () => {},
      resume: resumed,
      stopRun: run => stoppedRuns.push(run.runId),
    });
    const run = makeRun();
    engine.addRun(run);
    engine.noteSeq('r1', 3);

    engine.stop();

    expect(engine.isStopped()).toBe(true);
    expect(engine.signal.aborted).toBe(true);
    expect(stoppedRuns).toEqual(['r1']);
    expect(run.streaming).toBe(false);
    expect(run.blocks[0].state).toBe('interrupted');
    await expect(engine.consumeWithReconnect(fakeResponse([], true))).rejects.toThrow('断线');
    expect(resumed).not.toHaveBeenCalled();
  });

  it('rAF 与兜底定时器只提交一次', () => {
    let raf: FrameRequestCallback | null = null;
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { raf = cb; return 1; });
    vi.stubGlobal('cancelAnimationFrame', () => {});
    const flushed: string[] = [];
    const engine = createRunStream<TestRun>({
      flush: run => flushed.push(run.runId),
      onEvent: () => {},
      resume: async () => fakeResponse(),
    });
    engine.addRun(makeRun());

    engine.schedule('r1');
    engine.schedule('r1');
    raf?.(0);

    expect(flushed).toEqual(['r1']);
  });
});
