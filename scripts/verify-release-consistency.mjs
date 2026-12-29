/**
 * 发布一致性闸门（纯静态、秒级、可进 CI）。
 *
 * ## 守的是什么
 *
 * 已经打包出 1.0.31，但 `src/config.ts` 还写着 1.0.29、`CHANGELOG.md` 首节停在
 * 1.0.29、本地也没有 1.0.30/1.0.31 的 tag —— 版本号多处手写、没有任何机制
 * 拦截漂移。这个脚本把「同一版本号的所有口径」一次对齐校验：
 *
 *   1. `package.json` / `package-lock.json`（顶层与 packages[""]）三处同版；
 *   2. `src/config.ts` 不再硬编码版本号，改由 `vite.config.ts` 从 package.json
 *      构建期注入 `__APP_VERSION__`（单一事实源）；
 *   3. `release/` 下若有安装包，文件名版本号必须与 package.json 一致；
 *   4. 本地 tag 不得出现比 package.json 更新的版本（缺当前版本 tag 只告警，
 *      因为发版前本来就没打；加 `--strict-tag` 可升级为失败）。
 *
 * ## 为什么不再校验 CHANGELOG.md / release-notes/v<version>.md
 *
 * 12-21 协作红线规定「任何文档不得提交/推送 GitHub」（内部机密）。这两份文件
 * 按红线只留在开发机本地，CI 的 checkout 里根本没有它们；把它们的存在性写成
 * 硬断言会让每次发版都必须把私有文档推上 GitHub，与红线冲突。因此这里只做
 * 本地信息提示，不作为门禁；发布说明由 CI 从提交历史生成（存在时仍优先读取）。
 *
 * 运行：node scripts/verify-release-consistency.mjs [--strict-tag]
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STRICT_TAG = process.argv.includes('--strict-tag');
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

const failures = [];
const warnings = [];
let total = 0;

function read(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

function ok(cond, label, detail) {
  total++;
  if (cond) {
    console.log(`  ✓ ${label}`);
  } else {
    failures.push(detail ? `${label} —— ${detail}` : label);
    console.log(`  ✗ ${label}${detail ? ` —— ${detail}` : ''}`);
  }
}

function parseSemver(v) {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(String(v ?? '').trim());
  return m ? m.slice(1).map(Number) : null;
}

/** 返回 -1 / 0 / 1；任一方非法时返回 null。 */
function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return null;
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
  }
  return 0;
}

/** 返回 CHANGELOG 中第一个 `## [x.y.z]` 的版本号。 */
function firstChangelogVersion(text) {
  const m = /^## \[([^\]]+)\]/m.exec(text);
  return m ? m[1].trim() : null;
}

console.log('— 发布一致性体检');

const pkg = JSON.parse(read('package.json'));
const version = String(pkg.version ?? '').trim();
ok(SEMVER_RE.test(version), `package.json 版本号合法（${version || '空'}）`);

// 批次 4.4：Node 运行时窗口单一事实源 = package.json engines.node。
// 上限必须存在且钉在 24 之前（node:sqlite 自 22 引入，24 有破坏性变更）；
// .npmrc 必须开 engine-strict，否则 engines 只是「声明了没人执行」。
const engineRange = String(pkg.engines?.node ?? '');
ok(
  /^\s*>=22\s+<24\s*$/.test(engineRange),
  'engines.node 窗口为 >=22 <24',
  `实际 "${engineRange || '空'}"`
);
ok(
  /^engine-strict=true\s*$/m.test(read('.npmrc')),
  '.npmrc 已开 engine-strict（engines 真正生效）',
  '缺 engine-strict=true，engines 仅告警不拦截'
);
// 运行时依赖归属：typescript 必须留在 dependencies。
// 2026-12-15 批次 4 曾按审计建议把它移进 devDependencies，打包版立刻报
// `Cannot find module 'typescript'`——server/workflow.ts 在运行时 import ts
// 做工作流脚本转译，electron-builder 只把 dependencies 打进 asar。
// 「编译工具必是 devDependency」的通则在这里不成立，这条断言防止再次被清理。
ok(
  !!(pkg.dependencies && pkg.dependencies.typescript) && !(pkg.devDependencies && pkg.devDependencies.typescript),
  'typescript 归 dependencies（workflow.ts 运行时需要，asar 内必须存在）',
  '被移进 devDependencies 会让打包版工作流启动即炸'
);

const lock = JSON.parse(read('package-lock.json'));
ok(lock.version === version, 'package-lock.json 顶层版本一致', `实际 ${lock.version}，期望 ${version}`);
const lockRoot = lock.packages?.['']?.version;
ok(lockRoot === version, 'package-lock.json packages[""].version 一致', `实际 ${lockRoot}，期望 ${version}`);
const lockPkg = lock.packages?.[''] ?? {};
ok(
  lockPkg.engines?.node === engineRange,
  'package-lock.json packages[""].engines.node 与 package.json 一致',
  `实际 "${lockPkg.engines?.node ?? '空'}"，期望 "${engineRange}"`
);
ok(
  !!(lockPkg.dependencies?.typescript) && !(lockPkg.devDependencies?.typescript) &&
    lock.packages?.['node_modules/typescript']?.dev === undefined,
  'lockfile 中 typescript 分类为 production（与 package.json 同口径）',
  'dependencies/devDependencies/dev 标记未同步'
);

const configSrc = read('src/config.ts');
ok(
  /__APP_VERSION__/.test(configSrc) && !/version:\s*['"]\d+\.\d+\.\d+/.test(configSrc),
  'src/config.ts 不再硬编码版本号（读取 __APP_VERSION__）',
  '仍存在 version: \'x.y.z\' 字面量'
);
const viteSrc = read('vite.config.ts');
ok(
  viteSrc.includes('__APP_VERSION__') &&
    viteSrc.includes('package.json') &&
    /\.version\b/.test(viteSrc),
  'vite.config.ts 从 package.json.version 注入 __APP_VERSION__',
  '缺 define 注入或未读 package.json.version'
);

// 本地私有文档（不推 GitHub）：只提示，不判红，避免发版与 12-21 红线冲突。
const changelogVersion = firstChangelogVersion(read('CHANGELOG.md'));
console.log(
  `  · 本地 CHANGELOG.md 首节：${changelogVersion ?? '缺失'}（私有文档，不参与门禁）`
);
const notePath = `release-notes/v${version}.md`;
const noteExists = fs.existsSync(path.join(ROOT, notePath));
console.log(
  `  · 本地 ${notePath}：${noteExists ? `存在（${read(notePath).trim().length} 字符）` : '不存在（发布说明将从提交历史生成）'}`
);

// release/ 产物：CI 没打包时目录不存在，跳过不判红；有包时必须与版本号一致
const releaseDir = path.join(ROOT, 'release');
const artifacts = fs.existsSync(releaseDir)
  ? fs
      .readdirSync(releaseDir)
      .filter(f => /^OPC Agent-.*-x64-(setup|portable)\.exe$/.test(f))
  : [];
if (artifacts.length > 0) {
  const wrong = artifacts.filter(f => !f.includes(`-${version}-`));
  ok(
    wrong.length === 0,
    `release/ 安装包文件名版本一致（${artifacts.length} 个产物）`,
    `不匹配：${wrong.join(', ')}`
  );
} else {
  console.log('  · 跳过 release/ 产物版本检查（当前没有打包产物）');
}

// 本地 tag：不允许存在比 package.json 更新的版本；当前版本缺 tag 默认告警
try {
  const tags = execFileSync('git', ['tag', '--list', 'v*'], { cwd: ROOT, encoding: 'utf8' })
    .split(/\r?\n/)
    .map(t => t.trim())
    .filter(Boolean);
  const newer = tags.filter(t => {
    const v = t.replace(/^v/, '');
    const cmp = compareSemver(v, version);
    return cmp !== null && cmp > 0;
  });
  ok(newer.length === 0, '本地不存在比 package.json 更新的 tag', `发现更新的 tag：${newer.join(', ')}`);

  const currentTag = `v${version}`;
  if (tags.includes(currentTag)) {
    console.log(`  ✓ 本地已有当前版本 tag（${currentTag}）`);
  } else if (STRICT_TAG) {
    ok(false, `本地已有当前版本 tag（${currentTag}）`, '发版模式要求先打 tag');
  } else {
    warnings.push(`本地还没有 ${currentTag}（发版前补打；加 --strict-tag 可升级为失败）`);
    console.log(`  ! 本地还没有 ${currentTag}（发版前补打）`);
  }
} catch (err) {
  console.log(`  · 跳过 git tag 检查（${(err && err.message) || err}）`);
}

console.log(`\n结果：${total - failures.length}/${total} 通过${warnings.length ? `，${warnings.length} 条告警` : ''}`);
for (const w of warnings) console.log(`  ! ${w}`);
if (failures.length > 0) {
  console.error(`\n发布一致性失败（${failures.length} 项）：`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log('发布一致性通过');
