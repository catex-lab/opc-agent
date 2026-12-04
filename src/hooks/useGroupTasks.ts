/**
 * 群聊任务面板的快照（C4 期三）。
 *
 * 只读拉取 /api/sessions/:id/group-tasks，归一成面板行。刷新时机：
 *   · 会话变化
 *   · 一轮结束（isStreaming 由 true→false）—— 编排收尾会落 pending_review，
 *     不重拉就看不到「待审查」这一态
 *   · 手动 refresh()
 *
 * 失败时保留上一次的行（不清空）：面板短暂拿不到快照，不该把用户已经
 * 看到的任务列表抹成空白。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../api';
import {
  buildTaskRows,
  summarizeTaskRows,
  type TaskPanelRow,
  type TaskSnapshot,
  type WorkspaceSnapshot,
} from '../taskPanel';

/** 后端是 snake_case（DB 列名），面板契约是 camelCase —— 必须显式映射，
 *  否则 task.memberIds 为 undefined，buildTaskRows 里展开会抛错被 catch 吞掉，
 *  表现就是「请求成功但一行都没有」。 */
interface RawTask {
  id: string;
  title: string;
  status: TaskSnapshot['status'];
  member_ids?: string[];
  orchestration?: string | null;
  worktree_enabled?: number;
  auto_merge?: number;
  created_at?: string;
  updated_at?: string;
}
interface RawWorkspace {
  agent_id: string;
  status: WorkspaceSnapshot['status'];
  branch?: string;
  dir?: string;
  changes?: unknown[];
  task_id?: string | null;
}
interface GroupTasksPayload {
  tasks?: RawTask[];
  workspaces?: RawWorkspace[];
}

function toTask(raw: RawTask): TaskSnapshot {
  return {
    id: raw.id,
    title: raw.title,
    status: raw.status,
    memberIds: Array.isArray(raw.member_ids) ? raw.member_ids : [],
    orchestration: raw.orchestration ?? null,
    worktreeEnabled: !!raw.worktree_enabled,
    autoMerge: !!raw.auto_merge,
    createdAt: raw.created_at,
    updatedAt: raw.updated_at,
  };
}

function toWorkspace(raw: RawWorkspace): WorkspaceSnapshot {
  return {
    agentId: raw.agent_id,
    status: raw.status,
    branch: raw.branch,
    dir: raw.dir,
    changeCount: Array.isArray(raw.changes) ? raw.changes.length : 0,
    taskId: raw.task_id ?? null,
  };
}

export function useGroupTasks(
  sessionId: string | null | undefined,
  isStreaming: boolean
): {
  rows: TaskPanelRow[];
  summary: ReturnType<typeof summarizeTaskRows>;
  loading: boolean;
  refresh: () => void;
} {
  const [rows, setRows] = useState<TaskPanelRow[]>([]);
  const [loading, setLoading] = useState(false);
  const aliveRef = useRef(true);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  const load = useCallback(async () => {
    if (!sessionId) {
      setRows([]);
      return;
    }
    setLoading(true);
    try {
      const res = await api.get(`/api/sessions/${sessionId}/group-tasks`);
      const payload = (await res.json()) as GroupTasksPayload;
      if (!aliveRef.current) return;
      const tasks = (payload.tasks ?? []).map(toTask);
      const workspaces = (payload.workspaces ?? []).map(toWorkspace);
      setRows(buildTaskRows(tasks, workspaces));
    } catch {
      /* 保留上一次的行，不把面板抹空 */
    } finally {
      if (aliveRef.current) setLoading(false);
    }
  }, [sessionId]);

  // 会话切换时立刻拉一次
  useEffect(() => {
    void load();
  }, [load]);

  // 一轮结束（true→false）再拉一次：收尾会落 pending_review
  const wasStreaming = useRef(isStreaming);
  useEffect(() => {
    if (wasStreaming.current && !isStreaming) void load();
    wasStreaming.current = isStreaming;
  }, [isStreaming, load]);

  return {
    rows,
    summary: summarizeTaskRows(rows),
    loading,
    refresh: () => void load(),
  };
}
