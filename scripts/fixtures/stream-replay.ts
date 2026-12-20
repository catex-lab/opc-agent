/**
 * 流式回放夹具（体验治理 P0，2026-12-20）。
 *
 * ## 来源与口径
 *
 * 前五个夹具按 `AUDIT-EXECUTION-20261219.md` 第二节「Agent 流式能力实测矩阵」
 * 的**实测画像**合成（2026-12-19，真服务端 + 真 Agent 调用）：
 *
 *   | 夹具 | 实测画像（原文数据） |
 *   |---|---|
 *   | workbuddy-incremental  | 50 字 / 19 delta / 首正文 13579ms / 总 15779ms / maxGap 368ms |
 *   | codex-incremental      | 50 字 / 38 delta / 首正文 9645ms / 总 11250ms / maxGap 157ms |
 *   | hermes-near-whole      | 50 字 / 5 delta / 首正文 21235ms / 总 22799ms（近整段） |
 *   | deepseek-harness-snapshot | 50 字 / 0 delta / block_open:text 直接带全文 7432ms |
 *   | grok-thinking-then-text | 386 字 / 174 delta / 思考与正文拆开 / 正文前长停顿 |
 *
 * **时刻已归一化为相对本轮起点（0ms 起）**：绝对首字时间（如 13579ms）取决于
 * 各 Agent 冷启动，属于采集数据而非回放输入；夹具只复现「到达节拍形状」
 * （delta 数、总字数、跨度、最大间隔、是否先有思考/长停顿）。
 *
 * 后五个是剧本夹具（与 `scripts/verify-stream-pacing.mjs` 的浏览器剧本同形）：
 * 慢流、快流、同拍突发、空块+整段补丁、纯思考无正文。
 *
 * 真实采集可另存 JSONL 后转成 `ReplayScenario` 喂 `replayStream`；本文件只放
 * 确定性的、随仓库走的基线夹具。
 */

import type { Block, RunEvent } from '../../shared/blocks';
import type { ReplayEvent, ReplayScenario } from '../../src/lib/streamReplay';

/* ── 确定性文本与时间生成 ─────────────────────────────────────────────── */

/** 精确 50 字的正文（workbuddy / codex / hermes / deepseek-harness 共用） */
const TEXT_50 = '我是你的智能助手，可以帮你写代码、查资料、整理文档、分析数据并完成日常任务。'.repeat(3).slice(0, 50);

/** 按字符数尽量均分成 parts 段（夹具文本不含代理对） */
function splitEven(text: string, parts: number): string[] {
  const out: string[] = [];
  const n = text.length;
  let at = 0;
  for (let i = 0; i < parts; i++) {
    const size = Math.floor(n / parts) + (i < n % parts ? 1 : 0);
    if (size > 0) out.push(text.slice(at, at + size));
    at += size;
  }
  return out;
}

/**
 * 生成 count 个到达时刻（首时刻 0，末时刻 spanMs），相邻间隔总和 = spanMs，
 * 且第一个间隔固定为 bigGap（复现实测 maxGap），其余间隔尽量均匀。
 */
function gapTimes(count: number, spanMs: number, bigGap: number): number[] {
  if (count <= 1) return [0];
  const rest = Math.max(0, spanMs - bigGap);
  const restGaps = count - 2;
  const gaps: number[] = [Math.min(bigGap, spanMs)];
  for (let i = 0; i < restGaps; i++) {
    gaps.push(Math.floor(rest / restGaps) + (i < rest % restGaps ? 1 : 0));
  }
  const times = [0];
  let t = 0;
  for (const g of gaps) {
    t += g;
    times.push(t);
  }
  return times;
}

/* ── 事件构造器（每段夹具独立 runId + 单调 seq） ──────────────────────── */

function builder(runId: string) {
  let seq = 0;
  const head = () => ({ runId, seq: ++seq });
  return {
    runStart(t: number, agentId: string, model?: string): ReplayEvent {
      return {
        t,
        event: {
          ...head(),
          type: 'run_start',
          sessionId: 's-replay',
          messageId: 'm-replay',
          agentId,
          ...(model ? { model } : {}),
        } as RunEvent,
      };
    },
    thinkingOpen(t: number, blockId: string): ReplayEvent {
      return {
        t,
        event: {
          ...head(),
          type: 'block_open',
          block: { id: blockId, type: 'thinking', text: '', state: 'streaming', format: 'raw', startedAt: 0 },
        } as RunEvent,
      };
    },
    thinkingDelta(t: number, blockId: string, delta: string): ReplayEvent {
      return {
        t,
        event: { ...head(), type: 'block_delta', blockId, channel: 'thinking', delta } as RunEvent,
      };
    },
    openText(t: number, blockId: string, text: string): ReplayEvent {
      return {
        t,
        event: {
          ...head(),
          type: 'block_open',
          block: { id: blockId, type: 'text', text, state: 'streaming' },
        } as RunEvent,
      };
    },
    textDelta(t: number, blockId: string, delta: string): ReplayEvent {
      return {
        t,
        event: { ...head(), type: 'block_delta', blockId, channel: 'text', delta } as RunEvent,
      };
    },
    patchText(t: number, blockId: string, text: string): ReplayEvent {
      return {
        t,
        event: { ...head(), type: 'block_patch', blockId, patch: { text } } as RunEvent,
      };
    },
    /** 断线重连时的全量快照（语义 = 整轮替换，不是正文增量） */
    snapshot(t: number, blocks: Block[]): ReplayEvent {
      return {
        t,
        event: { ...head(), type: 'snapshot', blocks } as RunEvent,
      };
    },
    closeText(t: number, blockId: string, state: 'done' | 'cancelled' = 'done'): ReplayEvent {
      return { t, event: { ...head(), type: 'block_close', blockId, state } as RunEvent };
    },
    runEnd(t: number, status: 'ok' | 'aborted' | 'error' = 'ok', durationMs?: number): ReplayEvent {
      return {
        t,
        event: {
          ...head(),
          type: 'run_end',
          status,
          ...(typeof durationMs === 'number' ? { durationMs } : {}),
        } as RunEvent,
      };
    },
  };
}

/* ── 按实测画像合成的夹具 ─────────────────────────────────────────────── */

/** workbuddy（sdk）：50 字 / 19 delta / 跨度 2200ms / maxGap 368ms */
function workbuddyIncremental(): ReplayScenario {
  const b = builder('replay-workbuddy');
  const times = gapTimes(19, 2200, 368);
  const chunks = splitEven(TEXT_50, 19);
  const events: ReplayEvent[] = [b.runStart(0, 'workbuddy'), b.openText(0, 'b1', '')];
  chunks.forEach((c, i) => events.push(b.textDelta(times[i]!, 'b1', c)));
  events.push(b.closeText(2200, 'b1'), b.runEnd(2200, 'ok', 2200));
  return {
    id: 'workbuddy-incremental',
    agentId: 'workbuddy',
    note: 'sdk 增量；画像：50 字/19 delta/跨度≈2.2s/maxGap 368ms（实测首正文 13579ms 已归一化）',
    events,
  };
}

/** codex（sdk）：50 字 / 38 delta / 跨度 1605ms / maxGap 157ms */
function codexIncremental(): ReplayScenario {
  const b = builder('replay-codex');
  const times = gapTimes(38, 1605, 157);
  const chunks = splitEven(TEXT_50, 38);
  const events: ReplayEvent[] = [b.runStart(0, 'codex'), b.openText(0, 'b1', '')];
  chunks.forEach((c, i) => events.push(b.textDelta(times[i]!, 'b1', c)));
  events.push(b.closeText(1605, 'b1'), b.runEnd(1605, 'ok', 1605));
  return {
    id: 'codex-incremental',
    agentId: 'codex',
    note: 'sdk 增量；画像：50 字/38 delta/跨度≈1.6s/maxGap 157ms',
    events,
  };
}

/** hermes（acp）：50 字 / 5 delta / 跨度 1564ms（近整段，每段 10 字） */
function hermesNearWhole(): ReplayScenario {
  const b = builder('replay-hermes');
  const times = gapTimes(5, 1564, 391);
  const chunks = splitEven(TEXT_50, 5);
  const events: ReplayEvent[] = [b.runStart(0, 'hermes'), b.openText(0, 'b1', '')];
  chunks.forEach((c, i) => events.push(b.textDelta(times[i]!, 'b1', c)));
  events.push(b.closeText(1564, 'b1'), b.runEnd(1564, 'ok', 1564));
  return {
    id: 'hermes-near-whole',
    agentId: 'hermes',
    note: 'acp 近整段；画像：50 字/5 delta/跨度≈1.56s',
    events,
  };
}

/** deepseek-harness（acp）：整段完成，block_open:text 直接 50 字，0 delta，run_end 同刻 */
function deepseekSnapshot(): ReplayScenario {
  const b = builder('replay-dsh');
  return {
    id: 'deepseek-harness-snapshot',
    agentId: 'deepseek-harness',
    note: 'acp 整段；画像：50 字/0 delta/block_open:text 直接带全文/run_end 同刻（7432ms→7433ms）',
    events: [
      b.runStart(0, 'deepseek-harness'),
      b.openText(0, 'b1', TEXT_50),
      b.closeText(0, 'b1'),
      b.runEnd(0, 'ok', 1),
    ],
  };
}

/** grok（cli）：先思考、长停顿，再逐段正文；正文 386 字 / 174 delta */
function grokThinkingThenText(): ReplayScenario {
  const b = builder('replay-grok');
  const text = '思考结束后的正文开始逐步输出。'.repeat(40).slice(0, 386);
  const events: ReplayEvent[] = [
    b.runStart(0, 'grok'),
    b.thinkingOpen(0, 'th1'),
    b.thinkingDelta(120, 'th1', '先分析问题'),
    b.thinkingDelta(700, 'th1', '，再组织答案'),
    // 长停顿（实测正文前长停顿 31s；夹具缩为 10s 以便闸门快速跑）
    b.openText(10000, 'b1', ''),
  ];
  const times = gapTimes(174, 6000, 800);
  const chunks = splitEven(text, 174);
  chunks.forEach((c, i) => events.push(b.textDelta(10000 + times[i]!, 'b1', c)));
  events.push(b.closeText(16000, 'b1'), b.runEnd(16000, 'ok', 16000));
  return {
    id: 'grok-thinking-then-text',
    agentId: 'grok',
    note: 'cli 增量（思考先行）；画像：正文 386 字/174 delta/正文前长停顿（31s 缩为 10s）',
    events,
  };
}

/* ── 剧本夹具 ─────────────────────────────────────────────────────────── */

/** 空 text 块 + 250ms 后 block_patch 整段补全（380 字） */
function emptyBlockThenPatch(): ReplayScenario {
  const b = builder('replay-patch');
  const text = '这是一段稍后整段补丁到达的正文。'.repeat(40).slice(0, 380);
  return {
    id: 'empty-block-then-patch',
    agentId: 'synthetic',
    note: '剧本：空块后整段补丁（整段通道以 patch 形式补发）',
    events: [
      b.runStart(0, 'synthetic'),
      b.openText(0, 'b1', ''),
      b.patchText(250, 'b1', text),
      b.closeText(250, 'b1'),
      b.runEnd(250, 'ok', 250),
    ],
  };
}

/** 慢流：开头 3 字，之后每 120ms 一段，共 12 段 */
function slowStream(): ReplayScenario {
  const b = builder('replay-slow');
  const chunks = Array.from({ length: 12 }, (_, i) => `第${i + 1}段。`);
  const events: ReplayEvent[] = [b.runStart(0, 'synthetic'), b.openText(0, 'b1', '开头。')];
  let t = 0;
  for (const c of chunks) {
    t += 120;
    events.push(b.textDelta(t, 'b1', c));
  }
  events.push(b.closeText(t, 'b1'), b.runEnd(t, 'ok', t));
  return {
    id: 'slow-120ms',
    agentId: 'synthetic',
    note: '剧本：慢流，每 120ms 一段',
    events,
  };
}

/** 快流：每 8ms 一个字，共 200 字 */
function fastStream(): ReplayScenario {
  const b = builder('replay-fast');
  const events: ReplayEvent[] = [b.runStart(0, 'synthetic'), b.openText(0, 'b1', '')];
  for (let i = 0; i < 200; i++) events.push(b.textDelta(i * 8, 'b1', '快'));
  events.push(b.closeText(1592, 'b1'), b.runEnd(1592, 'ok', 1592));
  return {
    id: 'fast-8ms',
    agentId: 'synthetic',
    note: '剧本：快流，每 8ms 一个字（200 字）',
    events,
  };
}

/** 同拍突发：开头 3 字 + 200ms 时同一 tick 连写 80 条 delta（共 403 字） */
function burstStream(): ReplayScenario {
  const b = builder('replay-burst');
  const chunks = Array.from({ length: 80 }, (_, i) => `批${String(i).padStart(2, '0')}段。`);
  const events: ReplayEvent[] = [b.runStart(0, 'synthetic'), b.openText(0, 'b1', '开头。')];
  for (const c of chunks) events.push(b.textDelta(200, 'b1', c));
  events.push(b.closeText(200, 'b1'), b.runEnd(200, 'ok', 200));
  return {
    id: 'burst-same-tick',
    agentId: 'synthetic',
    note: '剧本：同拍突发 80 条 delta（403 字），模拟网络包合并',
    events,
  };
}

/** 纯思考、无正文：交付形态必须判为 empty，且没有任何可见层指标 */
function thinkingOnly(): ReplayScenario {
  const b = builder('replay-thinking');
  return {
    id: 'thinking-only',
    agentId: 'synthetic',
    note: '剧本：只有思考没有正文（首字判据不得把思考算正文）',
    events: [
      b.runStart(0, 'synthetic'),
      b.thinkingOpen(0, 'th1'),
      b.thinkingDelta(100, 'th1', '只思考'),
      b.thinkingDelta(900, 'th1', '不回答'),
      b.runEnd(1200, 'ok', 1200),
    ],
  };
}

/** 断流续接：3 条 delta 后断线，1.2s 时 snapshot 全量重放，再续 2 条 delta */
function reconnectResume(): ReplayScenario {
  const b = builder('replay-reconnect');
  const blocksAtReconnect: Block[] = [
    { id: 'b1', type: 'text', text: '甲乙丙', state: 'streaming' },
  ];
  return {
    id: 'reconnect-resume',
    agentId: 'synthetic',
    note: '剧本：断流 800ms 后 snapshot 全量重放再续增量（不得重复拼接、不得倒退）',
    events: [
      b.runStart(0, 'synthetic'),
      b.openText(0, 'b1', ''),
      b.textDelta(0, 'b1', '甲'),
      b.textDelta(100, 'b1', '乙'),
      b.textDelta(200, 'b1', '丙'),
      // 断线 200 → 1200：重连先来全量快照（replace-all），随后继续增量
      b.snapshot(1200, blocksAtReconnect),
      b.textDelta(1300, 'b1', '丁'),
      b.textDelta(1400, 'b1', '戊'),
      b.closeText(1500, 'b1'),
      b.runEnd(1500, 'ok', 1500),
    ],
  };
}

/** 累计快照：block_patch 每次带「旧全文 + 新后缀」，只应把新增后缀算作到达载荷 */
function cumulativeSnapshot(): ReplayScenario {
  const b = builder('replay-cumulative');
  const p1 = '第一段。';
  const p2 = '第一段。第二段。';
  const p3 = '第一段。第二段。第三段。';
  return {
    id: 'cumulative-snapshot',
    agentId: 'synthetic',
    note: '剧本：累计快照（3 次 patch.text 均为累计全文），新增载荷只算后缀 4+4+4=12 字',
    events: [
      b.runStart(0, 'synthetic'),
      b.openText(0, 'b1', ''),
      b.patchText(0, 'b1', p1),
      b.patchText(200, 'b1', p2),
      b.patchText(400, 'b1', p3),
      b.closeText(400, 'b1'),
      b.runEnd(400, 'ok', 400),
    ],
  };
}

/** 修订内容：第二次 patch 不是前文前缀 → 整段显式替换，绝不拼接到旧文本后面 */
function patchRevision(): ReplayScenario {
  const b = builder('replay-revision');
  return {
    id: 'patch-revision',
    agentId: 'synthetic',
    note: '剧本：整段修订（非前缀增长）→ 显式替换，最终正文只有修订后的内容',
    events: [
      b.runStart(0, 'synthetic'),
      b.openText(0, 'b1', ''),
      b.patchText(100, 'b1', '原始内容。'),
      b.patchText(300, 'b1', '修订后的内容。'),
      b.closeText(300, 'b1'),
      b.runEnd(300, 'ok', 300),
    ],
  };
}

export const REPLAY_SCENARIOS: ReplayScenario[] = [
  workbuddyIncremental(),
  codexIncremental(),
  hermesNearWhole(),
  deepseekSnapshot(),
  grokThinkingThenText(),
  emptyBlockThenPatch(),
  slowStream(),
  fastStream(),
  burstStream(),
  thinkingOnly(),
  reconnectResume(),
  cumulativeSnapshot(),
  patchRevision(),
];

export function getReplayScenario(id: string): ReplayScenario {
  const found = REPLAY_SCENARIOS.find((s) => s.id === id);
  if (!found) throw new Error(`未知回放夹具：${id}`);
  return found;
}
