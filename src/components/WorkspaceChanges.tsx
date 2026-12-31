/**
 * 全局 Git Diff 审查面板（Changes 标签，2026-12-30）。
 * 复用现有 `DiffView.tsx` 渲染 `shared/trace.ts` 的 `DiffHunk[]`。
 */
import { useCallback, useEffect, useState } from 'react';
import { GitBranch, RefreshCw, RotateCcw, Check } from 'lucide-react';
import { DiffView } from './DiffView';
import { api } from '../api';
import { COMPOSER_QUOTE_EVENT } from './composer/composerModel';
import type { DiffHunk, DiffLine } from '../../shared/trace';

type GitFileStatus = 'M' | 'A' | 'D' | 'R' | 'C' | 'U' | '??';

interface GitChangedFile {
  path: string;
  oldPath?: string;
  status: GitFileStatus;
  staged: boolean;
  unstaged: boolean;
  additions: number;
  deletions: number;
  isBinary: boolean;
}

interface GitStatusSummary {
  isRepo: boolean;
  repoRoot: string | null;
  branch: string | null;
  headSha: string | null;
  baseSha: string | null;
  isWorktree: boolean;
  dirtyCount: number;
  files: GitChangedFile[];
}

interface GitFileDiffResult {
  path: string;
  mode: 'working' | 'staged' | 'vs-base';
  isBinary: boolean;
  truncated: boolean;
  hunks: DiffHunk[];
  rawPatch?: string;
}

interface WorkspaceChangesProps {
  sessionId: string;
  cwd?: string | null;
}

const STATUS_COLOR: Record<GitFileStatus, string> = {
  M: 'var(--td-warning-color)',
  A: 'var(--td-success-color)',
  D: 'var(--td-error-color)',
  R: 'var(--td-brand-color)',
  C: 'var(--td-brand-color)',
  U: 'var(--td-error-color)',
  '??': 'var(--td-success-color)',
};

export function WorkspaceChanges({ sessionId, cwd }: WorkspaceChangesProps) {
  const [status, setStatus] = useState<GitStatusSummary | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [mode, setMode] = useState<'working' | 'staged' | 'vs-base'>('working');
  const [diff, setDiff] = useState<GitFileDiffResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [diffLoading, setDiffLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [commitMsg, setCommitMsg] = useState('');
  const [committing, setCommitting] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const loadStatus = useCallback(async () => {
    if (!sessionId || !cwd) {
      setStatus(null);
      setSelected(null);
      setDiff(null);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const res = await api.get(`/api/sessions/${encodeURIComponent(sessionId)}/git/status`);
      if (!res.ok) {
        const body = await res.json().catch(() => ({})) as { error?: string };
        throw new Error(body.error || '读取 Git 状态失败');
      }
      const data = (await res.json()) as GitStatusSummary;
      setStatus(data);
      if (data.files.length === 0) {
        setSelected(null);
        setDiff(null);
      } else if (!selected || !data.files.some(f => f.path === selected)) {
        setSelected(data.files[0].path);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : '读取 Git 状态失败');
    } finally {
      setLoading(false);
    }
  }, [sessionId, cwd, selected]);

  const loadDiff = useCallback(async (filePath: string, diffMode: 'working' | 'staged' | 'vs-base') => {
    setDiffLoading(true);
    try {
      const qs = new URLSearchParams({ path: filePath, mode: diffMode });
      const res = await api.get(
        `/api/sessions/${encodeURIComponent(sessionId)}/git/diff?${qs.toString()}`
      );
      if (!res.ok) {
        const body = await res.json().catch(() => ({})) as { error?: string };
        throw new Error(body.error || '读取 Diff 失败');
      }
      const data = (await res.json()) as GitFileDiffResult;
      setDiff(data);
    } catch (e) {
      setError(e instanceof Error ? e.message : '读取 Diff 失败');
      setDiff(null);
    } finally {
      setDiffLoading(false);
    }
  }, [sessionId]);

  useEffect(() => {
    void loadStatus();
  }, [sessionId, cwd]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (selected) void loadDiff(selected, mode);
  }, [selected, mode, loadDiff]);

  const handleToggleStage = async (file: GitChangedFile) => {
    try {
      const endpoint = file.staged ? 'unstage' : 'stage';
      const res = await api.post(`/api/sessions/${encodeURIComponent(sessionId)}/git/${endpoint}`, {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ paths: [file.path] }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({})) as { error?: string };
        throw new Error(body.error || '操作暂存区失败');
      }
      await loadStatus();
      if (selected === file.path) await loadDiff(file.path, mode);
    } catch (e) {
      setError(e instanceof Error ? e.message : '操作暂存区失败');
    }
  };

  const handleRevert = async (file: GitChangedFile) => {
    if (!window.confirm(`确定丢弃 ${file.path} 的未暂存改动？此操作不可撤销。`)) return;
    try {
      const res = await api.post(`/api/sessions/${encodeURIComponent(sessionId)}/git/revert`, {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: file.path }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({})) as { error?: string };
        throw new Error(body.error || '丢弃改动失败');
      }
      setNotice(`已丢弃：${file.path}`);
      await loadStatus();
    } catch (e) {
      setError(e instanceof Error ? e.message : '丢弃改动失败');
    }
  };

  /**
   * 行级批注（2026-12-30）：把「文件:行号」与该行原文作为引用卡回填到输入框，
   * 正文留给用户写批注；发送时由 buildMessage 拼成 `[引用 · 文件:行号]`。
   */
  const handleAnnotateLine = useCallback(
    (line: DiffLine) => {
      if (!diff?.path || !line.text.trim()) return;
      const lineNo = line.newLine ?? line.oldLine;
      const source = lineNo ? `${diff.path}:${lineNo}` : diff.path;
      window.dispatchEvent(
        new CustomEvent(COMPOSER_QUOTE_EVENT, { detail: { text: line.text, source } })
      );
      setNotice(`已带入输入框：${source}，可直接写批注`);
    },
    [diff?.path]
  );

  const handleCommit = async () => {
    const msg = commitMsg.trim();
    if (!msg) return;
    setCommitting(true);
    setError(null);
    setNotice(null);
    try {
      const hasStaged = Boolean(status?.files.some(f => f.staged));
      const r = await api.post(`/api/sessions/${encodeURIComponent(sessionId)}/git/commit`, {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          message: msg,
          stageAll: !hasStaged,
        }),
      });
      if (!r.ok) {
        const body = await r.json().catch(() => ({})) as { error?: string };
        throw new Error(body.error || '提交失败');
      }
      const res = (await r.json()) as { sha: string; summary: string };
      setCommitMsg('');
      setNotice(`已提交到本地（${res.sha.slice(0, 7)}），未自动 push`);
      await loadStatus();
    } catch (e) {
      setError(e instanceof Error ? e.message : '提交失败');
    } finally {
      setCommitting(false);
    }
  };

  if (!cwd) {
    return (
      <div className="flex flex-1 items-center justify-center px-6 text-center text-caption" style={{ color: 'var(--td-text-color-secondary)' }}>
        当前会话未绑定工作目录
      </div>
    );
  }

  if (status && !status.isRepo) {
    return (
      <div className="flex flex-1 items-center justify-center px-6 text-center text-caption" style={{ color: 'var(--td-text-color-secondary)' }}>
        当前目录不是 Git 仓库，无法查看改动
      </div>
    );
  }

  return (
    <div className="flex flex-1 flex-col min-h-0" data-workspace-changes>
      {/* 顶部工具条 */}
      <div
        className="flex shrink-0 items-center justify-between gap-2 px-2.5 py-1.5 text-caption"
        style={{ borderBottom: '1px solid var(--tc-hairline)', color: 'var(--td-text-color-secondary)' }}
      >
        <div className="flex min-w-0 items-center gap-1.5">
          <GitBranch size={12} />
          <span className="truncate" style={{ color: 'var(--td-text-color-primary)' }}>
            {status?.branch || '—'}
          </span>
          {status?.isWorktree && (
            <span className="rounded px-1 py-0.5 text-caption" style={{ backgroundColor: 'var(--tc-hover-chrome)' }}>
              隔离
            </span>
          )}
          <span className="shrink-0">({status?.dirtyCount ?? 0})</span>
        </div>
        <div className="flex items-center gap-1">
          {status?.baseSha && (
            <button
              type="button"
              onClick={() => setMode(m => (m === 'vs-base' ? 'working' : 'vs-base'))}
              className="rounded px-1.5 py-0.5 text-caption"
              style={{
                backgroundColor: mode === 'vs-base' ? 'var(--tc-hover-chrome)' : 'transparent',
                color: mode === 'vs-base' ? 'var(--td-text-color-primary)' : 'var(--td-text-color-secondary)',
              }}
            >
              {mode === 'vs-base' ? '相对基线' : '工作区'}
            </button>
          )}
          <button
            type="button"
            data-tip="刷新改动"
            onClick={() => void loadStatus()}
            className="rounded p-1 hover:opacity-80"
            disabled={loading}
          >
            <RefreshCw size={12} className={loading ? 'animate-spin' : ''} />
          </button>
        </div>
      </div>

      {error && (
        <div className="shrink-0 px-2.5 py-1 text-caption" style={{ color: 'var(--td-error-color)' }}>
          {error}
        </div>
      )}
      {notice && (
        <div className="shrink-0 px-2.5 py-1 text-caption" style={{ color: 'var(--td-success-color)' }}>
          {notice}
        </div>
      )}

      {/* 文件列表 */}
      <div
        className="max-h-44 shrink-0 overflow-y-auto"
        style={{ borderBottom: '1px solid var(--tc-hairline)' }}
      >
        {status && status.files.length === 0 ? (
          <div className="px-3 py-4 text-center text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
            工作区干净，暂无改动
          </div>
        ) : (
          status?.files.map(file => {
            const active = selected === file.path;
            return (
              <div
                key={file.path}
                onClick={() => setSelected(file.path)}
                className="group flex cursor-pointer items-center gap-1.5 px-2.5 py-1 text-caption"
                style={{
                  backgroundColor: active ? 'var(--tc-hover-chrome)' : 'transparent',
                  color: active ? 'var(--td-text-color-primary)' : 'var(--td-text-color-secondary)',
                }}
              >
                <button
                  type="button"
                  data-tip={file.staged ? '取消暂存' : '暂存'}
                  onClick={e => {
                    e.stopPropagation();
                    void handleToggleStage(file);
                  }}
                  className="flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded border"
                  style={{ borderColor: 'var(--tc-hairline)' }}
                >
                  {file.staged && <Check size={10} />}
                </button>
                <span className="w-4 shrink-0 text-center font-mono text-caption" style={{ color: STATUS_COLOR[file.status] }}>
                  {file.status}
                </span>
                <span className="min-w-0 flex-1 truncate">{file.path}</span>
                <span className="shrink-0 font-mono text-caption" style={{ color: 'var(--td-success-color)' }}>
                  +{file.additions}
                </span>
                <span className="shrink-0 font-mono text-caption" style={{ color: 'var(--td-error-color)' }}>
                  -{file.deletions}
                </span>
                <button
                  type="button"
                  data-tip="丢弃改动"
                  onClick={e => {
                    e.stopPropagation();
                    void handleRevert(file);
                  }}
                  className="hidden shrink-0 rounded p-0.5 group-hover:inline-flex"
                >
                  <RotateCcw size={11} />
                </button>
              </div>
            );
          })
        )}
      </div>

      {/* Diff 详情（复用 DiffView） */}
      <div className="flex-1 overflow-auto p-2 text-caption">
        {diffLoading ? (
          <div className="py-4 text-center" style={{ color: 'var(--td-text-color-placeholder)' }}>
            加载 Diff…
          </div>
        ) : diff?.isBinary ? (
          <div className="py-4 text-center" style={{ color: 'var(--td-text-color-secondary)' }}>
            二进制文件，无法显示行级 Diff
          </div>
        ) : diff && diff.hunks.length > 0 ? (
          <>
            {diff.truncated && (
              <div className="mb-1 text-caption" style={{ color: 'var(--td-warning-color)' }}>
                Diff 超过上限，已截断显示
              </div>
            )}
            <DiffView hunks={diff.hunks} onAnnotateLine={handleAnnotateLine} />
          </>
        ) : selected ? (
          <div className="py-4 text-center" style={{ color: 'var(--td-text-color-placeholder)' }}>
            当前模式下无差异
          </div>
        ) : null}
      </div>

      {/* 本地提交栏（绝不自动 push） */}
      <div
        className="flex shrink-0 flex-col gap-1.5 p-2"
        style={{ borderTop: '1px solid var(--tc-hairline)' }}
      >
        <input
          type="text"
          value={commitMsg}
          onChange={e => setCommitMsg(e.target.value)}
          onKeyDown={e => {
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) void handleCommit();
          }}
          placeholder="输入提交信息（仅本地提交，不自动 push）"
          className="w-full rounded px-2 py-1 text-caption outline-none"
          style={{
            backgroundColor: 'var(--tc-hover-chrome)',
            color: 'var(--td-text-color-primary)',
            border: '1px solid var(--tc-hairline)',
          }}
        />
        <button
          type="button"
          onClick={() => void handleCommit()}
          disabled={committing || !commitMsg.trim() || !status?.dirtyCount}
          className="rounded px-2 py-1 text-caption font-medium disabled:opacity-50"
          style={{
            backgroundColor: 'var(--td-brand-color)',
            color: 'var(--tc-on-brand)',
          }}
        >
          {committing ? '提交中…' : '提交到本地'}
        </button>
      </div>
    </div>
  );
}
