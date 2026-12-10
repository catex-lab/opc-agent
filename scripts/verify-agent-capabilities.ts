/**
 * C1：会话控制能力契约闸门（2026-11-30）。
 *
 * ## 守的是什么
 *
 * 项目里已有 `shared/capabilities.ts`（P2 过程能力：thinking / tool / usage…），
 * 那是「这一轮真的吐出了什么事件」。本闸门守的是**另一件事**：
 * 「这个 Agent 的宿主能不能 steer / rollback / fork / 投影子代理 / 接 MCP /
 * 注入指令」。两者同名近义，混起来就会出现「看到 thinking 块就以为能回滚」的假绿。
 *
 * 三条硬规矩：
 *   1. 能力值只能是 `supported` / `unsupported` / `unknown` + 人话原因；
 *      **裸 `true` 一律归为 unknown** —— 硬编码 true 是最典型的假控件来源。
 *   2. 不读 agentId 猜能力。拿不到就是 unknown，不许「Codex 应该有 MCP」这种推断。
 *   3. `usage_update`（上下文占用）与本轮 `usage.tokens`（消耗）不是一回事，
 *      contextUsage 能力不得被当成成本能力。
 *
 * 覆盖：
 *   [1] 纯函数契约：固定键集 / 补全 unknown / 裸 true 拒绝 / 未知带原因 / 源码不读 agentId
 *   [2] SPI：`AgentProvider.getCapabilities?()` 存在，三条线（CLI / ACP / SDK 含两家厂商）实现
 *   [3] 真服务端：`GET /api/agents` 每条都带形状合法的 sessionCapabilities，Codex MCP 明说 unsupported
 *   [4] 前端：`AgentInfo` 有字段，详情页渲染能力徽标并消费 canUse
 *
 * 反向探针（真退版本，不写假分支）：
 *   备份 `shared/agent-capabilities.ts` → 把 normalize 改成「裸 true 直接 supported」→
 *   本闸门 [1] 必须精确变红 → 恢复 → 再绿。
 *
 * 运行：npx tsx scripts/verify-agent-capabilities.ts
 */
import './lib/temp-data-dir.js';

import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
/** 缺文件返回空串；每条静态断言都必须先证明源码非空，否则「没找到」会假绿 */
const read = (rel: string) => {
  const p = path.join(ROOT, rel);
  return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '';
};
/** 剥注释再断言，避免注释里的字样制造假绿（§4 纪律） */
const stripComments = (s: string) =>
  s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

const failures: string[] = [];
let total = 0;
function ok(cond: boolean, label: string, detail?: unknown) {
  total++;
  if (cond) {
    console.log(`  ✓ ${label}`);
  } else {
    const d = detail === undefined ? '' : ` —— ${String(detail)}`;
    console.log(`  ✗ ${label}${d}`);
    failures.push(detail === undefined ? label : `${label}${d}`);
  }
}
function eq(actual: unknown, expected: unknown, label: string) {
  total++;
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a === e) console.log(`  ✓ ${label}`);
  else {
    console.log(`  ✗ ${label}\n      实际: ${a}\n      期望: ${e}`);
    failures.push(`${label}（实际 ${a}，期望 ${e}）`);
  }
}

/** 手写契约清单：期望值绝不从被测模块派生（§34） */
const SESSION_CAPABILITY_KEYS = [
  'steer',
  'rollback',
  'fork',
  'subagent',
  'plan',
  'contextUsage',
  'mode',
  // B1 手写契约：新增这四项时必须真的接了对应能力，不许自动从源码派生
  'commands',
  'compaction',
  'diff',
  'terminal',
  'mcp',
  'injection',
];
const VALID_STATES = ['supported', 'unsupported', 'unknown'];

// ================= [1] 纯契约 =================
console.log('\n[1] 纯函数契约：三态 + 人话原因 + 裸 true 拒绝');
let mod: Record<string, any> | null = null;
try {
  mod = (await import('../shared/agent-capabilities.js')) as Record<string, any>;
  ok(true, '1-0 契约模块可加载');
} catch (error) {
  ok(false, '1-0 契约模块可加载', (error as Error)?.message);
}

if (mod) {
  const { SESSION_CAPABILITIES, normalizeSessionCapabilities, canUse, capabilityReason } = mod;

  eq([...SESSION_CAPABILITIES].sort(), [...SESSION_CAPABILITY_KEYS].sort(), '1-1 键集来自手写契约清单');

  const partial = normalizeSessionCapabilities({ steer: 'supported', plan: 'unsupported' });
  eq(Object.keys(partial).sort(), [...SESSION_CAPABILITY_KEYS].sort(), '1-2 局部声明补全为完整键集');
  eq(partial.steer?.state, 'supported', '1-3 supported 原样保留');
  eq(partial.plan?.state, 'unsupported', '1-4 unsupported 原样保留');
  eq(partial.fork?.state, 'unknown', '1-5 未提供 = unknown（不许猜）');

  const rawTrue = normalizeSessionCapabilities({ steer: true, mcp: true });
  eq(rawTrue.steer?.state, 'unknown', '1-6 裸 true 不许当 supported（假控件防线）');
  eq(rawTrue.mcp?.state, 'unknown', '1-7 裸 true 对 MCP 同样拒绝');
  ok(Boolean(rawTrue.steer?.reason), '1-8 裸 true 降级后必须给人话原因', rawTrue.steer?.reason);
  const rawFalse = normalizeSessionCapabilities({ subagent: false });
  eq(rawFalse.subagent?.state, 'unknown', '1-9 裸 false 也不许当 unsupported');

  const full = normalizeSessionCapabilities({});
  for (const key of SESSION_CAPABILITY_KEYS) {
    ok(VALID_STATES.includes(full[key]?.state), `1-10 ${key} 三态之一`, full[key]?.state);
    ok(typeof full[key]?.reason === 'string' && full[key].reason.trim().length >= 4,
      `1-11 ${key} unknown 带人话原因`, full[key]?.reason);
    ok(canUse(full, key) === false, `1-12 ${key} unknown 时 canUse=false（不画假控件）`);
  }
  ok(canUse(partial, 'steer') === true, '1-13 supported 时 canUse=true');
  ok(canUse(partial, 'plan') === false, '1-14 unsupported 时 canUse=false');
  ok(canUse(partial, 'missing-key' as any) === false, '1-15 未知键不许被当成可用');
  ok(typeof capabilityReason(partial, 'fork') === 'string' && capabilityReason(partial, 'fork').length > 0,
    '1-16 能力原因有统一出口');

  // contextUsage 是「上下文占用」，不是「本轮消耗」；语义不许被混成成本能力
  const ctx = normalizeSessionCapabilities({ contextUsage: 'supported' });
  ok(canUse(ctx, 'contextUsage') === true && !('cost' in ctx),
    '1-17 contextUsage 不产生 cost 能力位（语义分离）');
}

const sharedSrc = stripComments(read('shared/agent-capabilities.ts'));
ok(sharedSrc.length > 0, '1-18a 契约源文件存在（防止下面「没找到」假绿）');
ok(sharedSrc.length > 0 && !/\bagentId\b/.test(sharedSrc), '1-18 能力归一函数不读 agentId（禁按名字猜）');
ok(sharedSrc.length > 0 && !/0\.0\.0\.0/.test(sharedSrc), '1-19 契约层不含公网监听字面量');
ok(sharedSrc.length > 0 && /supported/.test(sharedSrc) && /unsupported/.test(sharedSrc) && /unknown/.test(sharedSrc),
  '1-20 三态在源码中都有落点（剥注释后）');

// ================= [2] SPI 契约 =================
console.log('\n[2] AgentProvider SPI 与三适配器声明');
const typesSrc = stripComments(read('server/agents/types.ts'));
ok(typesSrc.length > 0 && /getCapabilities\s*\?\s*\(\s*\)\s*:\s*SessionCapabilities/.test(typesSrc),
  '2-1 AgentProvider 有可选 getCapabilities(): SessionCapabilities 契约位');
ok(typesSrc.length > 0 && /SessionCapabilities/.test(typesSrc), '2-2 types.ts 显式引用会话能力类型');
for (const file of ['cli', 'acp', 'sdk', 'claude-sdk', 'codex-sdk']) {
  const src = stripComments(read(`server/agents/adapters/${file}.ts`));
  ok(src.length > 0 && /getCapabilities\s*\(/.test(src), `2-3 ${file} 适配器实现 getCapabilities()`);
}

// ================= [3] 真服务端路由 =================
console.log('\n[3] 真服务端：GET /api/agents 下发会话能力');
async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const address = srv.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      srv.close(() => resolve(port));
    });
  });
}
function killTree(child: ReturnType<typeof spawn> | undefined) {
  if (!child || child.exitCode != null) return;
  const pid = child.pid;
  if (!pid) return;
  if (process.platform === 'win32') {
    spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  } else {
    child.kill('SIGTERM');
  }
}
{
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const dataDir = fs.mkdtempSync(path.join(ROOT, '.tmp', 'cap-srv-'));
  const child = spawn('npx tsx server/index.ts', {
    cwd: ROOT,
    shell: true,
    windowsHide: true,
    env: { ...process.env, PORT: String(port), OPC_DATA_DIR: dataDir, NODE_OPTIONS: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout?.on('data', d => (log += String(d)));
  child.stderr?.on('data', d => (log += String(d)));
  let ready = false;
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline && !ready) {
    if (child.exitCode != null) break;
    try {
      const r = await fetch(`${base}/api/sessions`);
      if (r.ok) ready = true;
    } catch {
      await new Promise(r => setTimeout(r, 400));
    }
  }
  ok(ready, '3-1 服务端就绪', ready ? undefined : log.slice(-600));
  if (ready) {
    const payload = await (await fetch(`${base}/api/agents`)).json() as {
      agents?: Array<{ id: string; sessionCapabilities?: Record<string, any> }>;
    };
    const agents = payload.agents ?? [];
    ok(agents.length > 0, '3-2 名册非空（防止 0 条把形状断言全跳过）', agents.length);
    let shapeOk = true;
    let noRawBoolean = true;
    let allReasons = true;
    for (const a of agents) {
      const caps = a.sessionCapabilities;
      if (!caps || typeof caps !== 'object') { shapeOk = false; continue; }
      if (Object.keys(caps).sort().join(',') !== [...SESSION_CAPABILITY_KEYS].sort().join(',')) shapeOk = false;
      for (const key of SESSION_CAPABILITY_KEYS) {
        const v = caps[key];
        if (typeof v === 'boolean' || !VALID_STATES.includes(v?.state)) noRawBoolean = false;
        if (v?.state === 'unknown' && (!(typeof v?.reason === 'string') || v.reason.trim().length < 4)) allReasons = false;
      }
    }
    ok(shapeOk, '3-3 每条 Agent 都带完整键集');
    ok(noRawBoolean, '3-4 三态合法，没有裸 boolean 漏到前端');
    ok(allReasons, '3-5 所有 unknown 都有人话原因');
    const codex = agents.find(a => a.id === 'codex');
    ok(codex?.sessionCapabilities?.mcp?.state === 'unsupported',
      '3-6 Codex SDK 无 MCP：明说 unsupported，不假装支持', codex?.sessionCapabilities?.mcp);
    ok(Boolean(codex?.sessionCapabilities?.mcp?.reason), '3-7 Codex 无 MCP 的原因非空');
  }
  killTree(child);
  try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* 占用忽略 */ }
}

// ================= [4] 前端消费 =================
console.log('\n[4] 前端字段与能力徽标');
const feTypes = stripComments(read('src/types.ts'));
ok(feTypes.length > 0 && /sessionCapabilities\s*\??\s*:/.test(feTypes),
  '4-1 前端 AgentInfo 有 sessionCapabilities 字段');
const detailSrc = stripComments(read('src/components/AgentDetailSections.tsx'));
ok(detailSrc.length > 0 && /sessionCapabilities/.test(detailSrc),
  '4-2 详情页消费会话能力（不是只下发不渲染）');
ok(detailSrc.length > 0 && /canUse\s*\(/.test(detailSrc),
  '4-3 详情页通过 canUse 判显隐（未知不画假控件）');
ok(detailSrc.length > 0 && /unsupported|unknown/.test(detailSrc),
  '4-4 详情页能把「不支持 / 未知」说出口');

if (failures.length) {
  console.error(`\n[agent-capabilities] ✗ ${failures.length}/${total} 失败`);
  for (const f of failures) console.error('  - ' + f);
  process.exit(1);
}
console.log(`\n[agent-capabilities] ✓ ${total}/${total} 全绿`);
