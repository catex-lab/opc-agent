/**
 * M2 编排检查点：把 `checkpoints.ts` 的 git 隐藏 ref 快照能力接到「每一棒」。
 *
 * ## 与消息级检查点的边界
 *
 * `checkpoints.ts` 的 createCheckpoint/restoreFiles 是**文件层原语**，不认
 * 「编排」「槽位」这些概念。这一层只补三件它不该知道的事：
 *   1. 与台账同一 id 落库（谁、哪一棒、哪个阶段）；
 *   2. 异步 git 结果回填（成功/不支持/失败都留痕，绝不删行）；
 *   3. 按 id 回滚时校验归属与可用状态，并**明确不回滚对话**。
 *
 * ref 命名空间仍由 `checkpoints.ts` 统一分配 —— 编排点与手动点共用同一条
 * ref 序列，两边都不会撞号。
 */
import * as db from './db.js';
import { createCheckpoint, restoreFiles } from './checkpoints.js';

export interface CaptureInput {
  /** 与台账行同一个 id */
  checkpointId: string;
  sessionId: string;
  /** 这一棒实际落盘的目录（编排槽位是 worktree，不是会话 cwd） */
  cwd: string;
  label: string;
}

/**
 * 快照失败绝不抛给编排链路：回滚点是观测/兜底能力，不能让已经跑完的一棒
 * 因为 git 不可用而变成失败。失败原因落进库里，UI 能如实显示。
 */
export async function captureOrchestrationCheckpoint(input: CaptureInput): Promise<void> {
  if (!input.cwd) {
    db.updateOrchestrationCheckpoint(input.checkpointId, {
      status: 'unsupported',
      reason: '这一棒没有绑定工作目录，无法创建回滚点',
    });
    return;
  }
  try {
    const snap = await createCheckpoint(input.sessionId, input.cwd, input.label);
    if (!snap.supported) {
      db.updateOrchestrationCheckpoint(input.checkpointId, {
        status: 'unsupported',
        reason: snap.reason ?? '当前目录不支持快照',
      });
      return;
    }
    db.updateOrchestrationCheckpoint(input.checkpointId, {
      status: 'ok',
      ref: snap.ref ?? null,
      commitSha: snap.commit ?? null,
    });
  } catch (e) {
    db.updateOrchestrationCheckpoint(input.checkpointId, {
      status: 'failed',
      reason: (e as Error)?.message || '快照过程异常',
    });
  }
}

export interface OrchestrationRestoreResult {
  ok: boolean;
  reason?: string;
  checkpointId: string;
  ref?: string;
  /** 编排回滚只恢复文件；对话不续接也不截断，见模块头注释 */
  conversationRewound: false;
}

/**
 * 按检查点回滚文件。
 *
 * 不 fork 会话、不动消息、不删台账：编排回滚回答的是「这一棒改坏了什么」，
 * 而不是「把对话也倒回去」。各家 SDK 都没有对话 rewind 原语，假装做了才是
 * 虚假承诺；这里只做能做的那件事，并在返回值里明说没做另一件。
 */
export async function restoreOrchestrationCheckpoint(
  sessionId: string,
  checkpointId: string
): Promise<OrchestrationRestoreResult> {
  const cp = db.getOrchestrationCheckpoint(sessionId, checkpointId);
  if (!cp) {
    return { ok: false, reason: '检查点不存在或不属于该会话', checkpointId, conversationRewound: false };
  }
  if (cp.status !== 'ok' || !cp.ref) {
    return {
      ok: false,
      reason: cp.reason ?? '这一棒没有可用的回滚点',
      checkpointId,
      conversationRewound: false,
    };
  }
  const cwd = cp.cwd || db.getSession(sessionId)?.cwd || '';
  if (!cwd) {
    return { ok: false, reason: '该检查点没有绑定工作目录', checkpointId, conversationRewound: false };
  }
  const restored = await restoreFiles(sessionId, cwd, cp.ref);
  if (!restored.ok) {
    return { ok: false, reason: restored.reason, checkpointId, ref: cp.ref, conversationRewound: false };
  }
  return { ok: true, checkpointId, ref: cp.ref, conversationRewound: false };
}
