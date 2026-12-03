/**
 * 清理构建垃圾，真正释放磁盘。
 *
 * 背景：本机 E 盘只剩个位数 GB，而一次完整打包会产出约 3.5GB：
 *   win-unpacked（2.26GB，中间产物，安装包生成后就没用）
 *   + setup.exe / portable.exe（各约 650MB，交付物，保留）
 * 项目根 .tmp/ 下还会残留历史 release-XXXX 快照（每个约 565MB）。
 * 不在每次打包后清掉，E 盘必然爆满。
 *
 * 用法：
 *   npm run clean                 # 删除构建中间产物（保留安装包 exe）
 *   node scripts/clean-builds.mjs --dry-run   # 只列出将删除的内容
 *   node scripts/clean-builds.mjs --all       # 额外删 dist / dist-electron
 *   node scripts/clean-builds.mjs --hermes    # 额外删 .hermes-runtime（可用 npm run bundle:hermes-runtime 重建）
 *   node scripts/clean-builds.mjs --verify-tmp           # 只列 .tmp 里过期的验证夹具（默认不删）
 *   node scripts/clean-builds.mjs --verify-tmp --apply   # 真删（TTL 7 天，白名单外的过期夹具）
 *
 * ⚠️ 删除走 scripts/lib/hard-delete.mjs：
 *    本机在**工作区内**删除会被转存回收站（空间不释放），所以它先 rename 到
 *    工作区外的 `<盘符>:\_opc-trash` 暂存目录，再永久删除。
 *    不要改成直接 fs.rmSync / Remove-Item。
 */
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { sizeOf, hardDeleteAndReport } from './lib/hard-delete.mjs';

const args = process.argv.slice(2);
const DRY_RUN = args.includes('--dry-run');
const ALL = args.includes('--all');
const WITH_HERMES = args.includes('--hermes');
const VERIFY_TMP = args.includes('--verify-tmp');
const APPLY = args.includes('--apply');
/** 验证夹具 TTL（天）。只清明确由 verify 脚本产生的带时间戳目录。 */
const VERIFY_TTL_DAYS = 7;

const ROOT = process.cwd();
const RELEASE_DIR = path.join(ROOT, 'release-builds');
const TMP_DIR = path.join(ROOT, '.tmp');

const targets = [];

function pushIfExists(p, label) {
  if (fs.existsSync(p)) targets.push({ path: p, label: label ?? path.relative(ROOT, p) });
}

function listDirs(parent) {
  try {
    return fs
      .readdirSync(parent, { withFileTypes: true })
      .filter(e => e.isDirectory())
      .map(e => path.join(parent, e.name));
  } catch {
    return [];
  }
}

// release-builds/<build>/win-unpacked 与 7z 中间包
for (const buildDir of listDirs(RELEASE_DIR)) {
  const name = path.basename(buildDir);
  pushIfExists(path.join(buildDir, 'win-unpacked'), `release-builds/${name}/win-unpacked`);
  for (const f of fs.readdirSync(buildDir)) {
    if (f.endsWith('.nsis.7z') || f === 'builder-debug.yml') {
      pushIfExists(path.join(buildDir, f), `release-builds/${name}/${f}`);
    }
  }
}

// .tmp/release-XXXX 历史快照
for (const tmpDir of listDirs(TMP_DIR)) {
  if (path.basename(tmpDir).startsWith('release-')) {
    pushIfExists(tmpDir, `.tmp/${path.basename(tmpDir)}`);
  }
}

if (ALL) {
  pushIfExists(path.join(ROOT, 'dist'), 'dist');
  pushIfExists(path.join(ROOT, 'dist-electron'), 'dist-electron');
}

if (WITH_HERMES) {
  pushIfExists(path.join(ROOT, '.hermes-runtime'), '.hermes-runtime');
}

/**
 * --verify-tmp：只清 `.tmp/` 里「名字以 13 位毫秒时间戳结尾」的目录。
 *
 * 这个形状是 verify 脚本 `mkdtempSync(join(ROOT,'.tmp', `${name}-${Date.now()}`))`
 * 的专属签名。带随机后缀的夹具（cap-srv-… / silent-srv-…）、固定路径夹具
 * （a129-e2e、a152-account）、release-* 快照、密钥与缓存文件一律不动 ——
 * 它们要么被闸门按固定路径引用，要么是刻意设计（见 scratch-dir.mjs 的说明）。
 * 再加 7 天 mtime TTL：正在跑或刚跑完的夹具不会被清。
 */
if (VERIFY_TMP) {
  const cutoff = Date.now() - VERIFY_TTL_DAYS * 24 * 60 * 60 * 1000;
  const expired = listDirs(TMP_DIR)
    .filter(d => /-\d{13}$/.test(path.basename(d)))
    .filter(d => {
      try {
        return fs.statSync(d).mtimeMs < cutoff;
      } catch {
        return false;
      }
    });
  if (expired.length === 0) {
    console.log(`[clean] .tmp 里没有超过 ${VERIFY_TTL_DAYS} 天的 verify 夹具`);
  } else {
    const bytes = expired.reduce((n, d) => n + sizeOf(d), 0);
    console.log(
      `[clean] .tmp 里 ${VERIFY_TTL_DAYS} 天前的 verify 夹具 ${expired.length} 项，` +
        `合计 ${(bytes / 1048576).toFixed(1)} MB：`
    );
    for (const d of expired) {
      console.log(`  - .tmp/${path.basename(d)}  (${(sizeOf(d) / 1048576).toFixed(1)} MB)`);
    }
    if (APPLY && !DRY_RUN) {
      let freed = 0;
      for (const d of expired) freed += hardDeleteAndReport(d, `.tmp/${path.basename(d)}`);
      console.log(`[clean] verify 夹具完成：释放 ${(freed / 1048576).toFixed(1)} MB`);
    } else {
      console.log('[clean] dry-run：未删除。加 --apply 才真删。');
    }
  }
  if (!ALL && !WITH_HERMES && targets.length === 0) process.exit(0);
}

if (targets.length === 0) {
  console.log('[clean] 没有需要清理的构建垃圾');
  process.exit(0);
}

let total = 0;
for (const t of targets) total += sizeOf(t.path);

console.log(`[clean] 待清理 ${targets.length} 项，合计 ${(total / 1024 / 1024 / 1024).toFixed(2)} GB`);
for (const t of targets) {
  const mb = (sizeOf(t.path) / 1024 / 1024).toFixed(1);
  console.log(`  - ${t.label}  (${mb} MB)`);
}

if (DRY_RUN) {
  console.log('[clean] --dry-run：未执行删除');
  process.exit(0);
}

let freed = 0;
for (const t of targets) freed += hardDeleteAndReport(t.path, t.label);

const remain = total - freed;
console.log(
  `[clean] 完成：释放 ${(freed / 1024 / 1024 / 1024).toFixed(2)} GB` +
    (remain > 1024 * 1024 ? `，未释放 ${(remain / 1024 / 1024).toFixed(1)} MB（文件被占用）` : '')
);
console.log('[clean] 安装包 exe 已保留在 release-builds/ 下');
