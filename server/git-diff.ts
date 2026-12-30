/**
 * 全局 Git Diff 审查原语（2026-12-30）。
 *
 * 与工具入参级的 `shared/trace.ts: buildDiffHunks` 不同，本模块直接读工作区
 * （或单聊 worktree）的真实 git 状态与 unified diff，并归一化为同一个 `DiffHunk[]`
 * 形状，让前端 `DiffView.tsx` 零重复实现直接复用。
 *
 * 安全边界：
 * - 所有 git 调用统一走 `execFile` 数组传参 + `LC_ALL=C` + `--` 分隔符；
 * - 任何涉及文件读写/暂存/丢弃的 relPath 必须经过 `assertSafeRepoRelPath`；
 * - 绝不 push。
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import type { DiffHunk, DiffLine } from '../shared/trace.js';
import { git, isGitWorkTree } from './worktree.js';

const MAX_DIFF_BYTES = 512 * 1024;
const MAX_UNTRACKED_LINES = 2000;

export type GitFileStatus = 'M' | 'A' | 'D' | 'R' | 'C' | 'U' | '??';

export interface GitChangedFile {
  path: string;
  oldPath?: string;
  status: GitFileStatus;
  staged: boolean;
  unstaged: boolean;
  additions: number;
  deletions: number;
  isBinary: boolean;
}

export interface GitStatusSummary {
  isRepo: boolean;
  repoRoot: string | null;
  branch: string | null;
  headSha: string | null;
  baseSha: string | null;
  isWorktree: boolean;
  dirtyCount: number;
  files: GitChangedFile[];
}

export interface GitFileDiffResult {
  path: string;
  mode: 'working' | 'staged' | 'vs-base';
  isBinary: boolean;
  truncated: boolean;
  hunks: DiffHunk[];
  rawPatch?: string;
}

export class GitDiffError extends Error {
  constructor(
    public readonly code: 'NOT_GIT_REPO' | 'INVALID_PATH' | 'GIT_FAILED' | 'EMPTY_MESSAGE',
    message: string
  ) {
    super(message);
    this.name = 'GitDiffError';
  }
}

/** 严格校验相对路径：拒绝对路径、空字节、.. 穿越以及符号链接逃逸。 */
export async function assertSafeRepoRelPath(repoRoot: string, relPath: string): Promise<string> {
  if (!relPath || typeof relPath !== 'string' || relPath.includes('\0')) {
    throw new GitDiffError('INVALID_PATH', '非法文件路径');
  }
  const normalized = relPath.replace(/\\/g, '/').trim();
  if (!normalized || path.isAbsolute(relPath) || /^[a-zA-Z]:/.test(normalized)) {
    throw new GitDiffError('INVALID_PATH', '不允许绝对路径');
  }
  const parts = normalized.split('/');
  if (parts.some(p => p === '..' || p === '')) {
    throw new GitDiffError('INVALID_PATH', '不允许路径穿越或空段');
  }
  const rootAbs = path.resolve(repoRoot);
  const targetAbs = path.resolve(rootAbs, normalized);
  if (!targetAbs.startsWith(rootAbs + path.sep)) {
    throw new GitDiffError('INVALID_PATH', '路径超出仓库根目录');
  }
  // 存在的文件再校验一次 realpath，防符号链接逃逸
  try {
    const [realRoot, realTarget] = await Promise.all([
      fs.realpath(rootAbs),
      fs.realpath(targetAbs),
    ]);
    if (realTarget !== realRoot && !realTarget.startsWith(realRoot + path.sep)) {
      throw new GitDiffError('INVALID_PATH', '符号链接指向仓库外部');
    }
  } catch (err) {
    if (err instanceof GitDiffError) throw err;
    // 文件已被删除（如 D 状态）时 realpath 会抛 ENOENT，前面词法边界已守住
  }
  return normalized;
}

async function resolveRepoRoot(cwd: string): Promise<string> {
  if (!(await isGitWorkTree(cwd))) {
    throw new GitDiffError('NOT_GIT_REPO', `当前目录不是 Git 仓库：${cwd}`);
  }
  const top = await git(['rev-parse', '--show-toplevel'], cwd);
  if (!top.ok || !top.stdout.trim()) {
    throw new GitDiffError('NOT_GIT_REPO', `无法解析 Git 仓库根目录：${cwd}`);
  }
  return path.resolve(top.stdout.trim());
}

/**
 * 纯函数：把 unified diff 文本解析成 `shared/trace.ts` 的 `DiffHunk[]`。
 */
export function parseUnifiedDiffToHunks(patch: string): DiffHunk[] {
  if (!patch) return [];
  const lines = patch.replace(/\r\n/g, '\n').split('\n');
  const hunks: DiffHunk[] = [];
  let cur: DiffHunk | null = null;
  let oldLine = 0;
  let newLine = 0;

  for (const line of lines) {
    const hdr = line.match(/^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/);
    if (hdr) {
      cur = {
        oldStart: Number(hdr[1]),
        newStart: Number(hdr[2]),
        lines: [],
        mode: 'replace',
      };
      oldLine = cur.oldStart;
      newLine = cur.newStart;
      hunks.push(cur);
      continue;
    }
    if (!cur) continue;
    if (line.startsWith('diff --git ')) {
      cur = null;
      continue;
    }
    if (line.startsWith('\\ No newline at end of file')) {
      continue;
    }
    if (line.startsWith('+')) {
      const dl: DiffLine = { kind: 'add', text: line.slice(1), newLine };
      newLine += 1;
      cur.lines.push(dl);
    } else if (line.startsWith('-')) {
      const dl: DiffLine = { kind: 'del', text: line.slice(1), oldLine };
      oldLine += 1;
      cur.lines.push(dl);
    } else if (line.startsWith(' ')) {
      const dl: DiffLine = { kind: 'context', text: line.slice(1), oldLine, newLine };
      oldLine += 1;
      newLine += 1;
      cur.lines.push(dl);
    }
  }
  return hunks;
}

function normalizeStatus(x: string, y: string): GitFileStatus {
  if (x === '?' && y === '?') return '??';
  if (x === 'U' || y === 'U' || (x === 'A' && y === 'A') || (x === 'D' && y === 'D')) return 'U';
  const primary = x !== ' ' ? x : y;
  if (primary === 'M' || primary === 'A' || primary === 'D' || primary === 'R' || primary === 'C') {
    return primary;
  }
  return 'M';
}

function parseNumstatMap(out: string): Map<string, { additions: number; deletions: number; isBinary: boolean }> {
  const map = new Map<string, { additions: number; deletions: number; isBinary: boolean }>();
  if (!out) return map;
  for (const rec of out.split('\0')) {
    if (!rec) continue;
    const parts = rec.split('\t');
    if (parts.length < 3) continue;
    const [addStr, delStr, filePath] = parts;
    const isBinary = addStr === '-' || delStr === '-';
    const additions = isBinary ? 0 : Number(addStr) || 0;
    const deletions = isBinary ? 0 : Number(delStr) || 0;
    map.set(filePath, { additions, deletions, isBinary });
  }
  return map;
}

export async function getGitStatus(
  cwd: string,
  opts: { baseSha?: string | null; isWorktree?: boolean } = {}
): Promise<GitStatusSummary> {
  if (!(await isGitWorkTree(cwd))) {
    return {
      isRepo: false,
      repoRoot: null,
      branch: null,
      headSha: null,
      baseSha: opts.baseSha ?? null,
      isWorktree: Boolean(opts.isWorktree),
      dirtyCount: 0,
      files: [],
    };
  }
  const repoRoot = await resolveRepoRoot(cwd);
  const [brRes, headRes, stRes, numUnstaged, numStaged] = await Promise.all([
    git(['rev-parse', '--abbrev-ref', 'HEAD'], repoRoot),
    git(['rev-parse', 'HEAD'], repoRoot),
    git(['status', '--porcelain=v1', '-z'], repoRoot),
    git(['diff', '--numstat', '-z'], repoRoot),
    git(['diff', '--cached', '--numstat', '-z'], repoRoot),
  ]);
  const branch = brRes.ok ? brRes.stdout.trim() : null;
  const headSha = headRes.ok ? headRes.stdout.trim() : null;

  const statsUnstaged = parseNumstatMap(numUnstaged.ok ? numUnstaged.stdout : '');
  const statsStaged = parseNumstatMap(numStaged.ok ? numStaged.stdout : '');

  const files: GitChangedFile[] = [];
  if (stRes.ok && stRes.stdout) {
    const tokens = stRes.stdout.split('\0');
    for (let i = 0; i < tokens.length; i++) {
      const entry = tokens[i];
      if (!entry || entry.length < 4) continue;
      const x = entry[0];
      const y = entry[1];
      const filePath = entry.slice(3);
      let oldPath: string | undefined;
      if (x === 'R' || x === 'C') {
        oldPath = tokens[i + 1];
        i += 1;
      }
      const status = normalizeStatus(x, y);
      const staged = x !== ' ' && x !== '?';
      const unstaged = y !== ' ';
      const u = statsUnstaged.get(filePath);
      const s = statsStaged.get(filePath);
      files.push({
        path: filePath,
        ...(oldPath ? { oldPath } : {}),
        status,
        staged,
        unstaged,
        additions: (u?.additions ?? 0) + (s?.additions ?? 0),
        deletions: (u?.deletions ?? 0) + (s?.deletions ?? 0),
        isBinary: Boolean(u?.isBinary || s?.isBinary),
      });
    }
  }

  return {
    isRepo: true,
    repoRoot,
    branch,
    headSha,
    baseSha: opts.baseSha ?? null,
    isWorktree: Boolean(opts.isWorktree),
    dirtyCount: files.length,
    files,
  };
}

export async function getGitFileDiff(
  cwd: string,
  relPath: string,
  opts: { mode?: 'working' | 'staged' | 'vs-base'; baseSha?: string | null; contextLines?: number } = {}
): Promise<GitFileDiffResult> {
  const repoRoot = await resolveRepoRoot(cwd);
  const safePath = await assertSafeRepoRelPath(repoRoot, relPath);
  const mode = opts.mode ?? 'working';
  const ctx = Math.max(0, Math.min(20, opts.contextLines ?? 3));

  const args: string[] = ['diff', `-U${ctx}`, '--no-color'];
  if (mode === 'staged') {
    args.push('--cached');
  } else if (mode === 'vs-base' && opts.baseSha) {
    args.push(opts.baseSha);
  }
  args.push('--', safePath);

  const res = await git(args, repoRoot);
  if (!res.ok) {
    throw new GitDiffError('GIT_FAILED', (res.stderr || res.stdout || '读取 diff 失败').trim());
  }
  let raw = res.stdout;

  // 若 working 模式下 diff 为空，可能是未跟踪的新文件（??）
  if (!raw.trim() && mode === 'working') {
    const abs = path.join(repoRoot, safePath);
    try {
      const stat = await fs.stat(abs);
      if (stat.isFile()) {
        const buf = await fs.readFile(abs);
        const isBinary = buf.subarray(0, Math.min(buf.length, 4096)).includes(0);
        if (isBinary) {
          return { path: safePath, mode, isBinary: true, truncated: false, hunks: [] };
        }
        const truncatedBytes = buf.length > MAX_DIFF_BYTES;
        const text = buf.subarray(0, MAX_DIFF_BYTES).toString('utf8').replace(/\r\n/g, '\n');
        const allLines = text.split('\n');
        const shown = allLines.slice(0, MAX_UNTRACKED_LINES);
        const hidden = allLines.length > MAX_UNTRACKED_LINES ? allLines.length - MAX_UNTRACKED_LINES : 0;
        const hunk: DiffHunk = {
          oldStart: 0,
          newStart: 1,
          mode: 'create',
          ...(hidden > 0 ? { hidden } : {}),
          lines: shown.map((t, i) => ({ kind: 'add' as const, text: t, newLine: i + 1 })),
        };
        return {
          path: safePath,
          mode,
          isBinary: false,
          truncated: truncatedBytes || hidden > 0,
          hunks: [hunk],
          rawPatch: shown.map(l => `+${l}`).join('\n'),
        };
      }
    } catch {
      /* 文件不存在或不可读，按空 diff 返回 */
    }
  }

  const isBinary = /Binary files .* differ/.test(raw);
  if (isBinary) {
    return { path: safePath, mode, isBinary: true, truncated: false, hunks: [] };
  }
  const truncated = Buffer.byteLength(raw, 'utf8') > MAX_DIFF_BYTES;
  if (truncated) {
    raw = Buffer.from(raw, 'utf8').subarray(0, MAX_DIFF_BYTES).toString('utf8');
  }
  const hunks = parseUnifiedDiffToHunks(raw);
  return { path: safePath, mode, isBinary: false, truncated, hunks, rawPatch: raw };
}

export async function stageGitFiles(cwd: string, relPaths: string[]): Promise<void> {
  const repoRoot = await resolveRepoRoot(cwd);
  const safePaths: string[] = [];
  for (const p of relPaths) safePaths.push(await assertSafeRepoRelPath(repoRoot, p));
  if (!safePaths.length) return;
  const r = await git(['add', '--', ...safePaths], repoRoot);
  if (!r.ok) throw new GitDiffError('GIT_FAILED', (r.stderr || r.stdout || '暂存失败').trim());
}

export async function unstageGitFiles(cwd: string, relPaths: string[]): Promise<void> {
  const repoRoot = await resolveRepoRoot(cwd);
  const safePaths: string[] = [];
  for (const p of relPaths) safePaths.push(await assertSafeRepoRelPath(repoRoot, p));
  if (!safePaths.length) return;
  const r = await git(['reset', 'HEAD', '--', ...safePaths], repoRoot);
  if (!r.ok) throw new GitDiffError('GIT_FAILED', (r.stderr || r.stdout || '取消暂存失败').trim());
}

export async function revertGitFile(cwd: string, relPath: string): Promise<void> {
  const repoRoot = await resolveRepoRoot(cwd);
  const safePath = await assertSafeRepoRelPath(repoRoot, relPath);
  const st = await git(['status', '--porcelain', '--', safePath], repoRoot);
  const line = st.ok ? st.stdout.trim() : '';
  if (line.startsWith('??')) {
    await fs.rm(path.join(repoRoot, safePath), { force: true });
    return;
  }
  const r = await git(['checkout', '--', safePath], repoRoot);
  if (!r.ok) throw new GitDiffError('GIT_FAILED', (r.stderr || r.stdout || '丢弃改动失败').trim());
}

export async function commitGitChanges(
  cwd: string,
  message: string,
  opts: { stageAll?: boolean } = {}
): Promise<{ sha: string; summary: string }> {
  const repoRoot = await resolveRepoRoot(cwd);
  const trimmed = (message || '').trim();
  if (!trimmed) throw new GitDiffError('EMPTY_MESSAGE', '提交信息不能为空');
  if (opts.stageAll) {
    const add = await git(['add', '-A'], repoRoot);
    if (!add.ok) throw new GitDiffError('GIT_FAILED', (add.stderr || add.stdout || '暂存失败').trim());
  }
  const identityArgs: string[] = [];
  const who = await git(['config', 'user.name'], repoRoot);
  if (!who.ok || !who.stdout.trim()) identityArgs.push('-c', 'user.name=OPC Agent');
  const mail = await git(['config', 'user.email'], repoRoot);
  if (!mail.ok || !mail.stdout.trim()) identityArgs.push('-c', 'user.email=opc@localhost');

  const c = await git([...identityArgs, 'commit', '-m', trimmed], repoRoot);
  if (!c.ok) throw new GitDiffError('GIT_FAILED', (c.stderr || c.stdout || '提交失败').trim());
  const shaRes = await git(['rev-parse', 'HEAD'], repoRoot);
  const sha = shaRes.ok ? shaRes.stdout.trim() : '';
  return { sha, summary: (c.stdout || '').trim().split('\n')[0] || trimmed };
}
