/**
 * 远程中继（批次 1）闸门：
 *   1. 协议镜像漂移比对：shared/remote-relay.ts ↔ relay/lib/protocol.mjs（常量 + 纯函数行为）；
 *   2. 文件级反向探针：临时把 relay 侧白名单改错，确认漂移比对真的会判红，再恢复；
 *   3. 跑 relay 全套自动化测试（node --test，47 项：协议 / 配对锁定过期 / 队列 / 端到端）。
 *
 * 为什么值得单独守：
 *   中继与主仓库各有一份协议实现（relay 是独立可部署的 JS 包，不能依赖主仓库 TS），
 *   两边任何一边偷偷改了白名单 / 权限映射 / 签名串，线上表现是「配对成功但命令全被拒」
 *   或「验签永远失败」，只看测试绿看不出来 —— 必须显式比对两份镜像。
 *
 * 运行：npx tsx scripts/verify-remote-relay.ts
 */
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as shared from '../shared/remote-relay.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RELAY_PROTOCOL_FILE = path.join(ROOT, 'relay/lib/protocol.mjs');

const failures: string[] = [];
const checks = { total: 0 };

function ok(cond: boolean, label: string, detail?: string) {
  checks.total++;
  if (!cond) failures.push(detail ? `${label} —— ${detail}` : label);
}

function eq<T>(actual: T, expected: T, label: string) {
  checks.total++;
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) failures.push(`${label}\n      实际: ${a}\n      期望: ${e}`);
}

type RelayProtocolModule = {
  PROTOCOL: Record<string, unknown>;
  validateFrame: (raw: unknown) => { ok: boolean; error?: string; frame?: unknown };
  normalizePairCode: (raw: unknown) => string;
  isPairCodeFormat: (code: unknown) => boolean;
  permissionForCommand: (type: string) => string | null;
  commandAllowed: (perms: unknown, type: string) => boolean;
  normalizePermissions: (input: unknown) => Record<string, boolean>;
  opcHelloSigningString: (input: { deviceId: string; ts: number; nonce: string }) => string;
  exceedsFrameLimit: (text: string) => boolean;
};

let importCounter = 0;
async function loadRelayProtocol(): Promise<RelayProtocolModule> {
  importCounter += 1;
  const url = `${pathToFileURL(RELAY_PROTOCOL_FILE).href}?v=${Date.now()}-${importCounter}`;
  return (await import(url)) as RelayProtocolModule;
}

/** 漂移比对（纯函数）：返回不一致项列表，空数组 = 两份镜像一致 */
function detectDrift(relayMod: RelayProtocolModule): string[] {
  const drift: string[] = [];
  if (JSON.stringify(relayMod.PROTOCOL) !== JSON.stringify(shared.REMOTE_RELAY_PROTOCOL)) {
    drift.push('PROTOCOL 常量与 shared/remote-relay.ts 的 REMOTE_RELAY_PROTOCOL 不一致');
  }

  // 纯函数行为对照：同一批输入两边结果必须逐项相同
  const sampleFrames: unknown[] = [
    { v: 1, id: 'a', kind: 'command', type: 'ping', ts: 1000 },
    { v: 1, id: 'a', kind: 'event', type: 'run.started', ts: 1000, enc: null, payload: {} },
    { v: 2, id: 'a', kind: 'command', type: 'ping', ts: 1000 },
    { v: 1, id: '', kind: 'command', type: 'ping', ts: 1000 },
    { v: 1, id: 'a', kind: 'nope', type: 'ping', ts: 1000 },
    { v: 1, id: 'a', kind: 'command', type: 'ping', ts: 1000, enc: 'x' },
    { v: 1, id: 'a', kind: 'command', type: 'ping', ts: 1000, payload: [] },
    { v: 1, id: 'a', kind: 'response', type: 'ping', ts: 1000, replyTo: 'b', payload: { ok: true } },
    null,
    [],
  ];
  for (const raw of sampleFrames) {
    const a = shared.validateRelayFrame(raw);
    const b = relayMod.validateFrame(raw);
    if (a.ok !== b.ok || (a.ok === false && a.error !== b.error)) {
      drift.push(`validateFrame 结果不一致：${JSON.stringify(raw)} → shared=${JSON.stringify(a)} relay=${JSON.stringify(b)}`);
    }
  }

  for (const raw of ['abcd-efgh', ' ABCD EFGH ', null, 'abc', 'ABCDEFG0']) {
    if (shared.normalizePairCode(raw) !== relayMod.normalizePairCode(raw)) {
      drift.push(`normalizePairCode 不一致：${JSON.stringify(raw)}`);
    }
    if (shared.isPairCodeFormat(shared.normalizePairCode(raw)) !== relayMod.isPairCodeFormat(relayMod.normalizePairCode(raw))) {
      drift.push(`isPairCodeFormat 不一致：${JSON.stringify(raw)}`);
    }
  }

  for (const type of ['agents.list', 'runs.active', 'run.status', 'ping', 'chat.send', 'group.send', 'run.stop', 'approval.respond', 'fs.read']) {
    if (shared.relayPermissionForCommand(type) !== relayMod.permissionForCommand(type)) {
      drift.push(`permissionForCommand 不一致：${type}`);
    }
    for (const perms of [
      { read: true, dispatch: false, approve: false },
      { read: false, dispatch: true, approve: false },
      { read: true, dispatch: true, approve: false },
      { read: true, dispatch: true, approve: true },
      null,
    ]) {
      if (shared.relayCommandAllowed(perms, type) !== relayMod.commandAllowed(perms, type)) {
        drift.push(`commandAllowed 不一致：${type} / ${JSON.stringify(perms)}`);
      }
    }
  }

  const samplePerm = { read: true, dispatch: 'yes', approve: false };
  if (JSON.stringify(shared.normalizeRelayPermissions(samplePerm)) !== JSON.stringify(relayMod.normalizePermissions(samplePerm))) {
    drift.push('normalizePermissions 不一致');
  }

  for (const sample of [
    { deviceId: 'dev-1', ts: 1700000000000, nonce: 'n-12345678' },
    { deviceId: '另一台', ts: 42, nonce: 'nonce' },
  ]) {
    if (shared.opcHelloSigningString(sample) !== relayMod.opcHelloSigningString(sample)) {
      drift.push(`opcHelloSigningString 不一致：${JSON.stringify(sample)}`);
    }
  }

  if (shared.REMOTE_RELAY_PROTOCOL.limits.maxFrameBytes !== (relayMod.PROTOCOL.limits as { maxFrameBytes: number }).maxFrameBytes) {
    drift.push('maxFrameBytes 不一致');
  }
  return drift;
}

// ============= 1. 协议镜像一致 =============
const relayProtocol = await loadRelayProtocol();
const drift = detectDrift(relayProtocol);
eq(drift, [], '协议镜像一致（shared/remote-relay.ts ↔ relay/lib/protocol.mjs）');
ok(JSON.stringify(shared.REMOTE_RELAY_PROTOCOL).includes('"approval.respond":"approve"'), '共享协议含 approval.respond → approve 映射');
ok(
  (relayProtocol.PROTOCOL.limits as { maxFrameBytes: number }).maxFrameBytes === 256 * 1024,
  '帧大小上限为 256KB（方案 §4.4）'
);

// ============= 2. 文件级反向探针：改坏 relay 侧白名单必须判红，恢复后回到一致 =============
{
  const original = readFileSync(RELAY_PROTOCOL_FILE, 'utf8');
  const broken = original.replace("'chat.send': 'dispatch'", "'chat.send': 'read'");
  ok(broken !== original, '反向探针：确实能定位到 relay 侧 chat.send 权限行');
  try {
    writeFileSync(RELAY_PROTOCOL_FILE, broken, 'utf8');
    const mutated = await loadRelayProtocol();
    const mutatedDrift = detectDrift(mutated);
    ok(mutatedDrift.length > 0, '反向探针：relay 侧 chat.send 权限被改后漂移比对判红');
    ok(
      mutatedDrift.some(d => d.includes('PROTOCOL 常量')),
      '反向探针：命中项明确指向 PROTOCOL 常量不一致',
      mutatedDrift.join('; ')
    );
  } finally {
    writeFileSync(RELAY_PROTOCOL_FILE, original, 'utf8');
  }
  const restored = await loadRelayProtocol();
  eq(detectDrift(restored), [], '反向探针恢复：protocol.mjs 还原后漂移比对回到一致');
  eq(readFileSync(RELAY_PROTOCOL_FILE, 'utf8'), original, '反向探针恢复：文件内容逐字节还原');
}

// ============= 3. relay 自动化测试（node --test） =============
const MIN_RELAY_TESTS = 47;
const proc = spawnSync(process.execPath, ['--test', '--test-reporter=tap', 'relay/test/*.test.mjs'], {
  cwd: ROOT,
  encoding: 'utf8',
  timeout: 120_000,
  env: { ...process.env, NODE_OPTIONS: '' },
});
const out = `${proc.stdout ?? ''}\n${proc.stderr ?? ''}`;
const num = (re: RegExp) => {
  const m = re.exec(out);
  return m ? Number(m[1]) : -1;
};
const tests = num(/^# tests (\d+)$/m);
const pass = num(/^# pass (\d+)$/m);
const fail = num(/^# fail (\d+)$/m);
const skipped = num(/^# skipped (\d+)$/m);

ok(proc.status === 0, 'relay 测试进程退出码为 0', `status=${proc.status} signal=${proc.signal}`);
ok(tests >= MIN_RELAY_TESTS, `relay 测试数 ≥ ${MIN_RELAY_TESTS}（防空跑假绿）`, `实际 tests=${tests}`);
ok(pass === tests && tests > 0, 'relay 测试全部通过（pass === tests）', `pass=${pass} tests=${tests}`);
ok(fail === 0, 'relay 测试无失败', `fail=${fail}`);
ok(skipped === 0, 'relay 测试无跳过', `skipped=${skipped}`);
ok(/ok \d+ - 离线队列/.test(out), '测试输出含「离线队列」端到端用例（证明真跑到业务断言）');
ok(/ok \d+ - 配对码过期与锁定/.test(out), '测试输出含「配对码过期与锁定」端到端用例');
ok(/ok \d+ - 重复 id 幂等/.test(out), '测试输出含「重复 id 幂等」用例');
ok(/ok \d+ - 帧大小上限/.test(out), '测试输出含「帧大小上限」用例');

if (fail !== 0 || proc.status !== 0) {
  const failing = out
    .split('\n')
    .filter(l => /^not ok /.test(l) || /^\s+error:/.test(l))
    .slice(0, 30);
  failures.push(`relay 测试失败明细：\n    ${failing.join('\n    ')}`);
}

// ============= 结果 =============
if (failures.length === 0) {
  console.log(`\n✅ verify-remote-relay：${checks.total}/${checks.total} 通过（relay 测试 ${pass}/${tests}，漂移比对 + 反向探针有效）\n`);
  process.exit(0);
}

console.error(`\n❌ verify-remote-relay：${checks.total - failures.length}/${checks.total} 通过\n`);
for (const f of failures) console.error(`  · ${f}`);
console.error('');
process.exit(1);
