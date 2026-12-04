/**
 * 反向探针：把 group-review.ts 的「可采纳校验」删掉，主闸门必须精确变红。
 *
 * 变异点：applyDecision 的 adopt 分支去掉 `if (!target.adoptable)` 守卫。
 * 这正是「冲突不假装安全」那条铁律的实现位置 —— 少了它，UI 藏没藏按钮
 * 都不重要了，服务端会直接对冲突槽位发起合并。
 *
 * 期望变红的断言（三条，缺一条说明探针没打到关键路径）：
 *   · 冲突：拒绝原因与快照同源（error 里出现「同一文件」）
 *   · 冲突：状态不变（拒绝不留副作用）
 *   · 契约：可采纳校验在合并之前
 *
 * 探针故意不进 verify:ui 主链：它会临时改工作树。
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const target = path.resolve('server/group-review.ts');
const original = fs.readFileSync(target, 'utf8');

const needle = `  if (!target.adoptable) {
    return {
      ok: false,
      action,
      agentId,
      note: '',
      error: target.blockedReason ?? '该槽位当前不可采纳',
    };
  }`;
const mutant = `  /* 探针：可采纳校验被移除 */`;

if (!original.includes(needle)) {
  console.error('✗ 探针锚点没命中：源码已变，探针必须同步更新');
  process.exit(2);
}

const EXPECTED_RED = ['冲突：拒绝原因与快照同源', '冲突：状态不变', '契约：可采纳校验在合并之前'];

let probePass = false;
try {
  fs.writeFileSync(target, original.replace(needle, mutant));
  const r = spawnSync('npm', ['run', 'verify:group-review'], {
    cwd: process.cwd(),
    encoding: 'utf8',
    shell: process.platform === 'win32',
  });
  const out = (r.stdout ?? '') + (r.stderr ?? '');
  const redHits = EXPECTED_RED.filter(label => out.includes(`✗ ${label}`));
  const isRed = r.status !== 0 && redHits.length === EXPECTED_RED.length;
  probePass = isRed;
  console.log(`探针变异后主闸门退出码 ${r.status}，精确变红 ${redHits.length}/${EXPECTED_RED.length}：${redHits.join('、')}`);
  if (!isRed) {
    console.error('✗ 探针无效：删掉可采纳校验后主闸门没有精确变红');
    console.error(out.slice(-1500));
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
