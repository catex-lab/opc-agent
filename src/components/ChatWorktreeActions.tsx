/**
 * ChatHeader 上的 Worktree 隔离徽标与操作菜单 + 「在终端续接」按钮（2026-12-30）。
 *
 * - 若当前会话启用了 Worktree：显示分支短名 + 改动数徽标，点击弹出菜单：
 *   查看改动 / 汇合回主仓（并清理） / 在终端续接 / 丢弃隔离。
 * - 若未启用 Worktree 但运行在桌面端（hasTerminal）：仍提供紧凑的「在终端续接」按钮。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { Tooltip } from 'tdesign-react';
import { GitBranch, GitMerge, TerminalSquare, Trash2, FileDiff } from 'lucide-react';
import { api } from '../api';
import { hasTerminal, startTerminalTab } from '../terminalPanel';

export const WORKSPACE_OPEN_TAB_EVENT = 'opc:workspace-open-tab';

export interface WorkspaceOpenTabDetail {
  tab: 'files' | 'changes' | 'browser' | 'terminal';
  tabId?: string;
}

interface SessionWorktreeState {
  enabled: boolean;
  isRepo: boolean;
  dir?: string;
  branch?: string;
  status?: string | null;
  changedFiles?: string[];
  aheadCommits?: number;
}

interface TerminalLaunchSpec {
  agentId: string;
  title: string;
  command: string;
  args: string[];
  cwd: string;
  resumed: boolean;
  unsupportedReason?: string;
}

interface ChatWorktreeActionsProps {
  sessionId: string;
  cwd: string;
  /** 若右侧工作区面板关闭，则调用它展开 */
  workspaceOpen?: boolean;
  onToggleWorkspace?: () => void;
}

function shortBranch(branch?: string): string {
  if (!branch) return 'worktree';
  return branch.replace(/^opc\/session-/, 'wt/');
}

function dispatchOpenTab(detail: WorkspaceOpenTabDetail) {
  window.dispatchEvent(new CustomEvent(WORKSPACE_OPEN_TAB_EVENT, { detail }));
}

export function ChatWorktreeActions({
  sessionId,
  cwd,
  workspaceOpen,
  onToggleWorkspace,
}: ChatWorktreeActionsProps) {
  const [wt, setWt] = useState<SessionWorktreeState | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const loadWorktree = useCallback(async () => {
    try {
      const res = await api.get(`/api/sessions/${encodeURIComponent(sessionId)}/worktree`);
      if (!res.ok) return;
      const data = (await res.json()) as SessionWorktreeState;
      setWt(data);
    } catch {
      /* ignore transient fetch failure */
    }
  }, [sessionId]);

  useEffect(() => {
    setWt(null);
    setMenuOpen(false);
    setNotice(null);
    void loadWorktree();
  }, [sessionId, cwd, loadWorktree]);

  useEffect(() => {
    if (!menuOpen) return;
    const onDown = (e: PointerEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
      }
    };
    document.addEventListener('pointerdown', onDown);
    return () => document.removeEventListener('pointerdown', onDown);
  }, [menuOpen]);

  const ensureWorkspaceOpen = () => {
    if (!workspaceOpen && onToggleWorkspace) onToggleWorkspace();
  };

  const handleOpenChanges = () => {
    setMenuOpen(false);
    ensureWorkspaceOpen();
    setTimeout(() => dispatchOpenTab({ tab: 'changes' }), 30);
  };

  const handleResumeInTerminal = async () => {
    setMenuOpen(false);
    setBusy(true);
    setNotice(null);
    try {
      const res = await api.get(`/api/sessions/${encodeURIComponent(sessionId)}/terminal-launch`);
      const body = (await res.json().catch(() => ({}))) as TerminalLaunchSpec & { error?: string };
      if (!res.ok) {
        window.alert(body.error || '无法在终端续接当前会话');
        return;
      }
      if (body.unsupportedReason || !body.command) {
        window.alert(body.unsupportedReason || '该 Agent 暂不支持独立终端交互界面');
        return;
      }
      const tabId = `agent-${sessionId.slice(0, 8)}`;
      const started = await startTerminalTab({
        tabId,
        cwd: body.cwd,
        kind: 'agent',
        title: body.resumed ? `${body.title} · 续接` : body.title,
        command: body.command,
        args: body.args,
      });
      if (!started.ok) {
        window.alert(started.error || '启动终端失败');
        return;
      }
      ensureWorkspaceOpen();
      setTimeout(() => dispatchOpenTab({ tab: 'terminal', tabId }), 30);
    } catch (e) {
      window.alert(e instanceof Error ? e.message : '启动终端失败');
    } finally {
      setBusy(false);
    }
  };

  const handleMerge = async () => {
    setMenuOpen(false);
    if (!window.confirm('确定将当前隔离工作树汇合回主仓？干净合并后将自动清理临时目录和分支（不会自动 push）。')) {
      return;
    }
    setBusy(true);
    setNotice(null);
    try {
      const res = await api.post(`/api/sessions/${encodeURIComponent(sessionId)}/worktree/merge`, {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      const body = (await res.json().catch(() => ({}))) as {
        kind?: string;
        files?: number | string[];
        reason?: string;
        error?: string;
      };
      if (body.kind === 'merged') {
        setNotice(`已汇合 ${typeof body.files === 'number' ? body.files : 0} 个文件并清理`);
        await loadWorktree();
      } else if (body.kind === 'clean') {
        setNotice('无新改动，已清理隔离工作树');
        await loadWorktree();
      } else if (body.kind === 'conflict') {
        const list = Array.isArray(body.files) ? body.files.join('\n') : '';
        window.alert(`合并存在冲突，已中止并保留现场：\n${list}`);
        await loadWorktree();
      } else {
        window.alert(body.reason || body.error || '汇合失败');
      }
    } finally {
      setBusy(false);
    }
  };

  const handleDiscard = async () => {
    setMenuOpen(false);
    if (!window.confirm('确定丢弃当前隔离工作树？')) return;
    setBusy(true);
    try {
      let res = await api.post(`/api/sessions/${encodeURIComponent(sessionId)}/worktree/discard`, {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ force: false }),
      });
      if (res.status === 409) {
        const body = (await res.json().catch(() => ({}))) as { changedFiles?: string[] };
        const filesText = body.changedFiles?.slice(0, 10).join('\n') || '';
        const force = window.confirm(`隔离工作树内存在未汇合改动：\n${filesText}\n\n确定强制丢弃并删除分支吗？`);
        if (!force) return;
        res = await api.post(`/api/sessions/${encodeURIComponent(sessionId)}/worktree/discard`, {
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ force: true }),
        });
      }
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        window.alert(body.error || '丢弃失败');
        return;
      }
      setNotice('已丢弃隔离工作树');
      await loadWorktree();
    } finally {
      setBusy(false);
    }
  };

  const canResume = hasTerminal();
  const changedCount = wt?.changedFiles?.length ?? 0;

  return (
    <div ref={menuRef} className="relative flex shrink-0 items-center gap-1" data-chat-worktree-actions>
      {wt?.enabled && (
        <>
          <button
            type="button"
            disabled={busy}
            onClick={() => setMenuOpen(o => !o)}
            data-worktree-badge
            title={`隔离工作树：${wt.branch || ''}${wt.status === 'conflict' ? '（有冲突）' : ''}`}
            className="flex h-6 items-center gap-1 rounded px-1.5 text-[11px] transition-colors hover:bg-[var(--tc-hover-chrome)] disabled:opacity-50"
            style={{
              backgroundColor: 'var(--tc-hover-chrome)',
              color:
                wt.status === 'conflict'
                  ? 'var(--td-error-color)'
                  : 'var(--td-text-color-secondary)',
            }}
          >
            <GitBranch size={12} />
            <span className="max-w-[90px] truncate font-mono">{shortBranch(wt.branch)}</span>
            {changedCount > 0 && <span className="shrink-0">({changedCount})</span>}
          </button>

          {menuOpen && (
            <div
              className="absolute right-0 top-7 z-40 min-w-[180px] rounded-lg p-1 shadow-lg"
              style={{
                backgroundColor: 'var(--tc-surface-elevated, var(--tc-surface-content))',
                border: '1px solid var(--tc-hairline)',
              }}
            >
              <button
                type="button"
                onClick={handleOpenChanges}
                className="flex w-full items-center gap-2 rounded px-2.5 py-1.5 text-left text-caption hover:bg-[var(--tc-hover-chrome)]"
              >
                <FileDiff size={13} />
                查看改动
              </button>
              <button
                type="button"
                onClick={() => void handleMerge()}
                className="flex w-full items-center gap-2 rounded px-2.5 py-1.5 text-left text-caption hover:bg-[var(--tc-hover-chrome)]"
              >
                <GitMerge size={13} />
                汇合回主仓（并清理）
              </button>
              {canResume && (
                <button
                  type="button"
                  onClick={() => void handleResumeInTerminal()}
                  className="flex w-full items-center gap-2 rounded px-2.5 py-1.5 text-left text-caption hover:bg-[var(--tc-hover-chrome)]"
                >
                  <TerminalSquare size={13} />
                  在终端续接
                </button>
              )}
              <button
                type="button"
                onClick={() => void handleDiscard()}
                className="flex w-full items-center gap-2 rounded px-2.5 py-1.5 text-left text-caption hover:bg-[var(--tc-hover-chrome)]"
                style={{ color: 'var(--td-error-color)' }}
              >
                <Trash2 size={13} />
                丢弃隔离
              </button>
            </div>
          )}
        </>
      )}

      {canResume && !wt?.enabled && (
        <Tooltip content="在终端续接当前会话">
          <button
            type="button"
            disabled={busy}
            onClick={() => void handleResumeInTerminal()}
            aria-label="在终端续接"
            data-resume-in-terminal
            className="tc-header-action transition-colors hover:bg-[var(--tc-hover-chrome)] disabled:opacity-50"
            style={{ color: 'var(--td-text-color-secondary)' }}
          >
            <TerminalSquare size={14} />
          </button>
        </Tooltip>
      )}

      {notice && (
        <span className="shrink-0 text-[11px]" style={{ color: 'var(--td-success-color)' }}>
          {notice}
        </span>
      )}
    </div>
  );
}
