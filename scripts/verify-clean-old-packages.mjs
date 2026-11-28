/**
 * 固化的「打新包前清理旧包」闸门。
 *
 * 要钉的不是「删了几个文件」，而是**规则本身**：
 *   [1] 打包脚本在 spawn electron-builder 之前调用清理（顺序反了就没意义）；
 *   [2] 清理函数真的按规则挑目标：只删 release-builds/ 下像包的一级目录；
 *   [3] keep 里的目录必须留下 —— 重打同一个包时不能删自己；
 *   [4] --prepackaged / --dir 模式跳过清理（那两种模式的包目录是输入）；
 *   [5] 删除走 hardDeleteAndReport，不是 fs.rmSync（本机后者只进回收站，
 *       空间不释放）。
 *
 * 全离线：纯函数/源码读取 + 临时目录造夹，不碰真实 release-builds/。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cleanOldPackages } from './clean-old-packages.mjs';

const ROOT = process.cwd();
const BUILD_SRC = fs.readFileSync(path.join(ROOT, 'scripts', 'build-installer.mjs'), 'utf8');
const CLEAN_SRC = fs.readFileSync(path.join(ROOT, 'scripts', 'clean-old-packages.mjs'), 'utf8');

let total = 0;
const failures = [];
function ok(cond, label, extra = '') {
  total++;
  if (cond) console.log(`  ✓ ${label}${extra ? `  [${extra}]` : ''}`);
  else {
    failures.push(label);
    console.log(`  ✗ ${label}${extra ? `  [${extra}]` : ''}`);
  }
}

// [1] 清理在 spawn 之前 —— 找两者的字符位置，不钉具体行号（行号会随改动漂移）
const cleanAt = BUILD_SRC.indexOf('cleanOldPackages({');
const spawnAt = BUILD_SRC.indexOf('const child = spawn(');
ok(cleanAt >= 0 && spawnAt > cleanAt,
  '★ 打包脚本在 spawn electron-builder 之前调用清理', `clean@${cleanAt} spawn@${spawnAt}`);

// [2] --prepackaged / --dir 跳过清理：取调用点所在的 if 行（剥注释后按 ^ 锚行首，
//     避免注释里提到这两个词就假绿 —— 注释里确实提到了）
const codeLines = BUILD_SRC.split(/\r?\n/).map(l => l.replace(/\/\*.*?\*\//g, '').trim());
const guardLine = codeLines.find(l => l.startsWith('if (') && l.includes("includes('--prepackaged')"));
ok(!!guardLine && guardLine.includes("includes('--dir')") && guardLine.includes('!extraArgs.includes'),
  '★ prepackaged / dir 模式跳过清理（那两种模式的包目录是输入）', guardLine ?? 'not found');

// [5] 走硬删除工具而非 fs.rmSync —— 同样剥注释，注释里那句「不用 fs.rmSync」不算代码
const cleanCode = CLEAN_SRC.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
ok(/hardDeleteAndReport\s*\(/.test(cleanCode) && !/fs\.rmSync\s*\(/.test(cleanCode),
  '★ 清理走 hard-delete（真释放空间），不用 fs.rmSync（只进回收站）');

// [3] 造临时夹：三个像包的目录 + 一个普通目录 + 一个 keep
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'opc-clean-old-'));
try {
  const rel = path.join(tmp, 'release-builds');
  fs.mkdirSync(rel);
  const pkgA = path.join(rel, 'old-a');
  const pkgB = path.join(rel, 'old-b');
  const pkgKeep = path.join(rel, 'keep-me');
  const plainDir = path.join(rel, 'notes');
  for (const d of [pkgA, pkgB, pkgKeep]) {
    fs.mkdirSync(d);
    fs.writeFileSync(path.join(d, 'OPC Agent-1.0.0-x64-setup.exe'), 'fake');
  }
  fs.mkdirSync(plainDir);
  fs.writeFileSync(path.join(plainDir, 'readme.txt'), 'not a package');

  // dry-run 不删任何东西，但要看它对目标的判断
  const dry = cleanOldPackages({ keep: ['keep-me'], dryRun: true, root: tmp });
  const dryNames = dry.targets.map(t => path.basename(t.path)).sort();
  ok(JSON.stringify(dryNames) === JSON.stringify(['old-a', 'old-b']),
    '★ dry-run 只挑像包的一级目录', dryNames.join(','));
  ok(fs.existsSync(pkgA) && fs.existsSync(pkgB), 'dry-run 真的没删');
  ok(dry.freed === 0, 'dry-run 报告 freed=0');

  // 真跑：keep 留下、普通目录不动、两个旧包被删
  cleanOldPackages({ keep: ['keep-me'], root: tmp });
  ok(!fs.existsSync(pkgA) && !fs.existsSync(pkgB), '★ 两个旧包被删除');
  ok(fs.existsSync(pkgKeep), '★ keep 的目录留下（重打同一个包不会删自己）');
  ok(fs.existsSync(plainDir) && fs.existsSync(path.join(plainDir, 'readme.txt')),
    '★ 不像包的目录不误删');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`\n=== ${total - failures.length}/${total} 通过 ===`);
if (failures.length) {
  console.log('✗ 失败项：');
  for (const f of failures) console.log(`  · ${f}`);
  process.exit(1);
}
