// 整链 verify:ui 分段执行器（Windows cmd 8191 上限绕过）。
// 逐段 spawn `npm run <seg>`，语义与 `&&` 一致：任一段非 0 即停。
// 每段落盘日志到 .tmp/verify-ui-segs/<n>-<seg>.log，末尾输出 GATE 汇总。
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const chain = pkg.scripts['verify:ui'].split('&&').map(s => s.trim()).filter(Boolean);
const OUT = path.join(ROOT, '.tmp', 'verify-ui-segs');
fs.mkdirSync(OUT, { recursive: true });

const env = { ...process.env, CODEBUDDY_SAFE_DELETE_ENABLED: '0' };
let pass = 0, skip = 0, fail = 0;
const failed = [], skipped = [];
console.log(`整链共 ${chain.length} 段`);

for (let i = 0; i < chain.length; i++) {
  const seg = chain[i];
  const name = seg.replace(/^npm run /, '');
  const logFile = path.join(OUT, `${String(i + 1).padStart(3, '0')}-${name.replace(/[^a-z0-9.-]/gi, '_')}.log`);
  const r = spawnSync('npm', ['run', name], { cwd: ROOT, env, encoding: 'utf8', shell: true, maxBuffer: 64 * 1024 * 1024, timeout: 20 * 60 * 1000 });
  const out = (r.stdout || '') + (r.stderr || '');
  fs.writeFileSync(logFile, out);
  const gatePass = /GATE:pass/.test(out);
  const gateSkip = /GATE:skip/.test(out);
  const gateFail = /GATE:fail/.test(out);
  if (r.status !== 0 || gateFail) {
    fail++;
    failed.push({ i: i + 1, name, status: r.status, gateFail, log: logFile });
    console.log(`[${i + 1}/${chain.length}] ✗ ${name} (exit=${r.status}${gateFail ? ' GATE:fail' : ''})`);
    const tail = out.trim().split('\n').slice(-25).join('\n');
    console.log('---- 末尾输出 ----\n' + tail);
    break;
  }
  pass++;
  if (gateSkip) { skip++; skipped.push(name); }
  console.log(`[${i + 1}/${chain.length}] ✓ ${name}${gateSkip ? ' (GATE:skip)' : ''}`);
}

console.log('\n===== 整链末态 =====');
console.log(`总段数 ${chain.length} · pass ${pass} · skip ${skip} · fail ${fail}`);
if (skipped.length) console.log('skip 段: ' + skipped.join(', '));
if (fail) {
  for (const f of failed) console.log(`FAIL: ${f.name} -> ${f.log}`);
  process.exit(1);
}
console.log('GATE:pass');
