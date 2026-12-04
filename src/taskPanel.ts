/**
 * 群聊任务面板的派生契约（C4 期三）。
 *
 * ## 为什么单独一层
 * 面板要显示的「任务 / 负责人 / 状态 / 工作区 / 待审查变更数」散在三处：
 * group_tasks 台账、group_workspaces 槽位、内存里的 run 运行态。把它们
 * 归一成一组面板行，是纯函数，闸门不启浏览器就能钉死状态映射；UI 只画。
 *
 * ## 五个状态与期一 status 对齐（别再发明第二套）
 *   pending  —— 台账建了但没开跑（待确认）
 *   running  —— 有活跃 run（运行中）
 *   review   —— 编排结束落 pending_review（待审查）
 *   done     —— completed（已完成）
 *   blocked  —— blocked / stopped / 冲突失败（受阻）
 */

/** 与期一 group_tasks.status 同源 */
export type GroupTaskStatus = 'running' | 'pending_review' | 'completed' | 'blocked' | 'stopped';

/** 与期一 group_workspaces.status 同源 */
export type GroupWorkspaceStatus =
  | 'active'
  | 'pending_review'
  | 'merged'
  | 'conflict'
  | 'failed'
  | 'abandoned';

/** 面板对外只暴露这五档，UI 与闸门共用 */
export type TaskPanelState = 'pending' | 'running' | 'review' | 'done' | 'blocked';

export interface TaskSnapshot {
  id: string;
  title: string;
  status: GroupTaskStatus;
  memberIds: string[];
  orchestration?: string | null;
  worktreeEnabled?: boolean;
  autoMerge?: boolean;
  createdAt?: string;
  updatedAt?: string;
}

export interface WorkspaceSnapshot {
  agentId: string;
  status: GroupWorkspaceStatus;
  branch?: string;
  dir?: string;
  /** 已改动文件数（changes 数组长度，缺失按 0） */
  changeCount?: number;
  taskId?: string | null;
}

export interface TaskPanelRow {
  id: string;
  title: string;
  state: TaskPanelState;
  /** 负责成员 id（按台账顺序） */
  agentIds: string[];
  /** 待审查变更数（只对 review/有槽位的行有意义） */
  pendingChanges: number;
  /** 是否有并行隔离槽位 */
  hasWorktree: boolean;
  /** 冲突/失败成员 id，用于「受阻」行点名 */
  failedAgents: string[];
}

/**
 * 台账状态 → 面板五态。
 *
 * 注意 stopped 归 blocked 而不是 done：用户主动停下，任务并没有完成，
 * 归到「已完成」会让用户以为产出齐了。
 */
export function taskStateOf(status: GroupTaskStatus): TaskPanelState {
  switch (status) {
    case 'running':
      return 'running';
    case 'pending_review':
      return 'review';
    case 'completed':
      return 'done';
    case 'blocked':
    case 'stopped':
      return 'blocked';
    default:
      return 'pending';
  }
}

/** 槽位状态是否算「受阻」（冲突/失败），合并/放弃/活跃都不算 */
export function workspaceBlocked(status: GroupWorkspaceStatus): boolean {
  return status === 'conflict' || status === 'failed';
}

/**
 * 把快照归一成面板行。
 *
 * - 按台账顺序输出（新→旧由调用方决定，这里不改序）
 * - 每行的 pendingChanges 只数「待审查」槽位的改动，已合并的不再提醒
 * - 没有对应槽位的任务 pendingChanges=0、hasWorktree=false
 */
export function buildTaskRows(
  tasks: readonly TaskSnapshot[],
  workspaces: readonly WorkspaceSnapshot[]
): TaskPanelRow[] {
  const byTask = new Map<string, WorkspaceSnapshot[]>();
  const orphan: WorkspaceSnapshot[] = [];
  for (const ws of workspaces) {
    if (ws.taskId) {
      const list = byTask.get(ws.taskId) ?? [];
      list.push(ws);
      byTask.set(ws.taskId, list);
    } else {
      orphan.push(ws);
    }
  }

  return tasks.map(task => {
    const slots = byTask.get(task.id) ?? [];
    const pendingChanges = slots
      .filter(s => s.status === 'pending_review')
      .reduce((sum, s) => sum + (s.changeCount ?? 0), 0);
    const failedAgents = slots
      .filter(s => workspaceBlocked(s.status))
      .map(s => s.agentId);
    return {
      id: task.id,
      title: task.title,
      state: taskStateOf(task.status),
      agentIds: [...task.memberIds],
      pendingChanges,
      hasWorktree: slots.length > 0 || !!task.worktreeEnabled,
      failedAgents,
    };
  });
}

/** 面板顶部的汇总（总控条用）：各态计数 + 待审查变更总数 */
export function summarizeTaskRows(rows: readonly TaskPanelRow[]): {
  total: number;
  running: number;
  review: number;
  done: number;
  blocked: number;
  pendingChanges: number;
} {
  const acc = { total: rows.length, running: 0, review: 0, done: 0, blocked: 0, pendingChanges: 0 };
  for (const row of rows) {
    if (row.state === 'running') acc.running += 1;
    else if (row.state === 'review') acc.review += 1;
    else if (row.state === 'done') acc.done += 1;
    else if (row.state === 'blocked') acc.blocked += 1;
    acc.pendingChanges += row.pendingChanges;
  }
  return acc;
}
