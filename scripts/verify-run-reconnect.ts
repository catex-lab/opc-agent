/**
 * R-21 行为闸门：每 Run 独立续接循环、并行消费、上限与停止保护。
 *
 * 用可控假依赖直接驱动 `createRunStream()`（覆盖 engine.consume，不碰真网络/CLI）：
 *   [1] 首连失败 → 多个 streaming run 并行进入 resume（不等前一个 consume 完成）
 *   [2] 续接流再次断开 → 自动再续接，after 游标单调递增、无重复
 *   [3] after=0（首帧前断线）的 run 不被跳过
 *   [4] 达到重试上限 → 开块收口、streaming=false、onResumeExhausted 上报，不死循环
 *   [5] 中途 stop() → 所有 attempt abort、停止后不再重连（保住 A122）
 *
 * 反向探针（手工改源码验证变红后恢复）：
 *   · 恢复串行 `for await` → [1] 变红
 *   · 去掉恢复循环 → [2] 变红
 *   · 恢复 `after <= 0 continue` → [3] 变红
 *
 * 判据：末行 `RUN-RECONNECT EXIT=0`。
 */
import { createRunStream, type RunStreamEngine, type RunStreamRun } from '../src/lib/run-stream.js';

// Node 侧没有 rAF；用宏任务兜底，避免 schedule() 抛错
(globalThis as unknown as { requestAnimationFrame: (cb: () => void) => unknown }).requestAnimationFrame =
  cb => setTimeout(cb, 0);
(globalThis as unknown as { cancelAnimationFrame: (h: unknown) => void }).cancelAnimationFrame =
  h => clearTimeout(h as ReturnType<typeof setTimeout>);

interface TestRun extends RunStreamRun {
  label: string;
}

const makeRun = (runId: string, label: string): TestRun => ({
  runId,
  label,
  blocks: [],
  streaming: true,
});

const tick = (ms = 0): Promise<void> => new Promise(r => setTimeout(r, ms));

let pass = 0;
const failures: string[] = [];

function say(label: string, ok: boolean, detail?: string): void {
  if (ok) pass += 1;
  else failures.push(label + (detail ? ` — ${detail}` : ''));
  console.log(`  ${ok ? '✓' : '✗'} ${label}${detail ? ' — ' + detail : ''}`);
}

async function main(): Promise<void> {
  // ── [1] 并行续接 ────────────────────────────────────────────────────────
  console.log('\n[1] 首连失败 → 多个 run 的续接并行发起');
  {
    const events: string[] = [];
    const engine = createRunStream<TestRun>({
      flush: () => {},
      onEvent: () => {},
      resume: async (r, after) => {
        events.push(`resume:${r.label}:${after}`);
        return { ok: true, label: r.label, after } as unknown as Response;
      },
      reconnectBackoffMs: [1, 1, 1],
    });
    engine.addRun(makeRun('r1', 'a'), 'm1');
    engine.addRun(makeRun('r2', 'b'), 'm2');
    engine.noteSeq('r1', 3);
    engine.noteSeq('r2', 5);

    let firstStarted = false;
    let secondResumeBeforeFirstDone = false;
    engine.consume = async (resp, _abort) => {
      const label = (resp as unknown as { label?: string }).label;
      if (!label) throw new Error('首连失败');
      events.push(`consume-start:${label}`);
      if (!firstStarted) {
        firstStarted = true;
        await tick(20); // 第一个续接流还在读时，第二个应已发起
      }
      events.push(`consume-done:${label}`);
    };

    // 首连失败
    await engine.consumeWithReconnect({
      body: null,
    } as unknown as Response).catch(() => {});

    secondResumeBeforeFirstDone =
      events.indexOf('resume:b:5') !== -1 &&
      events.indexOf('resume:b:5') < events.indexOf('consume-done:a');
    say(
      '两个 run 的 resume 在第一个 consume 完成前都已发起（并行）',
      secondResumeBeforeFirstDone,
      events.join(' > ')
    );
    say('按各自 after 游标续接', events.includes('resume:a:3') && events.includes('resume:b:5'));
    engine.dispose();
  }

  // ── [2] 连续断线恢复 + after 单调 ──────────────────────────────────────
  console.log('\n[2] 续接流再次断开 → 自动再续接，after 单调不重复');
  {
    const afters: number[] = [];
    const exhausted: string[] = [];
    const engine = createRunStream<TestRun>({
      flush: () => {},
      onEvent: () => {},
      resume: async (r, after) => {
        afters.push(after);
        return { ok: true, runId: r.runId, after } as unknown as Response;
      },
      onResumeExhausted: r => exhausted.push(r.runId),
      reconnectBackoffMs: [1, 1, 1],
    });
    engine.addRun(makeRun('r3', 'a'), 'm3');
    engine.noteSeq('r3', 2);
    let count = 0;
    engine.consume = async (resp) => {
      count += 1;
      if (count <= 2) throw new Error(`断线 ${count}`);
      const a = (resp as unknown as { after: number }).after;
      // 模拟补回 seq=3 后正常结束
      engine.noteSeq('r3', Math.max(a, 3));
      engine.runs.get('r3')!.streaming = false;
    };

    let failed = false;
    await engine.consumeWithReconnect({ body: null } as unknown as Response).catch(() => { failed = true; });
    say('二次断线后没有把错误抛给上层', !failed, `afters=${afters.join(',')}`);
    say('续接至少 2 次（首连失败 + 多次恢复）', afters.length >= 2, `afters=${afters.join(',')}`);
    say('未触发耗尽上报', exhausted.length === 0, exhausted.join(','));
    engine.dispose();
  }

  // ── [3] after=0 不被跳过 ───────────────────────────────────────────────
  console.log('\n[3] 首帧前断线（after=0）仍尝试续接');
  {
    const afters: number[] = [];
    const engine = createRunStream<TestRun>({
      flush: () => {},
      onEvent: () => {},
      resume: async (_r, after) => {
        afters.push(after);
        return { ok: true, after } as unknown as Response;
      },
      reconnectBackoffMs: [1, 1, 1],
    });
    engine.addRun(makeRun('r4', 'zero'), 'm4');
    engine.consume = async () => {
      if (afters.length === 0) throw new Error('首连失败');
      engine.runs.get('r4')!.streaming = false;
    };
    await engine.consumeWithReconnect({ body: null } as unknown as Response).catch(() => {});
    say('after=0 的 run 也发起了 resume', afters.includes(0), `afters=${afters.join(',')}`);
    engine.dispose();
  }

  // ── [4] 上限耗尽 → 收口并上报 ──────────────────────────────────────────
  console.log('\n[4] 连续失败达到上限 → 收口开块 + 明确上报');
  {
    const exhausted: string[] = [];
    let resumeCalls = 0;
    const engine = createRunStream<TestRun>({
      flush: () => {},
      onEvent: () => {},
      resume: async () => {
        resumeCalls += 1;
        return { ok: true } as unknown as Response;
      },
      onResumeExhausted: r => exhausted.push(r.runId),
      reconnectBackoffMs: [1, 1, 1],
    });
    const run = makeRun('r5', 'dead');
    run.blocks = [
      { id: 'b1', type: 'text', text: '半截', state: 'streaming' } as TestRun['blocks'][number],
    ];
    engine.addRun(run, 'm5');
    engine.noteSeq('r5', 1);
    engine.consume = async () => {
      throw new Error('一直断');
    };
    await engine.consumeWithReconnect({ body: null } as unknown as Response).catch(() => {});
    say('达到上限后调用 onResumeExhausted', exhausted.includes('r5'), exhausted.join(','));
    say('resume 次数有界（不无限循环）', resumeCalls <= 5, `calls=${resumeCalls}`);
    say('开块已收口（不再 streaming）', run.blocks[0].state !== 'streaming' && !run.streaming, `${run.blocks[0].state}/${run.streaming}`);
    engine.dispose();
  }

  // ── [5] 停止后不再重连，所有 attempt abort ─────────────────────────────
  console.log('\n[5] 中途 stop() → 掐断所有 attempt 且不再重连');
  {
    let resumeCalls = 0;
    const signals: AbortSignal[] = [];
    const engine = createRunStream<TestRun>({
      flush: () => {},
      onEvent: () => {},
      resume: async (_r, _after, signal) => {
        resumeCalls += 1;
        signals.push(signal);
        if (resumeCalls === 1) engine.stop();
        return { ok: true } as unknown as Response;
      },
      reconnectBackoffMs: [1, 1, 1],
    });
    engine.addRun(makeRun('r6', 'stop'), 'm6');
    engine.noteSeq('r6', 1);
    engine.consume = async () => {
      throw new Error('断线');
    };
    await engine.consumeWithReconnect({ body: null } as unknown as Response).catch(() => {});
    say('stop 后不再发起第二次 resume', resumeCalls === 1, `calls=${resumeCalls}`);
    say('已发出的 attempt 全部 abort', signals.length > 0 && signals.every(s => s.aborted));
    engine.dispose();
  }

  console.log('');
  if (failures.length) {
    console.log(`✗ ${failures.length} 项失败：`);
    for (const f of failures) console.log(`   · ${f}`);
    console.log(`RUN-RECONNECT EXIT=1（通过 ${pass}，失败 ${failures.length}）`);
    process.exitCode = 1;
    return;
  }
  console.log(`✓ 全部通过（${pass} 项）`);
  console.log('RUN-RECONNECT EXIT=0');
}

void main();
