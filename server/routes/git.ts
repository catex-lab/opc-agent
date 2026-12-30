/**
 * 全局 Git Diff 审查路由（2026-12-30）。
 *
 * 全部路由按 `:id` 在服务端反查会话与 `effectiveCwd`，不接受前端直接传入任意路径。
 */
import type { Express } from 'express';
import * as db from '../db.js';
import {
  commitGitChanges,
  getGitFileDiff,
  getGitStatus,
  GitDiffError,
  revertGitFile,
  stageGitFiles,
  unstageGitFiles,
} from '../git-diff.js';
import { resolveSessionEffectiveCwd } from '../worktree.js';

function statusForError(err: unknown): number {
  if (err instanceof GitDiffError) {
    if (err.code === 'INVALID_PATH' || err.code === 'EMPTY_MESSAGE' || err.code === 'NOT_GIT_REPO') {
      return 400;
    }
  }
  return 500;
}

function resolveScopeCwd(
  session: db.DbSession,
  scope: unknown
): { cwd: string | null; isWorktree: boolean; baseSha: string | null } {
  if (scope === 'main') {
    return { cwd: session.cwd || null, isWorktree: false, baseSha: null };
  }
  const eff = resolveSessionEffectiveCwd(session);
  return {
    cwd: eff.cwd,
    isWorktree: eff.isWorktree,
    baseSha: eff.isWorktree ? (session.worktree_base_sha ?? null) : null,
  };
}

export function registerGitRoutes(app: Express): void {
  app.get('/api/sessions/:id/git/status', async (req, res) => {
    const session = db.getSession(req.params.id);
    if (!session) return res.status(404).json({ error: '会话不存在' });
    const { cwd, isWorktree, baseSha } = resolveScopeCwd(session, req.query.scope);
    if (!cwd) {
      return res.json({
        isRepo: false,
        repoRoot: null,
        branch: null,
        headSha: null,
        baseSha: null,
        isWorktree: false,
        dirtyCount: 0,
        files: [],
      });
    }
    try {
      const summary = await getGitStatus(cwd, { baseSha, isWorktree });
      return res.json(summary);
    } catch (err) {
      return res.status(statusForError(err)).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get('/api/sessions/:id/git/diff', async (req, res) => {
    const session = db.getSession(req.params.id);
    if (!session) return res.status(404).json({ error: '会话不存在' });
    const { cwd, baseSha } = resolveScopeCwd(session, req.query.scope);
    if (!cwd) return res.status(400).json({ error: '会话未绑定工作目录' });
    const relPath = typeof req.query.path === 'string' ? req.query.path : '';
    const mode = req.query.mode === 'staged' || req.query.mode === 'vs-base' ? req.query.mode : 'working';
    try {
      const result = await getGitFileDiff(cwd, relPath, { mode, baseSha });
      return res.json(result);
    } catch (err) {
      return res.status(statusForError(err)).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/sessions/:id/git/stage', async (req, res) => {
    const session = db.getSession(req.params.id);
    if (!session) return res.status(404).json({ error: '会话不存在' });
    const { cwd } = resolveScopeCwd(session, req.body?.scope);
    if (!cwd) return res.status(400).json({ error: '会话未绑定工作目录' });
    const paths = Array.isArray(req.body?.paths) ? req.body.paths.filter((p: unknown): p is string => typeof p === 'string') : [];
    try {
      await stageGitFiles(cwd, paths);
      return res.json({ ok: true });
    } catch (err) {
      return res.status(statusForError(err)).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/sessions/:id/git/unstage', async (req, res) => {
    const session = db.getSession(req.params.id);
    if (!session) return res.status(404).json({ error: '会话不存在' });
    const { cwd } = resolveScopeCwd(session, req.body?.scope);
    if (!cwd) return res.status(400).json({ error: '会话未绑定工作目录' });
    const paths = Array.isArray(req.body?.paths) ? req.body.paths.filter((p: unknown): p is string => typeof p === 'string') : [];
    try {
      await unstageGitFiles(cwd, paths);
      return res.json({ ok: true });
    } catch (err) {
      return res.status(statusForError(err)).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/sessions/:id/git/revert', async (req, res) => {
    const session = db.getSession(req.params.id);
    if (!session) return res.status(404).json({ error: '会话不存在' });
    const { cwd } = resolveScopeCwd(session, req.body?.scope);
    if (!cwd) return res.status(400).json({ error: '会话未绑定工作目录' });
    const relPath = typeof req.body?.path === 'string' ? req.body.path : '';
    try {
      await revertGitFile(cwd, relPath);
      return res.json({ ok: true });
    } catch (err) {
      return res.status(statusForError(err)).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/sessions/:id/git/commit', async (req, res) => {
    const session = db.getSession(req.params.id);
    if (!session) return res.status(404).json({ error: '会话不存在' });
    const { cwd } = resolveScopeCwd(session, req.body?.scope);
    if (!cwd) return res.status(400).json({ error: '会话未绑定工作目录' });
    const message = typeof req.body?.message === 'string' ? req.body.message : '';
    const stageAll = req.body?.stageAll === true;
    try {
      const result = await commitGitChanges(cwd, message, { stageAll });
      return res.json(result);
    } catch (err) {
      return res.status(statusForError(err)).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });
}
