/**
 * R-09：结构化工具路径的 realpath containment 验证。
 *
 * 为什么单独测：词法归一化看不穿符号链接 / Windows Junction，工作区内的
 * `link/secret.txt` 可能实际指向工作区外。用真实临时目录建链接实测，同时
 * 保护「不存在的新文件按最近已存在父目录解析」与「Shell command 不走 realpath」。
 *
 * 运行：npx tsx scripts/verify-permission-realpath.ts
 */
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const failures: string[] = [];
const checks = { total: 0 };

function ok(cond: boolean, label: string, detail?: string) {
  checks.total++;
  if (!cond) failures.push(detail ? `${label} —— ${detail}` : label);
}

const TMP = mkdtempSync(path.join(tmpdir(), 'opc-realpath-'));
const WORK = path.join(TMP, 'work');
const OUTSIDE = path.join(TMP, 'outside');
mkdirSync(WORK, { recursive: true });
mkdirSync(OUTSIDE, { recursive: true });
mkdirSync(path.join(WORK, 'src'), { recursive: true });
writeFileSync(path.join(OUTSIDE, 'secret.txt'), 'TOP SECRET', 'utf8');
writeFileSync(path.join(WORK, 'src', 'ok.txt'), 'OK', 'utf8');
writeFileSync(path.join(WORK, 'normal.txt'), 'NORMAL', 'utf8');

const linkKind: 'junction' | 'dir' = process.platform === 'win32' ? 'junction' : 'dir';
let linked = false;
try {
  symlinkSync(OUTSIDE, path.join(WORK, 'escape'), linkKind);
  linked = true;
} catch (e: any) {
  console.warn(`[realpath] 建链接失败（${linkKind}）：${e?.message ?? e}`);
}

const rp = await import('../server/agents/path-realpath.js');
const g = await import('../server/agents/permission-gate.js');

const evalRead = (filePath: string, cwd = WORK) =>
  g.evaluateToolCall({ toolName: 'Read', input: { file_path: filePath }, cwd });

try {
  // ── 1. realpath 基础：链接解析与不存在目标 ───────────────────────────
  ok(rp.realContainment('normal.txt', WORK).escaped === false, '工作区内普通文件不越界');
  ok(rp.realContainment('src/new-file.txt', WORK).escaped === false, '不存在的新文件按最近已存在父目录解析，不误拒');
  ok(rp.realContainment('../../outside/secret.txt', WORK).escaped === true, '词法越界仍判越界');
  ok(rp.realContainment('../outside/secret.txt', WORK).escaped === true, '上级目录逃逸判越界');
  ok(rp.realContainment('normal.txt', undefined).escaped === false, 'cwd 缺失维持不判（与 escapesCwd 口径一致）');

  // ── 2. 符号链接 / Windows Junction 实测 ──────────────────────────────
  if (linked) {
    const r = rp.realContainment('escape/secret.txt', WORK);
    ok(r.escaped === true, `符号链接（${linkKind}）逃逸被 realpath 抓住`, JSON.stringify(r));
    const v = evalRead('escape/secret.txt');
    ok(
      v.decision === 'deny' && v.risk === 'dangerous' && (v.reason ?? '').includes('符号链接'),
      '审批门禁：Read 经符号链接读工作区外文件被拒',
      JSON.stringify(v)
    );
    const allowHit = g.evaluateToolCall({
      toolName: 'Read',
      input: { file_path: 'escape/secret.txt' },
      cwd: WORK,
      rules: [{ tool: 'Read', decision: 'allow' }],
    });
    ok(allowHit.decision === 'deny', '用户 allow 规则压不动符号链接逃逸');

    // 链接指向工作区内：不误拒
    symlinkSync(path.join(WORK, 'src'), path.join(WORK, 'inside-link'), linkKind);
    ok(rp.realContainment('inside-link/ok.txt', WORK).escaped === false, '指向工作区内的链接不误拒');
    ok(evalRead('inside-link/ok.txt').decision === 'allow', '审批门禁：区内链接放行');
  } else {
    ok(false, '符号链接创建失败 → 本闸门无法完成真机验证');
  }

  // ── 3. 结构化路径键全覆盖 + command 不进 realpath ────────────────────
  for (const key of ['file_path', 'path', 'notebook_path']) {
    const v = g.evaluateToolCall({
      toolName: 'Read',
      input: { [key]: 'escape/secret.txt' },
      cwd: WORK,
    });
    ok(v.decision === 'deny' && v.risk === 'dangerous', `结构化键 ${key} 同样受 realpath 保护`);
  }
  const bashCmd = g.evaluateToolCall({
    toolName: 'Bash',
    input: { command: 'cat escape/secret.txt' },
    cwd: WORK,
  });
  ok(
    bashCmd.decision === 'allow',
    'Shell command 不走 realpath（不把命令串当路径，边界如实留给 R-08 / OS 沙箱）',
    JSON.stringify(bashCmd)
  );

  // ── 4. 假 cwd 不误报（保护 verify:a40 里的 C:/work/opc 夹具） ─────────
  const fake = g.evaluateToolCall({
    toolName: 'Read',
    input: { file_path: 'C:/work/opc/a.ts' },
    cwd: 'C:\\work\\opc',
  });
  ok(fake.decision === 'allow' && fake.risk === 'safe', '不存在的假 cwd 与路径同前缀时不误拒', JSON.stringify(fake));

  // ── 5. 源码契约 ──────────────────────────────────────────────────────
  const src = readFileSync(new URL('../server/agents/permission-gate.ts', import.meta.url), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
  ok(src.includes('realContainment('), 'permission-gate 接入 realContainment');
  ok(/STRUCTURED_PATH_KEYS/.test(src), 'realpath 只作用于结构化路径键集合');
  const impl = readFileSync(new URL('../server/agents/path-realpath.ts', import.meta.url), 'utf8');
  ok(impl.includes('realpathSync.native'), '使用原生 realpathSync 解析符号链接 / Junction');
  ok(/TOCTOU/.test(impl), '注释如实声明 TOCTOU 边界');
} finally {
  rmSync(TMP, { recursive: true, force: true });
}

console.log(`\n${failures.length ? '❌' : '✅'} verify-permission-realpath：${checks.total - failures.length}/${checks.total} 通过\n`);
if (failures.length) {
  for (const x of failures) console.error(`  · ${x}`);
  console.error('');
  process.exit(1);
}
process.exit(0);
