/**
 * 验证闸门：单聊 Worktree 隔离原语（server/worktree.ts）。
 * 覆盖：
 *  1. 非 Git 目录抛 NOT_GIT_REPO；
 *  2. 幂等复用已有 worktree；
 *  3. 默认不复制 .env*；
 *  4. resolveSessionEffectiveCwd 返回 worktree 目录而不覆写原始 cwd；
 *  5. dirty 状态下 discard({ force: false }) 拒绝；
 *  6. 冲突时 MERGE_HEAD 检测 + merge --abort + 保留现场；
 *  7. 干净 merge --no-ff 成功后自动移除 worktree 目录并 git branch -d 删除临时分支。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  discardSessionWorktree,
  ensureSessionWorktree,
  getSessionWorktreeStatus,
  git,
  mergeSessionWorktree,
  resolveSessionEffectiveCwd,
  WorktreeError,
} from '../server/worktree.js';

let passed = 0;
function ok(name: string) {
  passed += 1;
  console.log(`PASS ${name}`);
}

async function main() {
  const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'opc-swt-'));
  const nonGitDir = path.join(tmpBase, 'not-git');
  const repoDir = path.join(tmpBase, 'repo');
  await fs.mkdir(nonGitDir, { recursive: true });
  await fs.mkdir(repoDir, { recursive: true });

  // 1. 非 git 目录
  let errCode = '';
  try {
    await ensureSessionWorktree('verify-swt-non', nonGitDir);
  } catch (e) {
    if (e instanceof WorktreeError) errCode = e.code;
  }
  assert.equal(errCode, 'NOT_GIT_REPO');
  ok('non-git directory throws NOT_GIT_REPO');

  // 初始化测试仓库
  assert.equal((await git(['init', '-b', 'main'], repoDir)).ok, true);
  assert.equal((await git(['config', 'user.name', 'Test'], repoDir)).ok, true);
  assert.equal((await git(['config', 'user.email', 'test@local'], repoDir)).ok, true);
  await fs.writeFile(path.join(repoDir, 'a.txt'), 'line1\n', 'utf8');
  await fs.writeFile(path.join(repoDir, '.env'), 'SECRET=123\n', 'utf8');
  assert.equal((await git(['add', 'a.txt'], repoDir)).ok, true);
  assert.equal((await git(['commit', '-m', 'init'], repoDir)).ok, true);

  // 2. 创建 + 幂等复用 + 默认不复制 .env
  const sid1 = `verify-swt-clean-${Date.now()}`;
  const wt1 = await ensureSessionWorktree(sid1, repoDir);
  const wt1b = await ensureSessionWorktree(sid1, repoDir);
  assert.equal(wt1.dir, wt1b.dir);
  assert.equal(wt1.branch, wt1b.branch);
  const envExists = await fs.access(path.join(wt1.dir, '.env')).then(() => true, () => false);
  assert.equal(envExists, false);
  ok('ensureSessionWorktree is idempotent and skips .env by default');

  // 3. resolveSessionEffectiveCwd
  const eff = resolveSessionEffectiveCwd({
    cwd: repoDir,
    worktree_enabled: 1,
    worktree_dir: wt1.dir,
  });
  assert.deepEqual(eff, { cwd: wt1.dir, isWorktree: true });
  const effOff = resolveSessionEffectiveCwd({
    cwd: repoDir,
    worktree_enabled: 0,
    worktree_dir: wt1.dir,
  });
  assert.deepEqual(effOff, { cwd: repoDir, isWorktree: false });
  ok('resolveSessionEffectiveCwd switches cleanly without overwriting cwd');

  // 4. dirty 时 discard({ force: false }) 拒绝
  await fs.writeFile(path.join(wt1.dir, 'b.txt'), 'hello\n', 'utf8');
  const st1 = await getSessionWorktreeStatus(wt1);
  assert.equal(st1.exists, true);
  assert.ok(st1.changedFiles.includes('b.txt'));
  const d1 = await discardSessionWorktree(wt1, { force: false });
  assert.equal(d1.ok, false);
  if (!d1.ok) assert.equal(d1.reason, 'DIRTY');
  ok('discard(force:false) refuses dirty worktree');

  // 5. 干净 merge --no-ff 后自动移除目录与临时分支
  const m1 = await mergeSessionWorktree(wt1, 'feat: add b.txt');
  assert.equal(m1.kind, 'merged');
  assert.equal(m1.cleanedUp, true);
  const wt1DirStill = await fs.access(wt1.dir).then(() => true, () => false);
  assert.equal(wt1DirStill, false);
  const br1Still = await git(['rev-parse', '-q', '--verify', `refs/heads/${wt1.branch}`], repoDir);
  assert.equal(br1Still.ok, false);
  assert.equal((await fs.readFile(path.join(repoDir, 'b.txt'), 'utf8')).replace(/\r\n/g, '\n'), 'hello\n');
  ok('clean merge removes worktree dir and deletes branch via -d');

  // 6. 冲突时 abort 并保留现场
  const sid2 = `verify-swt-conflict-${Date.now()}`;
  const wt2 = await ensureSessionWorktree(sid2, repoDir);
  await fs.writeFile(path.join(wt2.dir, 'a.txt'), 'from-worktree\n', 'utf8');
  await fs.writeFile(path.join(repoDir, 'a.txt'), 'from-main\n', 'utf8');
  assert.equal((await git(['add', 'a.txt'], repoDir)).ok, true);
  assert.equal((await git(['commit', '-m', 'main change'], repoDir)).ok, true);
  const m2 = await mergeSessionWorktree(wt2, 'wt conflict');
  assert.equal(m2.kind, 'conflict');
  if (m2.kind === 'conflict') assert.ok(m2.files.includes('a.txt'));
  const wt2DirStill = await fs.access(wt2.dir).then(() => true, () => false);
  assert.equal(wt2DirStill, true);
  const mergeHead = await git(['rev-parse', '-q', '--verify', 'MERGE_HEAD'], repoDir);
  assert.equal(mergeHead.ok, false);
  // 清理测试现场
  const d2 = await discardSessionWorktree(wt2, { force: true });
  assert.equal(d2.ok, true);
  ok('conflict aborts merge on main and preserves worktree+branch');

  await fs.rm(tmpBase, { recursive: true, force: true });
  console.log(`\nDONE: ${passed} checks passed`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
