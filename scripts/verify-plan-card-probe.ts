/**
 * 反向探针：把 planCard.ts 的编译逻辑改坏，主闸门必须精确变红。
 *
 * 变异点：compilePlanToScript 里把 assign 的字面量转义去掉——
 * 标题含引号/换行时会拼出语法坏掉的脚本。主闸门的两条断言
 * （「引号被转义」「换行被转义」）必须红。
 *
 * 探针故意不进 verify:ui 主链：它会临时改工作树。
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const target = path.resolve('src/planCard.ts');
const original = fs.readFileSync(target, 'utf8');
const needle = 'function jsString(value: string): string {\n  return JSON.stringify(value);\n}';
const mutant = 'function jsString(value: string): string {\n  return `"${value}"`;\n}';

if (!original.includes(needle)) {
  console.error('✗ 探针锚点没命中：源码已变，探针必须同步更新');
  process.exit(2);
}

let probePass = false;
try {
  fs.writeFileSync(target, original.replace(needle, mutant));
  const r = spawnSync('npm', ['run', 'verify:plan-card'], {
    cwd: process.cwd(),
    encoding: 'utf8',
    shell: process.platform === 'win32',
  });
  const out = (r.stdout ?? '') + (r.stderr ?? '');
  const redOnEscape = out.includes('引号被转义') || out.includes('换行被转义');
  const isRed = r.status !== 0 && redOnEscape;
  probePass = isRed;
  console.log(`探针变异后主闸门退出码 ${r.status}，转义断言变红：${redOnEscape}`);
  if (!isRed) {
    console.error('✗ 探针无效：改坏转义后主闸门没精确变红');
    console.error(out.slice(-1200));
  }
} finally {
  // 逐字节恢复，绝不留下变异
  fs.writeFileSync(target, original);
  const restored = fs.readFileSync(target, 'utf8');
  if (restored !== original) {
    console.error('✗ 恢复失败：源码与原件不一致');
    process.exit(3);
  }
}

console.log(probePass ? '✓ 反向探针有效：变异精确判红，源码已逐字节恢复' : '✗ 反向探针无效');
process.exit(probePass ? 0 : 1);
