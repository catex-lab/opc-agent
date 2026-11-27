/**
 * 打新包前删除历史旧包，真正释放磁盘。
 *
 * 为什么必须有这一步：
 *   本机 E 盘删除进回收站不释放空间，而 electron-builder 每打一次包就在
 *   `release-builds/` 下留下一个完整目录（setup + portable + win-unpacked，
 *   最多约 840MB）。连续打十次就会吃掉好几 GB。打包脚本 build-installer.mjs
 *   在启动 electron-builder **之前**调用本脚本，所以这是个固定动作：
 *   每次打新包，上一次及更早的包都会被清掉，磁盘不会随打包次数累积。
 *
 * 保护规则（删错包的代价远大于多留一个包）：
 *   1. 只处理 `release-builds/` 的**一级子目录**，不碰别处、不递归；
 *   2. `keep` 里的目录名永不删 —— 打包脚本传入本次输出目录名，
 *      避免重打同一个包时把自己的输入删掉；
 *   3. 只删「看起来是包目录」的：含 setup.exe / portable.exe / win-unpacked
 *      至少一个。误建的空目录/配置目录不会被当成包删掉；
 *   4. 删除走 scripts/lib/hard-delete.mjs（先移出工作区再永久删），
 *      不直接 fs.rmSync —— 后者在本机只是转进回收站，空间不会释放。
 *
 * 两种用法：
 *   import { cleanOldPackages } from './clean-old-packages.mjs'   // 打包脚本
 *   node scripts/clean-old-packages.mjs --keep=xxx [--dry-run]    // 单独体检
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sizeOf, hardDeleteAndReport } from './lib/hard-delete.mjs';

function looksLikePackage(dir) {
  try {
    return fs.readdirSync(dir).some(f => /\.exe$/i.test(f) || f === 'win-unpacked');
  } catch {
    return false;
  }
}

export function cleanOldPackages({ keep = [], dryRun = false, root = process.cwd() } = {}) {
  const releaseDir = path.join(root, 'release-builds');
  if (!fs.existsSync(releaseDir)) {
    console.log('[clean-old-packages] 没有 release-builds/，无需清理');
    return { targets: [], total: 0, freed: 0 };
  }

  const keepSet = new Set(keep);
  const targets = [];
  for (const entry of fs.readdirSync(releaseDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || keepSet.has(entry.name)) continue;
    const full = path.join(releaseDir, entry.name);
    if (!looksLikePackage(full)) continue;
    targets.push({ path: full, label: `release-builds/${entry.name}` });
  }

  if (targets.length === 0) {
    console.log('[clean-old-packages] 没有需要清理的历史旧包');
    return { targets: [], total: 0, freed: 0 };
  }

  const total = targets.reduce((n, t) => n + sizeOf(t.path), 0);
  console.log(
    `[clean-old-packages] 待清理 ${targets.length} 个历史旧包，合计 ${(total / 1024 / 1024 / 1024).toFixed(2)} GB` +
    (keepSet.size ? `；保留 ${[...keepSet].join(', ')}` : '')
  );
  for (const t of targets) {
    console.log(`  - ${t.label}  (${(sizeOf(t.path) / 1024 / 1024).toFixed(1)} MB)`);
  }

  if (dryRun) {
    console.log('[clean-old-packages] --dry-run：未执行删除');
    return { targets, total, freed: 0 };
  }

  let freed = 0;
  for (const t of targets) freed += hardDeleteAndReport(t.path, t.label);
  const remain = total - freed;
  console.log(
    `[clean-old-packages] 完成：释放 ${(freed / 1024 / 1024 / 1024).toFixed(2)} GB` +
    (remain > 1024 * 1024 ? `，未释放 ${(remain / 1024 / 1024).toFixed(1)} MB（文件被占用）` : '')
  );
  return { targets, total, freed };
}

// CLI 入口：直接运行时才执行；被 import 时不执行
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const args = process.argv.slice(2);
  const keep = args.filter(a => a.startsWith('--keep=')).map(a => a.slice('--keep='.length));
  cleanOldPackages({ keep, dryRun: args.includes('--dry-run') });
}
