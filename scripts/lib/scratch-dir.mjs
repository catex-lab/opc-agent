/**
 * 验证脚本的仓库外 scratch 根 + TTL 清理。
 *
 * ## 为什么是「新增能力」而不是「把现有脚本的 .tmp 全改掉」
 *
 * 仓库里有 30+ 个 verify 脚本写 `.tmp/`，其中相当一部分是**刻意**放仓库内的：
 *   - A99/A106：`/api/sessions` 的 cwd 走 validateDirectory，系统临时目录会被
 *     判成 ephemeral / 非 git 目录，夹具直接 400 —— 红在「创建会话」而非产品缺陷；
 *   - checkpoint / worktree 夹具要在真 git 仓库里跑，放仓库外就失去被测语义；
 *   - 若干反向探针把备份写在源码同盘，跨盘 rename 会失效。
 * 在没有闸门绿单的当下批量改这些路径，等于没有验证就动 30+ 个夹具，风险远大于收益。
 *
 * 所以本模块只提供**新脚本可用**的仓库外 scratch 根：以后新增的验证产物写这里，
 * 不进版本库、不撑爆仓库内 `.tmp/`（后者已实测膨胀到 15432 文件 / 1.98GB，
 * 会让项目内 Edit/Write 持续报 ModifyBackup timed out）。
 *
 * ## 用法
 *
 * ```js
 * import { scratchDir } from './lib/scratch-dir.mjs';
 * const dir = scratchDir('my-gate');           // os.tmpdir()/opc-verify-scratch/my-gate
 * ```
 *
 * CLI（默认只列清单，不删）：
 *   node scripts/lib/scratch-dir.mjs --prune
 *   node scripts/lib/scratch-dir.mjs --prune --days 3 --apply
 *
 * 删除走 hard-delete.mjs：本机在**工作区内**删除会被转回收站（空间不释放），
 * 仓库外 scratch 虽可直删，仍复用同一出口保持行为一致。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { hardDeleteAndReport, sizeOf } from './hard-delete.mjs';

/** scratch 根目录（仓库外）。 */
export const SCRATCH_ROOT = path.join(os.tmpdir(), 'opc-verify-scratch');

/** 命名空间只允许安全字符，防止 `../` 把产物写到 scratch 根之外。 */
function safeNamespace(namespace) {
  if (typeof namespace !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(namespace)) {
    throw new Error(`[scratch] 非法命名空间：${JSON.stringify(namespace)}`);
  }
  return namespace;
}

/**
 * 取（并创建）一个命名空间下的 scratch 目录。
 * 种子目录带时间戳：并发跑同一闸门的两个进程不会互相覆盖。
 */
export function scratchDir(namespace, { unique = false } = {}) {
  const root = path.join(SCRATCH_ROOT, safeNamespace(namespace));
  const dir = unique
    ? path.join(root, `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)
    : root;
  fs.mkdirSync(dir, { recursive: true });

  // 硬约束：scratch 必须真的在仓库外，否则 TTL 清理会误伤工作区文件。
  const rel = path.relative(path.resolve(process.cwd()), path.resolve(dir));
  if (!rel.startsWith('..') && !path.isAbsolute(rel)) {
    throw new Error(`[scratch] scratch 根落在工作区内，拒绝使用：${dir}`);
  }
  return dir;
}

/**
 * 列出过期的一级子目录（mtime 早于 now - maxAgeDays）。
 * maxAgeDays <= 0 视为「不过期」，防止一次误调用清掉刚写的产物。
 */
export function expiredEntries({ maxAgeDays = 7, now = Date.now() } = {}) {
  if (!(maxAgeDays > 0)) return [];
  let names = [];
  try {
    names = fs.readdirSync(SCRATCH_ROOT, { withFileTypes: true });
  } catch {
    return [];
  }
  const cutoff = now - maxAgeDays * 24 * 60 * 60 * 1000;
  return names
    .filter(e => e.isDirectory())
    .map(e => ({ name: e.name, dir: path.join(SCRATCH_ROOT, e.name) }))
    .filter(e => {
      try {
        return fs.statSync(e.dir).mtimeMs < cutoff;
      } catch {
        return false;
      }
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** CLI：默认 dry-run，只有 --apply 才真删。 */
function main() {
  const args = process.argv.slice(2);
  if (!args.includes('--prune')) {
    console.log(`[scratch] 根目录：${SCRATCH_ROOT}`);
    console.log('[scratch] 用法：--prune [--days N] [--apply]');
    return;
  }
  const daysArg = args.indexOf('--days');
  const maxAgeDays = daysArg >= 0 ? Number(args[daysArg + 1]) : 7;
  if (!Number.isFinite(maxAgeDays) || maxAgeDays <= 0) {
    console.error('[scratch] --days 必须是正数');
    process.exitCode = 1;
    return;
  }
  const expired = expiredEntries({ maxAgeDays });
  if (expired.length === 0) {
    console.log(`[scratch] 没有超过 ${maxAgeDays} 天的产物`);
    return;
  }
  const total = expired.reduce((n, e) => n + sizeOf(e.dir), 0);
  console.log(`[scratch] ${maxAgeDays} 天前的产物 ${expired.length} 项，合计 ${(total / 1048576).toFixed(1)} MB：`);
  for (const e of expired) {
    console.log(`  - ${e.name}  (${(sizeOf(e.dir) / 1048576).toFixed(1)} MB)`);
  }
  if (!args.includes('--apply')) {
    console.log('[scratch] dry-run：未删除。加 --apply 才真删。');
    return;
  }
  let freed = 0;
  for (const e of expired) freed += hardDeleteAndReport(e.dir, e.name);
  console.log(`[scratch] 完成，释放 ${(freed / 1048576).toFixed(1)} MB`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
