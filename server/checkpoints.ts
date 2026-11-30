/**
 * 会话检查点（C4）—— git 隐藏 ref 快照 + 分支回滚。
 *
 * ## 语义（诚实第一）
 *
 * 「回到这一步」= 三件事同时成立才算成功：
 *   1. 用户文件恢复到快照时刻（`git restore --no-overlay`，不移动 HEAD）；
 *   2. 对话生成**新分支会话**（`sdk_session_id: null`——旧上下文不续接，
 *      resume 复用旧上下文 = 假回滚，这正是 T3 Code 审查 §5 的教训）；
 *   3. 原会话轨迹完整保留。
 *
 * agent 对话本身无法 rewind（各家 CLI/SDK 都没有这个原语），所以本模块
 * **不做**「对话回到过去」：凡是做不了的事，端点明说原因并拒绝，绝不假装成功。
 *
 * ## 安全边界
 *
 * - 快照写入 `refs/opc/checkpoints/<sessionId>/<n>` 隐藏 ref——**不碰用户分支**，
 *   不产生可见 commit，不 push（本仓无任何网络 git）。
 * - 打快照用 `GIT_INDEX_FILE` 临时 index：不污染用户正在用的暂存区。
 * - 排除 node_modules / .env*：快照不是备份工具，秘密不走机器通道。
 * - 非 git 目录：`supported:false` + 人话原因，调用方不得降级假装。
 */
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import { git, isGitWorkTree } from './worktree.js';
import * as db from './db.js';
import type { CapabilityBlock } from '../shared/blocks.js';

const REF_PREFIX = 'refs/opc/checkpoints';
/** commit-tree 的兜底身份：写死本机配置等于替用户做主，用 -c 临时注入 */
const GIT_IDENTITY = ['-c', 'user.name=opc-checkpoint', '-c', 'user.email=opc-checkpoint@local'];
/** 快照排除表（与 worktree.ts 的水合排除同一立场：秘密不走机器通道） */
const SNAPSHOT_EXCLUDES = [
  ':(exclude,top)node_modules',
  ':(exclude,top).env',
  ':(exclude,top).env.*',
];

export interface CheckpointResult {
  supported: boolean;
  ref?: string;
  commit?: string;
  label?: string;
  messageId?: string;
  reason?: string;
}

export interface RestoreResult {
  ok: boolean;
  reason?: string;
  /** 回滚产生的分支会话 id（文件恢复 + 分支两件事都成了才有值） */
  forkedSessionId?: string;
}

function refFor(sessionId: string, seq: number): string {
  return `${REF_PREFIX}/${sessionId}/${seq}`;
}

async function nextSeq(sessionId: string, cwd: string): Promise<number> {
  const r = await git(['for-each-ref', '--format=%(refname)', `${REF_PREFIX}/${sessionId}`], cwd);
  return r.stdout.trim().split('\n').filter(Boolean).length + 1;
}

async function topLevel(cwd: string): Promise<string | null> {
  const r = await git(['rev-parse', '--show-toplevel'], cwd);
  return r.ok && r.stdout.trim() ? r.stdout.trim() : null;
}

/**
 * 在隐藏 ref 里创建一个只读快照。工作区状态 = 此刻的全部被跟踪/未跟踪文件
 * （排除表之外），经临时 index → write-tree → commit-tree → update-ref。
 */
export async function createCheckpoint(
  sessionId: string,
  cwd: string,
  label: string
): Promise<CheckpointResult> {
  if (!(await isGitWorkTree(cwd))) {
    return { supported: false, reason: '该目录不是 git 工作树，无法创建检查点（不做降级假快照）' };
  }
  const root = await topLevel(cwd);
  if (!root) return { supported: false, reason: '无法定位仓库根目录' };

  // 临时 index：快照读的是「此刻工作区」，但不该动用户正在用的暂存区
  const tmpIndex = path.join(os.tmpdir(), `opc-ckpt-${randomUUID().slice(0, 8)}`);
  const indexEnv = { GIT_INDEX_FILE: tmpIndex };
  try {
    // autocrlf=false：快照/恢复必须字节级保真——autocrlf 会在 restore 时把
    // LF 改写成 CRLF，逐字节对比就会发现「命令成功但内容变了」
    const added = await git(
      ['-c', 'core.autocrlf=false', 'add', '-A', '--', '.', ...SNAPSHOT_EXCLUDES],
      root,
      indexEnv
    );
    if (!added.ok) return { supported: false, reason: `快照写入失败：${added.stderr.trim().slice(0, 200)}` };
    const tree = await git(['write-tree'], root, indexEnv);
    if (!tree.ok) return { supported: false, reason: `快照树构建失败：${tree.stderr.trim().slice(0, 200)}` };
    const commit = await git(
      [...GIT_IDENTITY, 'commit-tree', tree.stdout.trim(), '-m', `opc checkpoint: ${label}`],
      root
    );
    if (!commit.ok) return { supported: false, reason: `快照提交失败：${commit.stderr.trim().slice(0, 200)}` };

    const seq = await nextSeq(sessionId, root);
    const ref = refFor(sessionId, seq);
    const upd = await git(['update-ref', ref, commit.stdout.trim()], root);
    if (!upd.ok) return { supported: false, reason: `隐藏 ref 写入失败：${upd.stderr.trim().slice(0, 200)}` };

    return { supported: true, ref, commit: commit.stdout.trim(), label };
  } finally {
    try { await fs.unlink(tmpIndex); } catch { /* 临时 index 清理失败不影响结果 */ }
  }
}

/** ref 是否真实存在且属于该会话（防跨会话恢复别的 ref） */
async function verifyRef(sessionId: string, ref: string, cwd: string): Promise<string | null> {
  if (!ref.startsWith(`${REF_PREFIX}/${sessionId}/`)) {
    return 'ref 不属于该会话，拒绝跨会话恢复';
  }
  const r = await git(['rev-parse', '--verify', `${ref}^{commit}`], cwd);
  // 校验通过必须返回 null（0 哨兵）——返回 sha 会被误当成失败原因
  return r.ok ? null : `ref 无法解析：${r.stderr.trim().slice(0, 160)}`;
}

/**
 * 恢复文件到快照态。只动 git 跟踪范围（--no-overlay 会删掉 ref 里不存在的
 * 被跟踪文件），未跟踪杂物保留并如实告知；绝不 reset --hard（那会移动用户 HEAD）。
 */
export async function restoreFiles(sessionId: string, cwd: string, ref: string): Promise<RestoreResult> {
  if (!(await isGitWorkTree(cwd))) {
    return { ok: false, reason: '该目录不是 git 工作树，拒绝恢复（不做降级假恢复）' };
  }
  const root = await topLevel(cwd);
  if (!root) return { ok: false, reason: '无法定位仓库根目录' };
  const bad = await verifyRef(sessionId, ref, root);
  if (bad) return { ok: false, reason: bad };

  const r = await git(
    ['-c', 'core.autocrlf=false', 'restore', `--source=${ref}`, '--no-overlay', '--worktree', '--staged', '--', ':/'],
    root
  );
  if (!r.ok) return { ok: false, reason: `恢复失败：${r.stderr.trim().slice(0, 200)}` };
  return { ok: true };
}

/** checkpoint 块 = CapabilityBlock 收窄到 kind:'checkpoint'（联合 kind 不能用 Extract） */
export type CheckpointBlock = Omit<CapabilityBlock, 'kind'> & { kind: 'checkpoint' };

/** 把 checkpoint 块追加到会话最后一条 assistant 消息（CheckpointStrip 的数据源） */
export function appendCheckpointBlock(
  sessionId: string,
  block: CheckpointBlock
): { ok: boolean; messageId?: string; reason?: string } {
  const messages = db.getMessagesBySession(sessionId);
  const lastAssistant = [...messages].reverse().find(m => m.role === 'assistant');
  if (!lastAssistant) return { ok: false, reason: '会话还没有可挂检查点的回复' };
  let blocks: unknown[] = [];
  try {
    blocks = lastAssistant.blocks ? (JSON.parse(lastAssistant.blocks) as unknown[]) : [];
  } catch {
    blocks = [];
  }
  blocks.push(block);
  db.updateMessage(lastAssistant.id, { blocks: JSON.stringify(blocks) });
  return { ok: true, messageId: lastAssistant.id };
}

export function newCheckpointBlockId(): string {
  return `checkpoint-${randomUUID().slice(0, 8)}`;
}
