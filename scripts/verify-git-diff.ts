/**
 * 验证闸门：全局 Git Diff 审查原语（server/git-diff.ts）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  assertSafeRepoRelPath,
  commitGitChanges,
  getGitFileDiff,
  getGitStatus,
  GitDiffError,
  parseUnifiedDiffToHunks,
  revertGitFile,
  stageGitFiles,
  unstageGitFiles,
} from '../server/git-diff.js';
import { git } from '../server/worktree.js';

let passed = 0;
function ok(name: string) {
  passed += 1;
  console.log(`PASS ${name}`);
}

async function main() {
  // 1. parseUnifiedDiffToHunks 纯函数
  const samplePatch = [
    'diff --git a/a.ts b/a.ts',
    '--- a/a.ts',
    '+++ b/a.ts',
    '@@ -1,3 +1,3 @@',
    ' const a = 1;',
    '-const b = 2;',
    '+const b = 20;',
    ' const c = 3;',
  ].join('\n');
  const hunks = parseUnifiedDiffToHunks(samplePatch);
  assert.equal(hunks.length, 1);
  assert.equal(hunks[0].oldStart, 1);
  assert.equal(hunks[0].newStart, 1);
  assert.equal(hunks[0].lines.length, 4);
  assert.equal(hunks[0].lines[1].kind, 'del');
  assert.equal(hunks[0].lines[1].oldLine, 2);
  assert.equal(hunks[0].lines[2].kind, 'add');
  assert.equal(hunks[0].lines[2].newLine, 2);
  ok('parseUnifiedDiffToHunks parses unified diff accurately');

  const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'opc-gdiff-'));
  const repoDir = path.join(tmpBase, 'repo');
  await fs.mkdir(repoDir, { recursive: true });
  assert.equal((await git(['init', '-b', 'main'], repoDir)).ok, true);
  assert.equal((await git(['config', 'user.name', 'Test'], repoDir)).ok, true);
  assert.equal((await git(['config', 'user.email', 'test@local'], repoDir)).ok, true);
  await fs.writeFile(path.join(repoDir, 'a.txt'), 'line1\nline2\n', 'utf8');
  assert.equal((await git(['add', 'a.txt'], repoDir)).ok, true);
  assert.equal((await git(['commit', '-m', 'init'], repoDir)).ok, true);

  // 2. 路径穿越拦截
  for (const bad of ['../secret', '../../etc/passwd', '/abs/path', 'a\\..\\..\\b']) {
    let rejected = false;
    try {
      await assertSafeRepoRelPath(repoDir, bad);
    } catch (e) {
      rejected = e instanceof GitDiffError && e.code === 'INVALID_PATH';
    }
    assert.equal(rejected, true, `should reject ${bad}`);
  }
  ok('assertSafeRepoRelPath blocks path traversal and absolute paths');

  // 3. 修改文件 + 新增未跟踪文件
  await fs.writeFile(path.join(repoDir, 'a.txt'), 'line1\nline2-mod\n', 'utf8');
  await fs.writeFile(path.join(repoDir, 'new.txt'), 'hello\nworld\n', 'utf8');
  const st = await getGitStatus(repoDir);
  assert.equal(st.isRepo, true);
  assert.equal(st.dirtyCount, 2);
  assert.ok(st.files.some(f => f.path === 'a.txt' && f.status === 'M'));
  assert.ok(st.files.some(f => f.path === 'new.txt' && f.status === '??'));
  ok('getGitStatus reports modified and untracked files');

  // 4. diff 视图（修改 + 未跟踪 create 模式）
  const dMod = await getGitFileDiff(repoDir, 'a.txt', { mode: 'working' });
  assert.ok(dMod.hunks.length >= 1);
  assert.equal(dMod.hunks[0].mode, 'replace');
  const dNew = await getGitFileDiff(repoDir, 'new.txt', { mode: 'working' });
  assert.equal(dNew.hunks.length, 1);
  assert.equal(dNew.hunks[0].mode, 'create');
  ok('getGitFileDiff returns replace and create hunks');

  // 5. stage / unstage / revert / commit 闭环
  await stageGitFiles(repoDir, ['a.txt']);
  let st2 = await getGitStatus(repoDir);
  assert.equal(st2.files.find(f => f.path === 'a.txt')?.staged, true);
  await unstageGitFiles(repoDir, ['a.txt']);
  st2 = await getGitStatus(repoDir);
  assert.equal(st2.files.find(f => f.path === 'a.txt')?.staged, false);
  await revertGitFile(repoDir, 'new.txt');
  st2 = await getGitStatus(repoDir);
  assert.equal(st2.dirtyCount, 1);
  const c = await commitGitChanges(repoDir, 'test commit', { stageAll: true });
  assert.ok(c.sha.length >= 7);
  st2 = await getGitStatus(repoDir);
  assert.equal(st2.dirtyCount, 0);
  ok('stage / unstage / revert / commit loop works cleanly');

  await fs.rm(tmpBase, { recursive: true, force: true });
  console.log(`\nDONE: ${passed} checks passed`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
