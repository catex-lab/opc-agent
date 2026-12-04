/**
 * 反向探针：证明 verify:group-workspace 真能抓到「复用退化成每次重建」。
 *
 * 做法：临时把 `createOrReuseWorktrees` 的复用分支改成永不命中，跑一次主闸门，
 * 期望它**精确红在复用断言上**；随后无论成功失败都恢复源码并校验字节一致。
 *
 * 这是唯一会改工作树的闸门，所以刻意不进 verify:ui —— 整链中途被 kill 时
 * 也不能冒改着源码继续跑的风险。运行：npm run verify:group-workspace-probe
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const target = path.join(ROOT, 'server', 'worktree.ts');
const original = fs.readFileSync(target, 'utf8');
const needle = 'if (saved && (await reusableSlotExists(saved, repoDir, root))) {';
const replacement = 'if (false && (await reusableSlotExists(saved, repoDir, root))) {';

let restored = false;
function restore(): void {
  if (restored) return;
  restored = true;
  fs.writeFileSync(target, original, 'utf8');
}
process.on('exit', restore);
process.on('SIGINT', () => {
  restore();
  process.exit(130);
});
process.on('SIGTERM', () => {
  restore();
  process.exit(143);
});

const failures: string[] = [];
function ok(cond: boolean, label: string, detail?: string): void {
  if (!cond) failures.push(detail ? `${label} —— ${detail}` : label);
}

if (original.split(needle).length - 1 !== 1) {
  console.error(`✗ 反向探针锚点未唯一命中（${original.split(needle).length - 1} 处）：${needle}`);
  process.exit(1);
}

try {
  fs.writeFileSync(target, original.replace(needle, replacement), 'utf8');
  // Windows 上 npm 是 npm.cmd；不带扩展名 spawn 会 ENOENT，子进程没有输出，
  // 探针会把「根本没跑起来」误判成断言没红——那是探针自己的假绿/假红。
  const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const probe = spawnSync(npmCmd, ['run', 'verify:group-workspace'], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 180_000,
    shell: process.platform === 'win32',
    env: { ...process.env, CODEBUDDY_SAFE_DELETE_ENABLED: '0' },
  });
  const output = `${probe.error?.message ?? ''}\n${probe.stdout ?? ''}\n${probe.stderr ?? ''}`;
  ok(probe.status !== 0, '注入「每次重建」后主闸门必须红', `exit=${probe.status}\n${output}`);
  ok(
    output.includes('第二轮：复用上一轮的同一检出目录'),
    '红灯必须精确落在复用断言上（不是构建失败或无关红）',
    output
  );
} finally {
  restore();
}

ok(fs.readFileSync(target, 'utf8') === original, '源码已逐字节恢复');

if (failures.length) {
  console.log('\n✗ 反向探针失败项：');
  for (const f of failures) console.log(`  · ${f}`);
  process.exit(1);
}
console.log('✓ 反向探针有效：复用逻辑退化后闸门精确变红，源码已恢复');
