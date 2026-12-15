/**
 * handoff:status —— 交接事实自动生成器（纯只读，秒级）。
 *
 * ## 为什么需要
 *
 * HANDOFF.md 的「一句话状态」里手写 HEAD sha、领先提交数、版本号、段数，
 * 每次交接都要改，改漏就漂移（历史上 src/config.ts 停在 1.0.29 而包名
 * 已是 1.0.31，就是同一类问题）。这个脚本把这些**会变的事实**从 git 与
 * 文件里现算出来，交接时直接贴结果，不再手抄。
 *
 * 输出的是事实，不做判断：是否 push / 是否发版仍需人工确认。
 * 运行：npm run handoff:status
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const git = (...args) => {
  try {
    return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return '';
  }
};

const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const version = pkg.version;
const head = git('rev-parse', '--short', 'HEAD') || '(非 git 仓库)';
const ahead = git('rev-list', '--count', 'HEAD', '^origin/main') || '0';
const status = git('status', '--short').split('\n').filter(Boolean);
const tags = git('tag', '--list', 'v*').split('\n').filter(Boolean);
// 按 semver 数值排序，不能用字典序（否则 v1.0.9 会被当成比 v1.0.29 新）。
const cmpSemver = (a, b) => {
  const pa = a.replace(/^v/, '').split(/[.-]/).map(Number);
  const pb = b.replace(/^v/, '').split(/[.-]/).map(Number);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
  }
  return 0;
};
const latestTag = tags.sort(cmpSemver).pop() || '(无)';

const handoff = fs.existsSync(path.join(ROOT, 'HANDOFF.md'))
  ? fs.readFileSync(path.join(ROOT, 'HANDOFF.md'), 'utf8')
  : '';
const handoffLines = handoff ? handoff.split('\n').length : 0;
const handoffSections = (handoff.match(/^## /gm) || []).length;
const archiveDir = path.join(ROOT, 'docs/handoff-archive');
const archiveFiles = fs.existsSync(archiveDir)
  ? fs.readdirSync(archiveDir).filter(f => f.endsWith('.md')).sort()
  : [];
const archiveSections = archiveFiles.reduce((n, f) => {
  const t = fs.readFileSync(path.join(archiveDir, f), 'utf8');
  return n + (t.match(/^## /gm) || []).length;
}, 0);

console.log('=== 交接事实（自动现算，未写入任何文件）===');
console.log(`HEAD           : ${head}`);
console.log(`领先 origin/main: ${ahead} 个提交`);
console.log(`版本(package)  : ${version}`);
console.log(`最新本地 tag   : ${latestTag}`);
console.log(`工作区改动     : ${status.length ? status.length + ' 项' : '干净'}`);
for (const s of status) console.log(`    ${s}`);
console.log(`HANDOFF.md     : ${handoffLines} 行 / ${handoffSections} 个顶层段`);
console.log(`归档            : ${archiveFiles.length} 个文件 / ${archiveSections} 段 (${archiveFiles.join(', ') || '无'})`);
console.log('=== 需人工确认（脚本不臆断）===');
console.log('- 是否已验收新包、是否授权 push / tag / 发版：看用户最近一次明确指令');
console.log('- 签名与真升级闭环、测试安装副本：人工状态，不在此脚本内');
