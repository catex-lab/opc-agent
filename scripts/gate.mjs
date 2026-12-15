#!/usr/bin/env node
/**
 * 闸门 runner（批次 3.5）：在既有 verify:* 之上做「分档 + 并行 + 按改动选跑」。
 *
 * ## 为什么不重写闸门
 *
 * 仓库里 276 条 verify:* 各自带夹具和判据，gate-registry.json 又登记了哪些
 * 链外、为什么链外。runner 只做编排层：读 package.json / gate-registry.json /
 * gates.json，决定这一轮跑哪些、并发几个、结果怎么判。删掉任何一条闸门都是
 * 把已验证过的行为判据丢掉。
 *
 * ## 三档
 *
 *   static —— 秒级静态体检（登记契约、发布一致性、源码断言、纯函数单测）
 *   offline —— gate-registry.json 里 offline-unit 分类自动展开，不抄第二份名单
 *   env —— 依赖本机 CLI / 凭据 / 产物，结果因机器而异
 *
 * `--changed` 在所选档位之上**追加**受改动影响的闸门（只增不减），不会因为
 * 选错档位把该跑的跳过。本机全量端到端入口仍然是 `npm run verify:ui`。
 *
 * ## 判定（与 3.6 的 GATE 末行对齐）
 *
 *   · 子进程退出码非 0，或末行 GATE:fail  → fail（runner 退出 1）
 *   · 末行 GATE:skip                      → skip（默认退出 2，--allow-skip 才 0）
 *   · 末行 GATE:pass                      → pass
 *   · 没有 GATE 末行（历史闸门）           → 按退出码算 pass，但计入 legacy 并明示
 *
 * 旧闸门大多只有退出码；legacy 计数让人一眼看出「还有多少条没接三态末行」，
 * 而不是假装它们已经纳管。skip 不会被静默当成 pass。
 *
 * 用法：
 *   node scripts/gate.mjs --check                 只校验 gates.json 契约
 *   node scripts/gate.mjs --list --tier static    只看选中了哪些，不执行
 *   node scripts/gate.mjs --tier static           跑静态档
 *   node scripts/gate.mjs --changed               跑静态档 + 受影响闸门（基线 HEAD~1）
 *   node scripts/gate.mjs --changed HEAD~3        指定 diff 基线
 *   node scripts/gate.mjs --gate verify:session   只跑指定闸门（可重复）
 *   node scripts/gate.mjs --tier env --allow-skip 接受环境跳过
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gateStatus } from './lib/gate-result.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT_NAME_RE = /^[A-Za-z0-9:_-]+$/;
const MAX_OUTPUT_CHARS = 4_000_000;
const GATE_TIMEOUT_MS = 10 * 60 * 1000;

/** 取输出里最后一条 `GATE:pass|fail|skip`（末行语义，容忍尾随空行/噪声）。 */
export function parseGateMarker(output) {
  let found = null;
  for (const line of String(output ?? '').split(/\r?\n/)) {
    const m = line.trim().match(/^GATE:(pass|fail|skip)$/);
    if (m) found = m[1];
  }
  return found;
}

/** 退出码 + GATE 末行 → 三态；没有末行的历史闸门标记 legacy=true。 */
export function classifyResult({ code = 0, output = '' } = {}) {
  const marker = parseGateMarker(output);
  if (code !== 0 || marker === 'fail') return { status: 'fail', marker, legacy: false };
  if (marker === 'skip') return { status: 'skip', marker, legacy: false };
  return { status: 'pass', marker, legacy: marker === null };
}

/** 极简 glob → 正则：双星号+斜杠可跨目录、双星号任意、单星号不跨目录、问号单字符。 */
export function globToRegExp(glob) {
  // 先换成占位符再展开，否则替换串里的 `*` 会被后续单星号规则二次改写
  const source = String(glob)
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*\//g, '\u0000GS/\u0000')
    .replace(/\*\*/g, '\u0000GS\u0000')
    .replace(/\*/g, '\u0000S\u0000')
    .replace(/\?/g, '\u0000Q\u0000')
    .split('\u0000GS/\u0000').join('(?:.*/)?')
    .split('\u0000GS\u0000').join('.*')
    .split('\u0000S\u0000').join('[^/]*')
    .split('\u0000Q\u0000').join('[^/]');
  return new RegExp(`^${source}$`);
}

/** 改动文件是否命中任一路径模式（Windows 反斜杠先归一）。 */
export function changedFilesMatch(files, patterns) {
  const normalized = files.map(f => String(f).replace(/\\/g, '/'));
  return patterns.some(pattern => {
    const re = globToRegExp(pattern);
    return normalized.some(file => re.test(file));
  });
}

/** gates.json + package.json + gate-registry.json 的一致性；返回错误数组。 */
export function validateManifest(manifest, pkg, registry) {
  const errors = [];
  const scripts = pkg?.scripts ?? {};
  const tiers = manifest?.tiers ?? {};
  let tiersOk = true;
  for (const name of ['static', 'offline', 'env']) {
    if (!tiers[name]) { errors.push(`tiers.${name} 缺失`); tiersOk = false; }
  }
  if (manifest?.schema !== 1) errors.push('schema 必须是 1');
  if (!Number.isInteger(manifest?.defaults?.concurrency) || manifest.defaults.concurrency < 1) {
    errors.push('defaults.concurrency 必须是正整数');
  }
  if (!tiers[manifest?.defaults?.tier]) errors.push('defaults.tier 指向不存在的档位');

  const checkIds = (ids, label) => {
    if (!Array.isArray(ids)) { errors.push(`${label} 必须是数组`); return; }
    for (const id of ids) {
      if (typeof id !== 'string' || !SCRIPT_NAME_RE.test(id)) errors.push(`${label} 里 ${JSON.stringify(id)} 不是合法脚本名`);
      else if (!Object.prototype.hasOwnProperty.call(scripts, id)) errors.push(`${label} 引用了不存在的 npm 脚本 ${id}`);
    }
  };
  const knownCategories = Object.keys(registry?.categories ?? {});
  for (const [name, def] of Object.entries(tiers)) {
    checkIds(def?.scripts, `tiers.${name}.scripts`);
    const cats = def?.fromRegistryCategories;
    if (!Array.isArray(cats)) errors.push(`tiers.${name}.fromRegistryCategories 必须是数组`);
    else for (const cat of cats) {
      if (!knownCategories.includes(cat)) errors.push(`tiers.${name} 引用了 gate-registry 里不存在的分类 ${cat}`);
    }
  }
  const changed = manifest?.changed;
  if (typeof changed?.defaultBase !== 'string' || !changed.defaultBase) errors.push('changed.defaultBase 缺失');
  checkIds(changed?.always, 'changed.always');
  if (!Array.isArray(changed?.rules)) errors.push('changed.rules 必须是数组');
  else changed.rules.forEach((rule, i) => {
    if (!Array.isArray(rule?.paths) || rule.paths.length === 0) errors.push(`changed.rules[${i}].paths 必须是非空数组`);
    checkIds(rule?.scripts, `changed.rules[${i}].scripts`);
  });
  // 档位名单重复 = 两次真相，跑两次还浪费时间
  if (tiersOk) {
    const seen = new Set();
    for (const name of Object.keys(tiers)) for (const id of tiers[name].scripts ?? []) {
      if (seen.has(id)) errors.push(`${id} 同时写在多个档位里`);
      seen.add(id);
    }
  }
  return errors;
}

/**
 * 选门（纯函数）：档位脚本 + registry 分类展开 + 改动命中 + 显式指定。
 * 返回 { ids, sources }，sources 记录每条为什么被选中，便于 --list 自证。
 */
export function selectGates({ manifest, pkg, registry, tier, changedFiles = [], explicit = [] }) {
  const ids = [];
  const sources = new Map();
  const add = (id, source) => {
    if (!Object.prototype.hasOwnProperty.call(pkg?.scripts ?? {}, id)) return;
    if (!sources.has(id)) { ids.push(id); sources.set(id, new Set()); }
    sources.get(id).add(source);
  };

  const tiers = tier === 'all' ? Object.keys(manifest.tiers) : [tier];
  for (const name of tiers) {
    const def = manifest.tiers?.[name];
    if (!def) continue;
    (def.scripts ?? []).forEach(id => add(id, `tier:${name}`));
    for (const cat of def.fromRegistryCategories ?? []) {
      for (const [id, entry] of Object.entries(registry?.entries ?? {})) {
        if (entry?.category === cat) add(id, `registry:${cat}`);
      }
    }
  }

  if (changedFiles.length > 0) {
    (manifest.changed?.always ?? []).forEach(id => add(id, 'changed:always'));
    for (const rule of manifest.changed?.rules ?? []) {
      if (changedFilesMatch(changedFiles, rule.paths ?? [])) {
        (rule.scripts ?? []).forEach(id => add(id, 'changed:rule'));
      }
    }
  }
  explicit.forEach(id => add(id, 'explicit'));

  return { ids, sources };
}

/** fail→1；有 skip 且未显式放行→2；否则 0。 */
export function runnerExitCode(counts, allowSkip = false) {
  const status = gateStatus(counts);
  if (status === 'fail') return 1;
  if (status === 'skip' && !allowSkip) return 2;
  return 0;
}

// ── 以下为副作用层，纯函数以上都可被 tests/unit/gate-runner.test.ts 直接引用 ──

function parseArgs(argv) {
  const args = { tier: undefined, base: undefined, changed: false, allowSkip: false, list: false, check: false, help: false, concurrency: undefined, gates: [], unknown: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--changed') {
      args.changed = true;
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) { args.base = next; i++; }
    } else if (a === '--tier') args.tier = argv[++i];
    else if (a === '--base') args.base = argv[++i];
    else if (a === '--concurrency') args.concurrency = Number(argv[++i]);
    else if (a === '--allow-skip') args.allowSkip = true;
    else if (a === '--list') args.list = true;
    else if (a === '--check') args.check = true;
    else if (a === '--gate') args.gates.push(argv[++i]);
    else if (a === '--help' || a === '-h') args.help = true;
    else args.unknown.push(a);
  }
  return args;
}

function runGit(args) {
  const r = spawnSync('git', args, { cwd: ROOT, encoding: 'utf8', shell: process.platform === 'win32' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} 失败：${String(r.stderr ?? '').trim()}`);
  return String(r.stdout ?? '').split(/\r?\n/).filter(Boolean);
}

/** 改动文件 = 基线 diff + 已暂存 + 未跟踪（未登记的新脚本也要能触发闸门）。 */
export function getChangedFiles(base) {
  const all = [...runGit(['diff', '--name-only', base]), ...runGit(['diff', '--name-only', '--cached']), ...runGit(['ls-files', '--others', '--exclude-standard'])];
  return [...new Set(all)].sort();
}

function runOne(id) {
  return new Promise(resolve => {
    const child = spawn('npm', ['run', id], {
      cwd: ROOT,
      shell: process.platform === 'win32',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    const collect = chunk => { if (output.length < MAX_OUTPUT_CHARS) output += chunk.toString(); };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    let settled = false;
    let timer;
    const finish = (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code: code ?? 1, signal, output });
    };
    timer = setTimeout(() => {
      output += `\n[runner] 超过 ${GATE_TIMEOUT_MS / 1000}s，已终止`;
      child.kill('SIGTERM');
      finish(1, 'timeout');
    }, GATE_TIMEOUT_MS);
    child.on('error', err => { output += `\n[runner] 启动失败：${err.message}`; finish(1, 'error'); });
    child.on('close', finish);
  });
}

function printTail(output, lines) {
  const text = String(output ?? '').split(/\r?\n/).filter(Boolean).slice(-lines);
  if (!text.length) return;
  console.log('    ── 输出尾部 ──');
  text.forEach(line => console.log(`    ${line.slice(0, 300)}`));
}

function printHelp() {
  console.log(`闸门 runner —— 在既有 verify:* 之上分档并行选跑

  --check                只校验 gates.json 与 package.json/registry 的一致性
  --list                 只列选中的闸门与选中原因，不执行
  --tier static|offline|env|all   档位（默认 ${'static'}）
  --changed [base]       追加受改动影响的闸门（默认基线 HEAD~1）
  --base <ref>           单独指定 diff 基线
  --gate <id>            只跑指定闸门，可重复
  --concurrency <n>      并行数（默认取 gates.json）
  --allow-skip           接受 skip 作为 0 退出（仍显示 GATE:skip）

退出码：0 全通过 / 1 有失败 / 2 有跳过且未放行`);
}

export async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  if (args.help) { printHelp(); return 0; }

  const read = rel => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
  const manifest = read('scripts/gates.json');
  const pkg = read('package.json');
  const registry = read('scripts/gate-registry.json');

  const errors = validateManifest(manifest, pkg, registry);
  if (args.tier && args.tier !== 'all' && !manifest.tiers?.[args.tier]) errors.push(`--tier ${args.tier} 不是已知档位`);
  if (args.concurrency !== undefined && (!Number.isInteger(args.concurrency) || args.concurrency < 1)) errors.push('--concurrency 必须是正整数');
  for (const id of args.gates) {
    if (!Object.prototype.hasOwnProperty.call(pkg.scripts ?? {}, id)) errors.push(`--gate ${id} 不存在`);
  }
  if (args.unknown.length) errors.push(`未知参数：${args.unknown.join(' ')}`);
  if (errors.length) {
    console.error('✗ gates.json 契约不成立：');
    errors.forEach(e => console.error(`  · ${e}`));
    return 1;
  }
  if (args.check) {
    console.log(`✓ gates.json 契约成立：3 档 / ${Object.keys(registry.entries ?? {}).length} 条登记 / ${Object.keys(pkg.scripts).length} 条 npm 脚本`);
    return 0;
  }

  let changedFiles = [];
  const base = args.base ?? manifest.changed.defaultBase;
  if (args.changed) {
    try {
      changedFiles = getChangedFiles(base);
    } catch (err) {
      console.error(`✗ 取改动文件失败（基线 ${base}）：${err.message}`);
      return 1;
    }
    console.log(`— 改动基线 ${base}：${changedFiles.length} 个文件`);
  }

  const tier = args.tier ?? manifest.defaults.tier;
  const { ids, sources } = selectGates({ manifest, pkg, registry, tier, changedFiles, explicit: args.gates });
  if (ids.length === 0) {
    console.error('✗ 没有选中任何闸门（档位为空且无改动命中），拒绝把空跑判绿');
    return 1;
  }
  if (args.list) {
    console.log(`— 选中 ${ids.length} 条（tier=${tier}${args.changed ? `, changed=${base}` : ''}）`);
    ids.forEach(id => console.log(`  ${id.padEnd(38)} ← ${[...sources.get(id)].join(', ')}`));
    return 0;
  }

  console.log(`— 闸门 runner：tier=${tier}${args.changed ? `, changed=${base}` : ''}, ${ids.length} 条, 并发 ${Math.min(args.concurrency ?? manifest.defaults.concurrency, ids.length)}`);
  const results = new Array(ids.length);
  let cursor = 0;
  async function worker() {
    while (cursor < ids.length) {
      const index = cursor++;
      const id = ids[index];
      const started = Date.now();
      console.log(`[RUN ] ${id}`);
      const raw = await runOne(id);
      const classified = classifyResult(raw);
      // 只留尾部供诊断；完整输出不进 results，避免并行多条时堆内存
      results[index] = { id, ...classified, ms: Date.now() - started, tail: raw.output.slice(-8000) };
      const tag = classified.status.toUpperCase().padEnd(4);
      const legacyNote = classified.legacy ? ' · 无 GATE 末行，按退出码判定' : '';
      console.log(`[${tag}] ${id} (${results[index].ms}ms${legacyNote})`);
    }
  }
  const concurrency = Math.max(1, Math.min(args.concurrency ?? manifest.defaults.concurrency, ids.length));
  await Promise.all(Array.from({ length: concurrency }, worker));

  const counts = { pass: 0, fail: 0, skip: 0 };
  let legacy = 0;
  const failures = [];
  for (const r of results) {
    counts[r.status]++;
    if (r.legacy) legacy++;
    if (r.status !== 'pass') failures.push(r.id);
  }
  // 并行时 child 输出交错，诊断尾部统一在汇总后按固定顺序打印
  for (const r of results.filter(x => x.status !== 'pass')) {
    console.log(`\n  ${r.id} 输出尾部：`);
    printTail(r.tail, 25);
  }
  console.log(`\n— 汇总：pass ${counts.pass} / fail ${counts.fail} / skip ${counts.skip}${legacy ? ` / 无 GATE 末行 ${legacy}` : ''}`);
  if (failures.length) console.log(`  未通过：${failures.join(', ')}`);
  const status = gateStatus(counts);
  console.log(`GATE:${status}`);
  return runnerExitCode(counts, args.allowSkip);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(code => process.exit(code)).catch(err => {
    console.error(err);
    process.exit(1);
  });
}
