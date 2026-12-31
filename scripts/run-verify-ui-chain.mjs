// 整链 verify:ui 分段执行器（Windows cmd 8191 上限绕过）。
// 逐段 spawn `npm run <seg>`，语义与 `&&` 一致：任一段非 0 即停。
// 每段落盘日志到 .tmp/verify-ui-segs/<n>-<seg>.log，末尾输出 GATE 汇总。
// 用法：
//   node scripts/run-verify-ui-chain.mjs [--from N] [--to N] [--continue-on-fail]
//   --from N  从第 N 段开始（1 基；断点续跑用）
//   --to N    跑到第 N 段为止
//   --continue-on-fail  红了不停车（诊断用）
// 每段结束后清扫本仓遗留的孤儿 `tsx server/index.ts`（spawn(process.execPath)
// 脱离父进程，npm/TaskStop 杀不到，是 a151 卡死 45 分钟的元凶）。
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const chain = pkg.scripts['verify:ui'].split('&&').map(s => s.trim()).filter(Boolean);
const OUT = path.join(ROOT, '.tmp', 'verify-ui-segs');
fs.mkdirSync(OUT, { recursive: true });

const argv = process.argv.slice(2);
const from = Math.max(1, Number(argv[argv.indexOf('--from') + 1]) || 1);
const toArg = argv.includes('--to') ? Number(argv[argv.indexOf('--to') + 1]) : chain.length;
const to = Math.min(chain.length, toArg);
const continueOnFail = argv.includes('--continue-on-fail');

const env = { ...process.env, CODEBUDDY_SAFE_DELETE_ENABLED: '0' };
let pass = 0, skip = 0, fail = 0;
const failed = [], skipped = [];
console.log(`整链共 ${chain.length} 段；本次跑 ${from}..${to}${continueOnFail ? '（continue-on-fail）' : ''}`);

/** 清扫本仓孤儿服务进程（只匹配 opc-agent 的 tsx server/index.ts 与其 preflight 子进程） */
function sweepOrphanServers() {
  const script = `Get-CimInstance Win32_Process -Filter "name='node.exe'" | Where-Object { $_.CommandLine -like '*opc-agent*server/index.ts*' -or $_.CommandLine -like '*opc-agent*preflight.cjs*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`;
  try { spawnSync('powershell', ['-NoProfile', '-Command', script], { timeout: 30000, shell: false }); } catch { /* 尽力而为 */ }
}

sweepOrphanServers();
for (let i = from - 1; i < to; i++) {
  const seg = chain[i];
  const name = seg.replace(/^npm run /, '');
  const logFile = path.join(OUT, `${String(i + 1).padStart(3, '0')}-${name.replace(/[^a-z0-9.-]/gi, '_')}.log`);
  const r = spawnSync('npm', ['run', name], { cwd: ROOT, env, encoding: 'utf8', shell: true, maxBuffer: 64 * 1024 * 1024, timeout: 20 * 60 * 1000 });
  const out = (r.stdout || '') + (r.stderr || '');
  fs.writeFileSync(logFile, out);
  sweepOrphanServers();
  const gatePass = /GATE:pass/.test(out);
  const gateSkip = /GATE:skip/.test(out);
  const gateFail = /GATE:fail/.test(out);
  if (r.status !== 0 || gateFail) {
    fail++;
    failed.push({ i: i + 1, name, status: r.status, gateFail, log: logFile });
    console.log(`[${i + 1}/${chain.length}] ✗ ${name} (exit=${r.status}${gateFail ? ' GATE:fail' : ''})`);
    const tail = out.trim().split('\n').slice(-25).join('\n');
    console.log('---- 末尾输出 ----\n' + tail);
    if (!continueOnFail) break;
    continue;
  }
  pass++;
  if (gateSkip) { skip++; skipped.push(name); }
  console.log(`[${i + 1}/${chain.length}] ✓ ${name}${gateSkip ? ' (GATE:skip)' : ''}`);
}

console.log('\n===== 整链末态 =====');
console.log(`本次段 ${from}..${to} · pass ${pass} · skip ${skip} · fail ${fail}`);
if (skipped.length) console.log('skip 段: ' + skipped.join(', '));
if (fail) {
  for (const f of failed) console.log(`FAIL: ${f.name} -> ${f.log}`);
  process.exit(1);
}
if (to < chain.length && !continueOnFail) {
  console.log(`GATE:pass（分段 ${from}..${to}）`);
} else {
  console.log('GATE:pass');
}
