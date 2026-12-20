/**
 * 流式回放与交付形态分类 —— 纯函数闸门（体验治理 P0+P1，2026-12-20）。
 *
 * 守什么：
 *   [1] `classifyDelivery` 交付形态判定（增量 / 突发 / 整段 / 累计快照 / 整段修订 /
 *       无正文）与到达节拍（事件数、载荷、跨度、最大间隔）；空块 / 思考不算正文。
 *   [2] 回放夹具的形状与 2026-12-19 实测画像一致（防夹具悄悄漂移）；含断流续接、
 *       累计快照、整段修订三条语义夹具。
 *   [3] `replayStream` 确定性（同输入两次重放完全一致）。
 *   [4] 整段通道（deepseek-harness 50 字、空块+380 字补丁）：有限时长内平滑展开，
 *       不倒退、不单帧整块弹出、最终收敛到全文。
 *   [5] 突发 / 慢流 / 快流 / 长停顿 / 纯思考：不倒退、收敛、积压有界、长停顿期间不
 *       抢跑、思考不算首字。
 *   [6] 运行时分层指标：DeliveryTracker、`buildTimingSummary(…, delivery)` 与
 *       `getTimingStats().deliveryModes` 接线正确。
 *   [7] 源码契约（剥注释 + 锚行首）：useChat 的交付观察接线 + A210 首字锚点仍在。
 *   [8] 批级可见延迟（P1 目标）：增量通道首字可见 ≤ 100ms、批级可见延迟 P95 ≤ 100ms
 *       （对应审计「正常增量到可见更新 P95 < 100ms」）；样本数与正文事件数一致。
 *   [9] 节拍器 P1：到达后第一帧就露出这批的第一个字（ceil 而非 floor）、小批量
 *       60ms 快车道（≥7 字仍走 340ms 基数）、同拍到达合并成一批。
 *  [10] 用户停止（stopAt）：停止帧对齐已到达全文、不再接受后续事件、不再吐字；
 *       停止早于收尾预算时全文可见时刻 = 停止帧。
 *  [11] 事件语义收口：`textEventInfo` 唯一判据（open=snapshot / delta=append /
 *       patch=replace，thinking/工具/整轮 snapshot 返回 null）、`isFirstContentEvent`
 *       与之一致（带 text 的 patch 算首字）、`deliveryObservationOf` 累计快照只计
 *       新增后缀、非前缀增长标 revision、Tracker 保留 revision 标记。
 *  [12] 源码契约：shared/blocks 定义 textEventInfo；runTimingMeta / useChat /
 *       deliveryProfile 全部走同一判据（不得再手写 channel === 'text'）。
 *
 * 反向探针：
 *   --probe=no-classify-burst  把突发判成增量 → [1] 的 burst 断言必须变红（1 条）
 *   --probe=hard-jump          关掉节拍器（正文到达即整段可见）→ [4] 单帧步长 /
 *                              中间揭示长度 / 有限时长三条断言必须变红（3 条）
 *   --probe=floor-advance      把推进取整退回旧版 floor → [9] 三条首帧可见断言
 *                              必须变红（3 条：1 字 / 3 字 / 6 字批）
 *
 * 运行：
 *   npx tsx scripts/verify-stream-replay.ts
 *   npx tsx scripts/verify-stream-replay.ts --probe=no-classify-burst
 *   npx tsx scripts/verify-stream-replay.ts --probe=hard-jump
 *   npx tsx scripts/verify-stream-replay.ts --probe=floor-advance
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  classifyDelivery,
  createDeliveryTracker,
  deliveryObservationOf,
  type DeliveryObservation,
} from '../src/lib/deliveryProfile';
import { replayStream, formatReplayReport } from '../src/lib/streamReplay';
import {
  advancePacing,
  arriveText,
  createPacing,
  REVEAL_SPREAD_MS,
  SMALL_BATCH_SPREAD_MS,
  spreadForBatch,
  type PacingState,
} from '../src/hooks/revealPacing';
import { textEventInfo } from '../shared/blocks';
import { getReplayScenario, REPLAY_SCENARIOS } from './fixtures/stream-replay';
import * as ui from '../src/utils/runTiming';
import * as runTimingMeta from '../server/agents/runTimingMeta';

const ROOT = process.cwd();
const PROBE = (process.argv.find((a) => a.startsWith('--probe=')) || '').slice('--probe='.length) || null;

let pass = 0;
const fails: string[] = [];
function ok(cond: boolean, label: string, detail?: string) {
  if (cond) {
    pass++;
    console.log(`  ✓ ${label}${detail ? ` — ${detail}` : ''}`);
  } else {
    console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`);
    fails.push(label);
  }
}
function eq(actual: unknown, expected: unknown, label: string) {
  ok(Object.is(actual, expected), label, `实际=${JSON.stringify(actual)} 期望=${JSON.stringify(expected)}`);
}
function group(title: string) {
  console.log(`\n${title}`);
}

/** 剥注释 + 锚行首（防注释里提到函数名造成假绿，见 verify-a210-batch 同款纪律） */
function code(rel: string): string {
  const raw = fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');
  const out: string[] = [];
  let inBlock = false;
  for (const line of raw.split('\n')) {
    const t = line.trim();
    if (inBlock) {
      if (t.includes('*/')) inBlock = false;
      out.push('');
      continue;
    }
    if (t.startsWith('/*')) {
      if (!t.includes('*/')) inBlock = true;
      out.push('');
      continue;
    }
    if (t.startsWith('//') || t.startsWith('*')) {
      out.push('');
      continue;
    }
    const cut = line.indexOf('//');
    out.push(cut >= 0 ? line.slice(0, cut) : line);
  }
  return out.join('\n');
}
function hasLine(src: string, re: RegExp): boolean {
  return src.split('\n').some((l) => re.test(l));
}

/* ══════════ [1] 交付形态分类 ══════════ */
group('[1] classifyDelivery 交付形态判定');
{
  const empty = classifyDelivery([]);
  eq(empty.mode, 'empty', '空序列 → empty');
  eq(empty.firstTextAt, null, '无正文时首个正文时刻为 null（不编 0）');
  eq(empty.spanMs, null, '无正文时跨度为 null');
  eq(empty.maxGapMs, null, '无正文时最大间隔为 null');

  const zeroOnly = classifyDelivery([{ at: 0, kind: 'open', chars: 0 }]);
  eq(zeroOnly.mode, 'empty', '只有空块（chars=0）不算正文 → empty');
  eq(zeroOnly.textEvents, 0, '空块不计入正文事件数');

  const snap = classifyDelivery([{ at: 0, kind: 'open', chars: 50 }]);
  eq(snap.mode, 'snapshot', '单次 open 带全文 → snapshot');
  eq(snap.deltaEvents, 0, 'snapshot 没有 delta');

  const patchOnce = classifyDelivery([
    { at: 0, kind: 'open', chars: 0 },
    { at: 250, kind: 'patch', chars: 380 },
  ]);
  eq(patchOnce.mode, 'snapshot', '空块 + 单次整段 patch → snapshot');
  eq(patchOnce.patchEvents, 1, 'patch 事件计数为 1');
  eq(patchOnce.deliveredChars, 380, '载荷按 patch 整段长度计');

  const cumulative = classifyDelivery([
    { at: 0, kind: 'patch', chars: 100 },
    { at: 200, kind: 'patch', chars: 220 },
  ]);
  eq(cumulative.mode, 'cumulative', '两次及以上前缀增长整段 patch → cumulative');
  eq(cumulative.patchEvents, 2, '累计快照 patch 计数为 2');
  eq(cumulative.revisionEvents, 0, '累计快照没有修订事件');

  const revision = classifyDelivery([
    { at: 0, kind: 'patch', chars: 5 },
    { at: 200, kind: 'patch', chars: 7, revision: true },
  ]);
  eq(revision.mode, 'revision', '含修订（非前缀增长）的整段替换 → revision');
  eq(revision.revisionEvents, 1, '修订事件计数为 1');

  const incrementalObs: DeliveryObservation[] = [
    { at: 0, kind: 'open', chars: 0 },
    { at: 0, kind: 'delta', chars: 3 },
    { at: 500, kind: 'delta', chars: 2 },
    { at: 1200, kind: 'delta', chars: 4 },
  ];
  const inc = classifyDelivery(incrementalObs);
  eq(inc.mode, 'incremental', '3 条 delta 跨 1.2s → incremental');
  eq(inc.deltaEvents, 3, 'delta 事件计数');
  eq(inc.deliveredChars, 9, '载荷 = 3+2+4');
  eq(inc.firstTextAt, 0, '首个正文时刻');
  eq(inc.lastTextAt, 1200, '末个正文时刻');
  eq(inc.spanMs, 1200, '跨度 = 末 − 首');
  eq(inc.maxGapMs, 700, '最大间隔 = 700ms（500→1200）');

  // 判定顺序无关：乱序输入也得同一结论
  const shuffled = classifyDelivery([...incrementalObs].reverse());
  eq(shuffled.mode, inc.mode, '乱序输入结论不变（按时刻排序后判定）');
  eq(shuffled.maxGapMs, 700, '乱序输入最大间隔不变');

  // 突发：开头一句 open 在 0ms、80 条 delta 同在 200ms（增量自身跨度 0ms）
  const burstObs: DeliveryObservation[] = [
    { at: 0, kind: 'open', chars: 3 },
    ...Array.from({ length: 80 }, () => ({ at: 200, kind: 'delta' as const, chars: 5 })),
  ];
  const classifyForProbe = PROBE === 'no-classify-burst'
    ? (obs: readonly DeliveryObservation[]) => ({ ...classifyDelivery(obs), mode: 'incremental' as const })
    : classifyDelivery;
  const burst = classifyForProbe(burstObs);
  eq(burst.mode, 'burst', '80 条 delta 同拍到达（增量跨度 0ms）→ burst');
  eq(burst.deltaEvents, 80, '突发 delta 计数 80');
  eq(burst.spanMs, 200, '整轮正文跨度仍如实记录为 200ms');

  // 5 条 delta 跨 1.5s 是增量，不是突发
  const nearWhole = classifyDelivery(
    Array.from({ length: 5 }, (_, i) => ({ at: i * 391, kind: 'delta' as const, chars: 10 }))
  );
  eq(nearWhole.mode, 'incremental', '5 条 delta 跨 1.56s → incremental（不是突发）');

  // 单条 delta → incremental
  eq(classifyDelivery([{ at: 0, kind: 'delta', chars: 1 }]).mode, 'incremental', '单条 delta → incremental');
}

/* ══════════ [2] 夹具形状（对齐 12-19 实测画像） ══════════ */
group('[2] 回放夹具形状（按 2026-12-19 实测画像合成）');
{
  const shape = (id: string) => {
    const s = getReplayScenario(id);
    return { s, m: replayStream(s) };
  };

  const wb = shape('workbuddy-incremental');
  eq(wb.m.delivery.mode, 'incremental', 'workbuddy → incremental');
  eq(wb.m.delivery.deltaEvents, 19, 'workbuddy delta 数 = 19（实测）');
  eq(wb.m.delivery.deliveredChars, 50, 'workbuddy 字数 = 50（实测）');
  eq(wb.m.delivery.spanMs, 2200, 'workbuddy 跨度 = 2200ms');
  eq(wb.m.delivery.maxGapMs, 368, 'workbuddy maxGap = 368ms（实测）');

  const cx = shape('codex-incremental');
  eq(cx.m.delivery.mode, 'incremental', 'codex → incremental');
  eq(cx.m.delivery.deltaEvents, 38, 'codex delta 数 = 38（实测）');
  eq(cx.m.delivery.deliveredChars, 50, 'codex 字数 = 50（实测）');
  eq(cx.m.delivery.spanMs, 1605, 'codex 跨度 = 1605ms');
  eq(cx.m.delivery.maxGapMs, 157, 'codex maxGap = 157ms（实测）');

  const hm = shape('hermes-near-whole');
  eq(hm.m.delivery.mode, 'incremental', 'hermes 近整段 → incremental');
  eq(hm.m.delivery.deltaEvents, 5, 'hermes delta 数 = 5（实测）');
  eq(hm.m.delivery.deliveredChars, 50, 'hermes 字数 = 50（实测）');
  eq(hm.m.delivery.spanMs, 1564, 'hermes 跨度 = 1564ms');

  const dsh = shape('deepseek-harness-snapshot');
  eq(dsh.m.delivery.mode, 'snapshot', 'deepseek-harness → snapshot（整段完成）');
  eq(dsh.m.delivery.deltaEvents, 0, 'deepseek-harness delta 数 = 0（实测）');
  eq(dsh.m.delivery.deliveredChars, 50, 'deepseek-harness 字数 = 50（实测）');
  eq(dsh.m.firstTextAt, 0, 'deepseek-harness 首正文在相对 0ms');

  const gk = shape('grok-thinking-then-text');
  eq(gk.m.delivery.mode, 'incremental', 'grok → incremental');
  eq(gk.m.delivery.deltaEvents, 174, 'grok 正文 delta 数 = 174（实测）');
  eq(gk.m.delivery.deliveredChars, 386, 'grok 正文字数 = 386（实测）');
  eq(gk.m.delivery.firstTextAt, 10000, 'grok 首个正文在 10s（前面 3 条思考 delta 不算正文）');
  eq(gk.m.delivery.maxGapMs, 800, 'grok 正文最大间隔 800ms（长停顿在正文前，不算进正文节拍）');

  eq(shape('empty-block-then-patch').m.delivery.mode, 'snapshot', '空块+整段补丁 → snapshot');
  eq(shape('slow-120ms').m.delivery.mode, 'incremental', '慢流 → incremental');
  eq(shape('slow-120ms').m.delivery.deltaEvents, 12, '慢流 12 条 delta');
  eq(shape('fast-8ms').m.delivery.mode, 'incremental', '快流 → incremental');
  eq(shape('fast-8ms').m.delivery.deltaEvents, 200, '快流 200 条 delta');
  eq(shape('burst-same-tick').m.delivery.mode, 'burst', '同拍突发 → burst');
  eq(shape('burst-same-tick').m.delivery.deltaEvents, 80, '突发 80 条 delta');
  eq(shape('thinking-only').m.delivery.mode, 'empty', '纯思考 → empty');
  eq(shape('thinking-only').m.delivery.firstTextAt, null, '纯思考首个正文时刻为 null');

  const rc = shape('reconnect-resume');
  eq(rc.m.delivery.mode, 'incremental', '断流续接 → incremental（snapshot 重放不算正文到达）');
  eq(rc.m.delivery.deltaEvents, 5, '断流续接 delta 数 = 5（断前 3 + 续 2）');
  eq(rc.m.finalChars, 5, '断流续接最终 5 字（快照重放不重复拼接）');

  const cs = shape('cumulative-snapshot');
  eq(cs.m.delivery.mode, 'cumulative', '累计快照 → cumulative');
  eq(cs.m.delivery.patchEvents, 3, '累计快照 patch 数 = 3');
  eq(cs.m.delivery.deliveredChars, 12, '累计快照载荷只算新增后缀 4+4+4=12（不重复计全文）');
  eq(cs.m.delivery.revisionEvents, 0, '累计快照没有修订事件');

  const pr = shape('patch-revision');
  eq(pr.m.delivery.mode, 'revision', '整段修订 → revision');
  eq(pr.m.delivery.revisionEvents, 1, '整段修订 revisionEvents = 1');
  eq(pr.m.finalChars, 7, '整段修订最终只有修订后的 7 字（不拼接旧文）');

  // 夹具清单固定 13 条（肯定式：夹具没被误删）
  eq(REPLAY_SCENARIOS.length, 13, '夹具清单共 13 条');

  // 把分层指标打印出来（人工对照 / 后续调参基线）
  for (const s of REPLAY_SCENARIOS) {
    console.log(formatReplayReport(s, replayStream(s)));
  }
}

/* ══════════ [3] 确定性 ══════════ */
group('[3] 回放确定性');
{
  for (const s of REPLAY_SCENARIOS) {
    const a = replayStream(s);
    const b = replayStream(s);
    eq(JSON.stringify(a), JSON.stringify(b), `${s.id} 两次重放结果完全一致`);
  }
}

/* ══════════ [4] 整段通道：有限时长平滑展开 ══════════ */
group('[4] 整段通道：平滑展开、不倒退、有限时长收敛');
{
  const dsh = getReplayScenario('deepseek-harness-snapshot');
  const m = replayStream(dsh);
  ok(m.converged, 'deepseek-harness 回放收敛到全文', `${m.finalShown}/${m.finalChars}`);
  eq(m.finalChars, 50, 'deepseek-harness 最终 50 字');
  eq(m.backwards, 0, 'deepseek-harness 揭示长度从不倒退');
  ok(m.firstVisibleAt !== null && m.firstRevealLagMs !== null && m.firstRevealLagMs <= 32,
    'deepseek-harness 首个可见字 ≤ 2 帧（首字不拖）', `lag=${m.firstRevealLagMs}ms`);
  ok(m.maxStepChars <= 10, 'deepseek-harness 单帧最大推进 ≤ 10 字（50 字不整块弹出）', `${m.maxStepChars} 字/帧`);
  ok(m.distinctShown >= 4, 'deepseek-harness 经过多个中间揭示长度', `distinct=${m.distinctShown}`);
  ok(
    m.revealDurationMs !== null && m.revealDurationMs >= 100 && m.revealDurationMs <= 240,
    'deepseek-harness 揭示总时长在收尾预算内（约 160ms，有限时长不慢放）',
    `${m.revealDurationMs}ms`
  );

  // 空块 + 380 字整段补丁：收尾预算 = 380*2 = 760ms（封顶 1200）
  const patch = getReplayScenario('empty-block-then-patch');
  const pm = replayStream(patch, { pacing: PROBE !== 'hard-jump' });
  ok(pm.converged, '空块+补丁 回放收敛到全文', `${pm.finalShown}/${pm.finalChars}`);
  eq(pm.finalChars, 380, '空块+补丁 最终 380 字');
  eq(pm.backwards, 0, '空块+补丁 揭示长度从不倒退');
  ok(pm.firstVisibleAt !== null && pm.firstVisibleAt >= 250, '空块+补丁 首字不早于补丁到达（250ms）', `firstVisible=${pm.firstVisibleAt}ms`);
  ok(pm.maxStepChars < 60, '空块+补丁 单帧最大推进 < 60 字（380 字不整块弹出）', `${pm.maxStepChars} 字/帧`);
  ok(pm.distinctShown >= 10, '空块+补丁 经过多个中间揭示长度', `distinct=${pm.distinctShown}`);
  ok(
    pm.revealDurationMs !== null && pm.revealDurationMs >= 600 && pm.revealDurationMs <= 900,
    '空块+补丁 揭示总时长落在 760ms 预算附近（600–900ms）',
    `${pm.revealDurationMs}ms`
  );
}

/* ══════════ [5] 突发 / 慢流 / 快流 / 长停顿 / 纯思考 ══════════ */
group('[5] 突发 / 慢流 / 快流 / 长停顿 / 纯思考');
{
  // 同拍突发 403 字
  const bm = replayStream(getReplayScenario('burst-same-tick'));
  ok(bm.converged, '突发 403 字回放收敛', `${bm.finalShown}/${bm.finalChars}`);
  eq(bm.finalChars, 403, '突发最终 403 字');
  eq(bm.backwards, 0, '突发揭示长度从不倒退');
  ok(bm.maxStepChars <= 20, '突发单帧最大推进 ≤ 20 字（同拍合并后按总字数分摊，不一帧倾泻）', `${bm.maxStepChars} 字/帧`);
  ok(bm.distinctShown >= 20, '突发经过多个中间揭示长度', `distinct=${bm.distinctShown}`);
  ok(
    bm.revealDurationMs !== null && bm.revealDurationMs >= 500 && bm.revealDurationMs <= 1400,
    '突发按总字数展开并在有限时长内收敛（500–1400ms）',
    `${bm.revealDurationMs}ms`
  );

  // 慢流：每 120ms 一段
  const sm = replayStream(getReplayScenario('slow-120ms'));
  ok(sm.converged, '慢流回放收敛', `${sm.finalShown}/${sm.finalChars}`);
  eq(sm.backwards, 0, '慢流揭示长度从不倒退');
  ok(sm.distinctShown >= 10, '慢流随增量多次推进', `distinct=${sm.distinctShown}`);
  ok(sm.maxBacklogChars <= 30, '慢流积压有界（≤ 30 字，不越拖越慢）', `${sm.maxBacklogChars} 字`);
  ok(sm.revealDurationMs !== null && sm.revealDurationMs <= 1900, '慢流在最后一段到达后有限时长内收敛', `${sm.revealDurationMs}ms`);

  // 快流：每 8ms 一个字
  const fm = replayStream(getReplayScenario('fast-8ms'));
  ok(fm.converged, '快流回放收敛', `${fm.finalShown}/${fm.finalChars}`);
  eq(fm.finalChars, 200, '快流最终 200 字');
  eq(fm.backwards, 0, '快流揭示长度从不倒退');
  ok(fm.maxBacklogChars <= 60, '快流积压有界（≤ 60 字）', `${fm.maxBacklogChars} 字`);
  ok(fm.maxStepChars <= 20, '快流单帧最大推进 ≤ 20 字', `${fm.maxStepChars} 字/帧`);
  ok(fm.distinctShown >= 20, '快流经过多个中间揭示长度', `distinct=${fm.distinctShown}`);

  // grok：先思考 + 10s 长停顿，正文才到
  const gm = replayStream(getReplayScenario('grok-thinking-then-text'));
  ok(gm.converged, 'grok 回放收敛', `${gm.finalShown}/${gm.finalChars}`);
  eq(gm.finalChars, 386, 'grok 最终 386 字');
  eq(gm.backwards, 0, 'grok 揭示长度从不倒退');
  ok(gm.firstVisibleAt !== null && gm.firstVisibleAt >= 10000, 'grok 长停顿期间不抢跑（首个可见字 ≥ 10000ms）', `firstVisible=${gm.firstVisibleAt}ms`);
  ok(gm.firstRevealLagMs !== null && gm.firstRevealLagMs <= 400, 'grok 首个可见延迟受节拍窗口约束（≤ 400ms）', `${gm.firstRevealLagMs}ms`);

  // 纯思考：没有任何可见层指标
  const tm = replayStream(getReplayScenario('thinking-only'));
  eq(tm.finalChars, 0, '纯思考最终 0 字正文');
  eq(tm.firstTextAt, null, '纯思考没有首个正文时刻');
  eq(tm.firstVisibleAt, null, '纯思考没有首个可见字');
  eq(tm.revealDurationMs, null, '纯思考没有揭示时长');
  ok(tm.converged, '纯思考视为已收敛（0/0）');
}

/* ══════════ [6] 运行时分层指标 ══════════ */
group('[6] 运行时分层指标（DeliveryTracker / runTiming）');
{
  const tracker = createDeliveryTracker();
  tracker.observe({ at: 1000, kind: 'open', chars: 0 });
  tracker.observe({ at: 1000, kind: 'delta', chars: 4 });
  tracker.observe({ at: 1200, kind: 'delta', chars: 4 });
  tracker.observe({ at: 1400, kind: 'delta', chars: 4 });
  // 坏输入不得拖垮：缺字段 / 未知 kind / 非有限数全部丢弃
  tracker.observe({ at: NaN, kind: 'delta', chars: 5 });
  tracker.observe({ at: 1500, kind: 'bogus' as unknown as 'delta', chars: 5 });
  tracker.observe({ at: 1500, kind: 'delta', chars: NaN });
  const summary = tracker.summary();
  eq(summary.mode, 'incremental', 'Tracker 汇总 → incremental');
  eq(summary.deltaEvents, 3, 'Tracker 忽略坏输入（delta 仍为 3）');
  eq(summary.deliveredChars, 12, 'Tracker 忽略 chars=NaN 的条目（载荷 12）');
  eq(summary.firstTextAt, 1000, 'Tracker 首个正文时刻 1000');
  eq(summary.spanMs, 400, 'Tracker 跨度 400ms');
  eq(summary.maxGapMs, 200, 'Tracker 最大间隔 200ms');

  // buildTimingSummary 第 5 参接入 delivery（不传时为 null，不编形状）
  const marks = { t0: 1000, t1: 1010, t2: 1250 };
  const withDelivery = ui.buildTimingSummary(marks, 1260, 40, { agentId: 'codex', model: 'gpt' }, summary);
  ok(!!withDelivery && withDelivery.delivery?.mode === 'incremental', 'buildTimingSummary 第 5 参写入 delivery');
  const withoutDelivery = ui.buildTimingSummary(marks, 1260, 40, { agentId: 'codex', model: 'gpt' });
  ok(!!withoutDelivery && withoutDelivery.delivery === null, '未传 delivery 时为 null（不编造形状）');
  ok(
    !!withDelivery && (ui.formatTimingTitle(withDelivery) || '').includes('交付 增量文本'),
    'formatTimingTitle 带上交付形态短名'
  );
  // 交付层不污染首字分段
  ok(!!withDelivery && withDelivery.ttftMs === 260, 'delivery 不并入 TTFT（ttftMs 仍为 260）');

  // 分组统计含各形态计数
  ui.publishTiming(withDelivery!);
  ui.publishTiming(ui.buildTimingSummary(marks, 1260, 40, { agentId: 'codex', model: 'gpt' }, {
    mode: 'snapshot',
    textEvents: 1,
    deltaEvents: 0,
    patchEvents: 0,
    deliveredChars: 50,
    firstTextAt: 1200,
    lastTextAt: 1200,
    spanMs: 0,
    maxGapMs: null,
  })!);
  const stats = ui.getTimingStats();
  const groupCodex = stats.groups.find((g) => g.agentId === 'codex' && g.model === 'gpt');
  ok(!!groupCodex, '分组统计找到 codex 组');
  eq(groupCodex?.deliveryModes.incremental, 1, '分组统计：增量样本 1 条');
  eq(groupCodex?.deliveryModes.snapshot, 1, '分组统计：整段样本 1 条');
  eq(groupCodex?.deliveryModes.burst, 0, '分组统计：突发样本 0 条');
}

/* ══════════ [7] 源码契约（剥注释 + 锚行首） ══════════ */
group('[7] 源码契约：useChat 接线 + A210 锚点仍在');
{
  const chat = code('src/hooks/useChat.ts');
  ok(hasLine(chat, /import \{ createDeliveryTracker, deliveryObservationOf \} from '\.\.\/lib\/deliveryProfile'/), 'useChat 引入交付画像模块');
  ok(hasLine(chat, /const deliveryTracker = createDeliveryTracker\(\);/), 'useChat 每轮创建 deliveryTracker');
  ok(hasLine(chat, /deliveryTracker\.observe\(deliveryObs\)/), 'block 事件喂入交付观察');
  ok(hasLine(chat, /timingSummary\.delivery = deliveryTracker\.summary\(\);/), 'run_end 把交付画像挂到 timingSummary');
  // A210 既有锚点不得被本次改动破坏
  ok(hasLine(chat, /firstContentAt = Date\.now\(\);/), 'A210 锚点：firstContentAt = Date.now() 仍在');
  ok(hasLine(chat, /buildTimingSummary\(marks, firstContentAt, reveal\?\.delayMs \?\? null, runAttribution\)/), 'A210 锚点：buildTimingSummary 调用行仍在');
  ok(hasLine(chat, /publishTiming\(timingSummary\)/), 'A210 锚点：publishTiming(timingSummary) 仍在');

  const timing = code('src/utils/runTiming.ts');
  ok(hasLine(timing, /function getTimingStats/), 'A210 锚点：getTimingStats 仍在');
  ok(hasLine(timing, /interface TimingGroupStats/), 'A210 锚点：TimingGroupStats 仍在');
  ok(hasLine(timing, /deliveryModes: Record<DeliveryMode, number>/), 'TimingGroupStats 增加 deliveryModes');
  ok(hasLine(timing, /delivery: DeliveryProfile \| null;/), 'TimingSummary 增加 delivery 字段');
}

/* ══════════ [8] 批级可见延迟（增量通道 P95 ≤ 100ms） ══════════ */
group('[8] 批级可见延迟：增量通道首字 / 批级 P95 ≤ 100ms');
{
  // 审计目标：「正常增量到可见更新 P95 < 100ms」。只对逐段到达的增量通道打靶；
  // 突发 / 整段通道由 [4]/[5] 守各自的展开预算（批定义是「每条让目标变长的到达」，
  // 同拍 80 条 delta 合并成一批展开、逐条结算的批级延迟不适用于突发场景）。
  const incremental: { id: string; maxAllowed: number }[] = [
    { id: 'workbuddy-incremental', maxAllowed: 100 },
    { id: 'codex-incremental', maxAllowed: 100 },
    { id: 'hermes-near-whole', maxAllowed: 100 },
    { id: 'slow-120ms', maxAllowed: 100 },
    // 快流每 8ms 一条、批间重叠最深：P95 仍 ≤ 100ms，单批最坏允许 200ms（积压窗口）
    { id: 'fast-8ms', maxAllowed: 200 },
  ];
  for (const { id, maxAllowed } of incremental) {
    const m = replayStream(getReplayScenario(id));
    ok(m.converged, `${id} 回放收敛`, `${m.finalShown}/${m.finalChars}`);
    ok(m.firstRevealLagMs !== null && m.firstRevealLagMs <= 100, `${id} 首字可见延迟 ≤ 100ms`, `${m.firstRevealLagMs}ms`);
    ok(
      m.p95BatchRevealLagMs !== null && m.p95BatchRevealLagMs <= 100,
      `${id} 批级可见延迟 P95 ≤ 100ms`,
      `${m.p95BatchRevealLagMs}ms`
    );
    ok(
      m.maxBatchRevealLagMs !== null && m.maxBatchRevealLagMs <= maxAllowed,
      `${id} 批级可见延迟最大 ≤ ${maxAllowed}ms`,
      `${m.maxBatchRevealLagMs}ms`
    );
    eq(m.backwards, 0, `${id} 揭示从不倒退`);
    // 肯定式：批级延迟样本数 = 携带正文的事件数（每条都结算，不漏结）
    eq(m.batchRevealLagsMs.length, m.delivery.textEvents, `${id} 批级延迟样本数 = 正文事件数`);
  }
  // 反向契约：突发通道不套用 <100ms（同拍合并后逐条结算必然更久），但必须如实记录
  const burst = replayStream(getReplayScenario('burst-same-tick'));
  ok(
    burst.p95BatchRevealLagMs !== null && burst.p95BatchRevealLagMs > 100,
    '突发同拍合并的批级延迟如实 > 100ms（不伪造样本）',
    `${burst.p95BatchRevealLagMs}ms`
  );
}

/* ══════════ [9] 节拍器 P1：首帧可见 / 小批量快车道 / 同拍合并 ══════════ */
group('[9] 节拍器 P1：首帧可见（ceil）/ 小批量快车道 / 同拍合并');
{
  /**
   * 旧版（P1 前）推进取整：floor —— 只作反向探针的「退版本」基线，
   * 用于证明首帧可见断言真的能抓住回归（探针只改行为，期望值不动）。
   */
  function legacyFloorShown(prev: PacingState, now: number): number {
    const arrivals = prev.arrivals;
    if (arrivals.length === 0) return prev.shown;
    let cursor = arrivals[0]!.from;
    let settled = prev.shown;
    for (const a of arrivals) {
      const spread = a.spread ?? REVEAL_SPREAD_MS;
      const progress = Math.min(1, Math.max(0, (now - a.at) / spread));
      cursor += (a.to - a.from) * progress;
      if (progress >= 1) settled = Math.max(settled, a.to);
    }
    return Math.max(settled, Math.floor(cursor));
  }
  const shownAt = PROBE === 'floor-advance'
    ? legacyFloorShown
    : (prev: PacingState, now: number) => advancePacing(prev, now).shown;

  // 到达后第一帧（16ms）就露出这批第一个字：旧 floor 在 1–3 字批上要等到进度走完一整字
  const one = arriveText(createPacing('', 0), '中', 0);
  eq(shownAt(one, 16), 1, '1 字批到达后第一帧就可见（ceil）');
  const three = arriveText(createPacing('', 0), '中文正', 0);
  eq(shownAt(three, 16), 1, '3 字批到达后第一帧露出第 1 字');
  const six = arriveText(createPacing('', 0), '中文正文逐字', 0);
  eq(shownAt(six, 16), 2, '6 字批 16ms 揭示 2 字（60ms 快车道）');
  // 到达瞬间不抢跑（progress=0 → 0）
  eq(shownAt(one, 0), 0, '到达瞬间不抢跑');
  // 中途仍是一部分（既有契约：REVEAL_SPREAD_MS/2 时 >0 且 <len）
  const tenText = '中文正文逐字展开';
  const ten = arriveText(createPacing('', 0), tenText, 0);
  const half = shownAt(ten, REVEAL_SPREAD_MS / 2);
  ok(half > 0 && half < tenText.length, '8 字批半程揭示一部分（既有节拍契约不变）', `${half}/${tenText.length}`);
  eq(shownAt(ten, REVEAL_SPREAD_MS), tenText.length, '8 字批到期收敛到全文');
  // 小批量快车道：1–6 字 60ms，≥7 字回到 340ms 基数（verify:smooth-text 既有契约）
  eq(spreadForBatch(1), SMALL_BATCH_SPREAD_MS, '1 字批展开时长 60ms');
  eq(spreadForBatch(6), SMALL_BATCH_SPREAD_MS, '6 字批展开时长 60ms');
  eq(spreadForBatch(7), REVEAL_SPREAD_MS, '7 字批回到 340ms 基数');
  // 同拍合并：同一时刻连续 arriveText 合并成一批，展开时长按总字数重算
  let merged = arriveText(createPacing('', 0), '甲', 200);
  merged = arriveText(merged, '甲乙', 200);
  merged = arriveText(merged, '甲乙丙', 200);
  eq(merged.arrivals.length, 1, '同拍 3 次到达合并为 1 批');
  eq(merged.arrivals[0]!.from, 0, '合并批起点 = 首批起点');
  eq(merged.arrivals[0]!.to, 3, '合并批终点 = 末批终点');
  eq(merged.arrivals[0]!.spread, spreadForBatch(3), '合并批展开时长按总字数重算');
  // 不同时刻到达不合并（各自计时，晚到自动追平）
  let apart = arriveText(createPacing('', 0), '甲', 200);
  apart = arriveText(apart, '甲乙', 216);
  eq(apart.arrivals.length, 2, '不同帧到达不合并');
}

/* ══════════ [10] 用户停止（stopAt） ══════════ */
group('[10] 用户停止：对齐已到达全文、不再吐字、不再收后续事件');
{
  const wb = getReplayScenario('workbuddy-incremental');
  const full = replayStream(wb);
  const stop800 = replayStream(wb, { stopAt: 800 });
  const stop1200 = replayStream(wb, { stopAt: 1200 });

  ok(stop800.converged, '停止后对齐已到达全文（收敛）', `${stop800.finalShown}/${stop800.finalChars}`);
  eq(stop800.finalShown, stop800.finalChars, '停止帧 finalShown === 已到达字数');
  eq(stop800.backwards, 0, '停止过程揭示不倒退');
  ok(
    stop800.finalChars > 0 && stop800.finalChars < full.finalChars,
    '停止后不再接受后续事件（字数少于完整回放）',
    `${stop800.finalChars} < ${full.finalChars}`
  );
  ok(stop1200.finalChars > stop800.finalChars, '更晚停止则已到达字数更多', `${stop1200.finalChars} > ${stop800.finalChars}`);
  eq(stop800.delivery.spanMs, 800, '停止后到达画像只统计停止前事件（跨度 = 停止时刻）');
  eq(stop800.fullVisibleAt, 800, '停止帧即全文可见（不再等原事件流走完）');
  eq(stop800.revealDurationMs, 800, '揭示总时长 = 停止帧 − 首个正文（0）');
  eq(stop800.batchRevealLagsMs.length, stop800.delivery.textEvents, '停止前每条正文到达都结算了批级延迟');
  ok(
    stop800.batchRevealLagsMs.every((lag) => lag <= 800),
    '停止前到达的批次都在停止帧前可见（延迟 ≤ 停止时刻）'
  );

  // 停止早于收尾预算：整段 50 字收尾预算 160ms，80ms 停止 → 立刻全文可见
  const dsh = getReplayScenario('deepseek-harness-snapshot');
  const normal = replayStream(dsh);
  const early = replayStream(dsh, { stopAt: 80 });
  eq(normal.fullVisibleAt, 160, '整段通道正常收尾在 160ms 全文可见');
  eq(early.fullVisibleAt, 80, '80ms 停止 → 停止帧即全文可见');
  eq(early.finalShown, 50, '停止后仍显示全部已到达正文（不截断）');
  eq(early.revealDurationMs, 80, '停止把揭示总时长压到停止帧');
}

/* ══════════ [11] 事件语义收口 ══════════ */
group('[11] 事件语义收口：textEventInfo / isFirstContentEvent / deliveryObservationOf');
{
  const openTextEv = { type: 'block_open', block: { id: 'b1', type: 'text', text: '开头' } };
  const openEmptyEv = { type: 'block_open', block: { id: 'b1', type: 'text', text: '' } };
  const openThinkEv = { type: 'block_open', block: { id: 't1', type: 'thinking', text: '想' } };
  const deltaTextEv = { type: 'block_delta', blockId: 'b1', channel: 'text', delta: '正文' };
  const deltaThinkEv = { type: 'block_delta', blockId: 't1', channel: 'thinking', delta: '思考' };
  const deltaToolEv = { type: 'block_delta', blockId: 'b2', channel: 'input', delta: '{}' };
  const patchTextEv = { type: 'block_patch', blockId: 'b1', patch: { text: '整段' } };
  const patchOtherEv = { type: 'block_patch', blockId: 'b1', patch: { endedAt: 1 } };
  const snapshotEv = { type: 'snapshot', blocks: [{ id: 'b1', type: 'text', text: '甲乙丙' }] };
  const runStartEv = { type: 'run_start' };
  const runEndEv = { type: 'run_end', status: 'ok' };

  // —— textEventInfo：全仓唯一判据 ——
  const infoOpen = textEventInfo(openTextEv);
  ok(
    infoOpen !== null && infoOpen.origin === 'open' && infoOpen.semantics === 'snapshot' &&
      infoOpen.blockId === 'b1' && infoOpen.text === '开头',
    'text 块 open → origin=open / semantics=snapshot（首段随 open 下发）'
  );
  const infoEmpty = textEventInfo(openEmptyEv);
  ok(
    infoEmpty !== null && infoEmpty.origin === 'open' && infoEmpty.semantics === 'snapshot' && infoEmpty.text === '',
    '空 text 块 open 也是正文事件（载荷为空串，不算到达）'
  );
  const infoDelta = textEventInfo(deltaTextEv);
  ok(
    infoDelta !== null && infoDelta.origin === 'delta' && infoDelta.semantics === 'append' &&
      infoDelta.blockId === 'b1' && infoDelta.text === '正文',
    'channel=text 的 delta → origin=delta / semantics=append'
  );
  const infoPatch = textEventInfo(patchTextEv);
  ok(
    infoPatch !== null && infoPatch.origin === 'patch' && infoPatch.semantics === 'replace' &&
      infoPatch.blockId === 'b1' && infoPatch.text === '整段',
    '带 text 的 patch → origin=patch / semantics=replace'
  );
  eq(textEventInfo(patchOtherEv), null, '不带 text 的 patch（工具结果/时间戳等）不是正文事件');
  eq(textEventInfo(openThinkEv), null, 'thinking 块 open 不是正文事件');
  eq(textEventInfo(deltaThinkEv), null, 'thinking delta 不是正文事件');
  eq(textEventInfo(deltaToolEv), null, '工具 channel（input）delta 不是正文事件');
  eq(textEventInfo(snapshotEv), null, 'snapshot 全量重放不是正文到达（不重复计首字/载荷）');
  eq(textEventInfo(runStartEv), null, 'run_start 不是正文事件');
  eq(textEventInfo(runEndEv), null, 'run_end 不是正文事件');
  eq(textEventInfo(null), null, 'null 输入返回 null（不抛）');
  eq(textEventInfo('block_delta'), null, '非对象输入返回 null（不抛）');

  // —— 首字判据（服务端）与 textEventInfo 同一口径 ——
  eq(runTimingMeta.isFirstContentEvent(openTextEv), true, '首字判据：text 块 open 算首字');
  eq(runTimingMeta.isFirstContentEvent(deltaTextEv), true, '首字判据：正文 delta 算首字');
  eq(runTimingMeta.isFirstContentEvent(patchTextEv), true, '首字判据：带 text 的 patch 算首字（整段补发通道不再缺 t2）');
  eq(runTimingMeta.isFirstContentEvent(openEmptyEv), true, '首字判据：空 text 块 open 也算（与 textEventInfo 同判据）');
  eq(runTimingMeta.isFirstContentEvent(patchOtherEv), false, '首字判据：不带 text 的 patch 不算');
  eq(runTimingMeta.isFirstContentEvent(deltaThinkEv), false, '首字判据：thinking 不算');
  eq(runTimingMeta.isFirstContentEvent(deltaToolEv), false, '首字判据：工具输出不算');
  eq(runTimingMeta.isFirstContentEvent(snapshotEv), false, '首字判据：snapshot 重放不算');

  // —— deliveryObservationOf：语义 → 到达观察（累计快照只计新增后缀） ——
  eq(deliveryObservationOf(openEmptyEv, 10)?.chars, 0, '空块 open → chars=0（不计正文到达）');
  const obsDelta = deliveryObservationOf(deltaTextEv, 20);
  ok(
    obsDelta !== null && obsDelta.kind === 'delta' && obsDelta.chars === 2 && obsDelta.revision === undefined,
    '正文 delta → kind=delta / chars=载荷长度 / 无 revision'
  );
  const obsFirstPatch = deliveryObservationOf(patchTextEv, 30, '');
  ok(
    obsFirstPatch !== null && obsFirstPatch.kind === 'patch' && obsFirstPatch.chars === 2 &&
      obsFirstPatch.revision === undefined,
    '空旧文的首个 patch → 整段载荷，不算修订'
  );
  const obsCum = deliveryObservationOf(patchTextEv, 40, '整段');
  ok(
    obsCum !== null && obsCum.kind === 'patch' && obsCum.chars === 0 && obsCum.revision === undefined,
    '前缀增长 patch → 只计新增后缀（0 字）'
  );
  const cumulativePatchEv = { type: 'block_patch', blockId: 'b1', patch: { text: '第一段。第二段。' } };
  const obsCum2 = deliveryObservationOf(cumulativePatchEv, 50, '第一段。');
  ok(
    obsCum2 !== null && obsCum2.chars === 4 && obsCum2.revision === undefined,
    '累计快照 patch → 只计新增后缀 4 字（不重复计旧全文）'
  );
  const revisionPatchEv = { type: 'block_patch', blockId: 'b1', patch: { text: '修订后的内容。' } };
  const obsRev = deliveryObservationOf(revisionPatchEv, 60, '原始内容。');
  ok(obsRev !== null && obsRev.chars === 7 && obsRev.revision === true, '非前缀增长 patch → 整段载荷 + revision=true');
  eq(deliveryObservationOf(patchOtherEv, 70, '旧文'), null, '不带 text 的 patch → 不是正文到达（null）');
  eq(deliveryObservationOf(snapshotEv, 80, '甲乙丙'), null, 'snapshot 重放 → 不是正文到达（null）');
  eq(deliveryObservationOf(deltaThinkEv, 90), null, 'thinking delta → 不是正文到达（null）');

  // —— Tracker 必须保留 revision 标记（丢了会把整段修订误判成累计快照） ——
  const tracker = createDeliveryTracker();
  tracker.observe({ at: 0, kind: 'open', chars: 0 });
  tracker.observe({ at: 100, kind: 'patch', chars: 5 });
  tracker.observe({ at: 300, kind: 'patch', chars: 7, revision: true });
  const revSummary = tracker.summary();
  eq(revSummary.mode, 'revision', 'Tracker 保留 revision 标记 → 汇总为 revision');
  eq(revSummary.revisionEvents, 1, 'Tracker 汇总 revisionEvents = 1');
  eq(revSummary.deliveredChars, 12, 'Tracker 载荷 = 5 + 7');
}

/* ══════════ [12] 源码契约：事件语义唯一判据 + 节拍器 P1 ══════════ */
group('[12] 源码契约：事件语义唯一判据 + 节拍器 P1');
{
  const blocks = code('shared/blocks.ts');
  ok(hasLine(blocks, /export function textEventInfo\(ev: unknown\): TextEventInfo \| null/), 'shared/blocks 导出 textEventInfo（唯一判据）');
  ok(hasLine(blocks, /origin: 'open',/), 'textEventInfo 产出 origin=open');
  ok(hasLine(blocks, /semantics: 'append',/), 'textEventInfo 产出 semantics=append');
  ok(hasLine(blocks, /semantics: 'replace',/), 'textEventInfo 产出 semantics=replace');

  const meta = code('server/agents/runTimingMeta.ts');
  ok(hasLine(meta, /import \{ textEventInfo \} from '\.\.\/\.\.\/shared\/blocks'/), 'runTimingMeta 引入 textEventInfo');
  ok(hasLine(meta, /return textEventInfo\(event\) !== null;/), 'isFirstContentEvent 直接复用 textEventInfo');
  ok(!hasLine(meta, /channel === 'text'/), 'runTimingMeta 不再手写 channel === text 判据');

  const chat = code('src/hooks/useChat.ts');
  ok(hasLine(chat, /textEventInfo,/), 'useChat 引入 textEventInfo');
  ok(hasLine(chat, /if \(firstContentAt === null && textEventInfo\(data\) !== null\) \{/), 'useChat t3 判据走 textEventInfo');
  ok(
    hasLine(chat, /deliveryObservationOf\(data, Date\.now\(\), textOfBlocks\(blocks\)\)/),
    'useChat 交付观察带应用前全文（累计快照只计后缀）'
  );

  const delivery = code('src/lib/deliveryProfile.ts');
  ok(hasLine(delivery, /import \{ textEventInfo \} from '\.\.\/\.\.\/shared\/blocks'/), 'deliveryProfile 引入 textEventInfo');
  ok(hasLine(delivery, /const info = textEventInfo\(event\);/), 'deliveryObservationOf 走 textEventInfo');
  ok(!hasLine(delivery, /channel === 'text'/), 'deliveryProfile 不再手写 channel === text 判据');
  ok(hasLine(delivery, /revision: true/), 'Tracker 保留 revision 标记');

  const pacing = code('src/hooks/revealPacing.ts');
  ok(hasLine(pacing, /export const SMALL_BATCH_SPREAD_MS = 60;/), '小批量快车道 60ms 常量');
  ok(hasLine(pacing, /let next = Math\.max\(settled, Math\.ceil\(cursor - 1e-6\)\);/), '推进取整为 ceil（首帧可见）');
  ok(hasLine(pacing, /last && last\.at === at && last\.to === from/), '同拍到达合并判据');
}

/* ══════════ 收口 ══════════ */
console.log(`\n${pass}/${pass + fails.length} 通过`);
if (PROBE) {
  const expected = PROBE === 'no-classify-burst' ? 1 : PROBE === 'hard-jump' ? 3 : PROBE === 'floor-advance' ? 3 : 0;
  const worked = fails.length === expected;
  console.log(
    worked
      ? `探针生效：${PROBE} → ${fails.length} 条断言如期变红（${fails.join(' / ')}）`
      : `探针失效：期望 ${expected} 条变红，实际 ${fails.length} 条（${fails.join(' / ')}）`
  );
  process.exit(worked ? 0 : 1);
}
if (fails.length) {
  console.error(`\n失败：\n - ${fails.join('\n - ')}`);
  process.exit(1);
}
console.log('GATE:pass');
process.exit(0);
