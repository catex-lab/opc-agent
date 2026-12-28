/**
 * R-21 批 3：runHub 内存缓存未命中时的 v2 DB 投影回落。
 *
 * 背景：现有 `/api/runs/:runId/stream` 的回放源是 `runHub`（内存，30 分钟上限），
 * 长时断线或应用重启后 `replay()` 返回 null，前端只能退回重新拉会话。
 * 而 `run_events` 表按 seq 持久化了全部 `AgentEvent` —— 这正是持久回放源。
 *
 * 为什么不直接把 `/api/v2/runs/:id/stream` 的 AgentEvent 帧喂给前端：
 * 帧协议不同，且 run_events 不存 messageId / modelEffective / capabilities，
 * 逐帧等价不可保证（`after` 游标会错位、气泡会翻倍）。本模块按 v1 既有的
 * 「缓存滚出 → 发 snapshot 全量快照」语义，从 run_events 重建 RunProjector
 * 快照，再接实时投影流：前端协议零改动，且有了跨重启的持久化回落。
 *
 * 事实源只有一份：`run_events`；`runHub` 仍是热路径缓存，不新增平行台账。
 */
import { RunProjector, type RunMeta } from '../agents/projector.js';
import type { EventSource, RunEvent, RunStatus } from '../../shared/blocks.js';
import type { CapabilityProfile } from '../../shared/capabilities.js';
import { isTerminal } from './run-machine.js';
import type { RunState } from './types.js';
import type { RunService } from './service.js';
import type { RunRow } from './run-store.js';

export interface BlocksReplaySeed {
  row: RunRow;
  projector: RunProjector;
  /** 快照帧：seq 接在投影器已发帧之后，前端据此重置本地块并更新 after 游标 */
  snapshot: RunEvent;
  /** 从哪一个 run_events.seq 起接实时流（不重放已进快照的事件） */
  liveAfterSeq: number;
  terminal: boolean;
}

/** 把 v2 RunState 映射到 v1 RunEvent.run_end.status */
export function runStatusOf(state: RunState): RunStatus {
  if (state === 'completed') return 'ok';
  if (state === 'cancelled') return 'aborted';
  if (state === 'interrupted') return 'aborted';
  return 'error';
}

function metaOf(row: RunRow): RunMeta {
  const capabilities = (() => {
    if (!row.capabilitiesJson) return undefined;
    try {
      return JSON.parse(row.capabilitiesJson) as CapabilityProfile;
    } catch {
      return undefined;
    }
  })();
  return {
    runId: row.id,
    sessionId: row.sessionId ?? '',
    // 批 3 地基：message_id 在 run 开始时落 runs 表，重启后仍能绑定原气泡
    messageId: row.messageId ?? row.id,
    agentId: row.agentId ?? 'assistant',
    ...(row.modelEffective !== null && row.modelEffective !== undefined
      ? { modelEffective: row.modelEffective }
      : {}),
    ...(row.source ? { source: row.source as EventSource } : {}),
    ...(capabilities ? { capabilities } : {}),
  };
}

/**
 * 从 run_events 重建当前块快照。返回 null = run 不在 v2 台账里（老数据 / 夹具）。
 *
 * 终态 run 先把 finish() 收口进 projector.blockList，再发 snapshot + run_end，
 * 因此快照里的工具/思考块状态已是终态，前端不会留下永转的 spinner。
 */
export function seedBlocksReplay(service: RunService, runId: string): BlocksReplaySeed | null {
  const store = service.getStore();
  const row = store.get(runId);
  if (!row) return null;
  const projector = new RunProjector(metaOf(row));
  for (const e of store.eventsAfter(runId, 0)) projector.push(e.event);
  const liveAfterSeq = row.lastEventSeq;
  const terminal = isTerminal(row.state) || !service.isLive(runId);
  if (terminal) {
    projector.finish(runStatusOf(row.state));
  }
  const snapshot: RunEvent = {
    seq: projector.lastSeq + 1,
    runId,
    type: 'snapshot',
    blocks: [...projector.blockList],
  };
  return { row, projector, snapshot, liveAfterSeq, terminal };
}

/** 终态收尾帧（snapshot 之后发，seq 紧接其后） */
export function terminalEndFrame(seed: BlocksReplaySeed): RunEvent {
  return {
    seq: seed.snapshot.seq + 1,
    runId: seed.row.id,
    type: 'run_end',
    status: runStatusOf(seed.row.state),
  };
}

/**
 * 接实时投影流：从快照之后的 run_events.seq 起订阅，返回退订函数。
 * 写失败（listener 返回 false）时 service 会自退订，路由侧据此收口连接。
 */
export function subscribeLiveBlocks(
  service: RunService,
  seed: BlocksReplaySeed,
  onFrame: (ev: RunEvent) => boolean
): () => void {
  // 快照占了一个 seq，后续实时帧整体 +1，避免与 snapshot.seq 撞号
  const seqOffset = seed.snapshot.seq - seed.projector.lastSeq;
  const send = (ev: RunEvent): boolean => onFrame({ ...ev, seq: ev.seq + seqOffset });
  return service.subscribe(seed.row.id, seed.liveAfterSeq, msg => {
    if (msg.kind === 'event') {
      for (const ev of seed.projector.push(msg.event)) {
        if (!send(ev)) return false;
        if (ev.type === 'run_end') return false;
      }
      return true;
    }
    if (!isTerminal(msg.state)) return true;
    const status = runStatusOf(msg.state);
    const { closes, end } = seed.projector.finish(status);
    for (const ev of closes) {
      if (!send(ev)) return false;
    }
    const finalFrame: RunEvent = {
      seq: end.seq,
      runId: seed.row.id,
      type: 'run_end',
      status,
    };
    send(finalFrame);
    return false;
  });
}
