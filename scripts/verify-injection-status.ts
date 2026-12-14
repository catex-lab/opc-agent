/**
 * C7：注入状态化闸门（2026-11-30）。
 *
 * ## 守的是什么
 *
 * 详情页的「指令注入」徽标必须说真话：
 *   1. 有提示词注入的（claude / workbuddy / HTTP 型）才标 supported；
 *   2. qoder 走的是 `--plugin-dir`，不是提示词注入，原因里不能谎称；
 *   3. 无接口（gemini / codex / hermes / pi…）明说 unsupported 与原因；
 *   4. HTTP 适配器真有内联注入，却因为缺 getCapabilities 被显示 unknown —— 修掉。
 *
 * ## 假绿陷阱
 *
 *   - 只测 injectionDeclFor 不测适配器：HTTP 那条永远 unknown 也绿。
 *   - 期望值从 TARGETS 派生：删一条就少一条断言，同源假绿（§34）。
 *   - 只测纯函数不测真服务端：名册漏字段照样绿。
 *
 * 真退版本探针：把 qoder 声明改成「提示词注入」→ 精确红；恢复 → 全绿。
 * 运行：npx tsx scripts/verify-injection-status.ts
 */
import './lib/temp-data-dir.js';

import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel: string) => {
  const p = path.join(ROOT, rel);
  return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '';
};
const stripComments = (s: string) =>
  s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

const failures: string[] = [];
let total = 0;
function ok(cond: boolean, label: string, detail?: unknown) {
  total++;
  const d = detail === undefined ? '' : ` —— ${String(detail)}`;
  if (!cond) {
    failures.push(label + d);
    console.log(`  ✗ ${label}${d}`);
  } else console.log(`  ✓ ${label}`);
}
function eq(actual: unknown, expected: unknown, label: string) {
  total++;
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) {
    failures.push(`${label}（实际 ${a}，期望 ${e}）`);
    console.log(`  ✗ ${label}\n      实际: ${a}\n      期望: ${e}`);
  } else console.log(`  ✓ ${label}`);
}

/** 手写契约：与源码 TARGETS 互校，期望值不同源（§34）。 */
const CONTRACT: Array<[string, string, string]> = [
  ['claude', 'supported', '提示词注入'],
  ['qoder', 'supported', '插件目录'],
  ['qoder-cn', 'supported', '插件目录'],
  ['gemini', 'unsupported', '零写入'],
  ['codex', 'unsupported', '尚未接'],
  ['cursor', 'unsupported', '外部挂载接口'],
  ['opencode', 'unsupported', '外部挂载接口'],
  ['zcode', 'unsupported', '外部接口'],
  ['workbuddy', 'supported', '提示词注入'],
  ['kimicode', 'supported', '提示词注入'],
  ['doubao', 'supported', '提示词注入'],
  ['kimicli', 'unsupported', '无 skills 子目录'],
  ['hermes', 'unsupported', '无挂载接口'],
  ['pi', 'unsupported', '无挂载接口'],
  ['antigravity', 'unsupported', '无挂载接口'],
  // 2026-12-01 接入的两家：help 里有没有参数、目录存不存在，都是实测过的。
  // 2026-12-10 B2：qwen 的 **MCP** 通道已接（`mcpMode: 'flag'` + `--mcp-config`），
  // 所以原因里不再能写「未接线」——那已经是假话。但这条矩阵讲的是**技能**
  // 注入，qwen 技能仍 unsupported（qoder 那套 plugin 壳没在 qwen 上验过），
  // 锚点改成「未核实」：哪天有人把 note 改成「已支持」，这条会立刻变红。
  ['qwen', 'unsupported', '未核实'],
  ['grok', 'unsupported', '零写入'],
  // 2026-12-14：deveco 接入后补进矩阵。目录存在（deveco 自建），但它是 OpenCode 系，
  // `--help` 里只有 `plugin <module>`，没有 --plugin-dir / --mcp-config ⇒ 技能送不进去。
  ['deveco', 'unsupported', '外部挂载接口'],
];

// 假 home 必须在 import targets 之前设好：TARGETS 在模块加载时把路径算死。
// 不碰用户真实的 ~/.claude 等目录（零写入红线）。
const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'opc-c7-home-'));
const claudeSkill = path.join(fakeHome, '.claude', 'skills', 'alpha');
fs.mkdirSync(claudeSkill, { recursive: true });
fs.writeFileSync(
  path.join(claudeSkill, 'SKILL.md'),
  '---\nname: alpha\ndescription: fixture\n---\n用 {{SKILL_DIR}}/x 跑一遍。\n',
  'utf8'
);
process.env.OPC_EXT_HOME = fakeHome;

let targets: any, inject: any, httpMod: any, caps: any;
try {
  targets = await import('../server/extensions/targets.js');
  inject = await import('../server/extensions/inject.js');
  httpMod = await import('../server/agents/adapters/http.js');
  caps = await import('../shared/agent-capabilities.js');
  ok(true, '0-0 模块可加载');
} catch (error) {
  ok(false, '0-0 模块可加载', (error as Error)?.message);
}

// 把假 home 里的技能导进临时 DB，skillsForAgent 才有真实可读证据。
if (targets) {
  const importer = await import('../server/extensions/import.js');
  importer.runImport();
}

// ============= [1] 手写矩阵 vs 源码清单 =============
console.log('\n[1] 注入能力矩阵：手写契约 vs 源码派生');
if (targets) {
  const derivedIds = targets.TARGETS.map((t: any) => t.agentId).sort();
  eq(derivedIds, CONTRACT.map(c => c[0]).sort(), '1-0 源码清单与手写契约条数/成员一致（增删都要改契约）');
  for (const [id, state, reason] of CONTRACT) {
    const decl = targets.injectionDeclFor(id);
    eq(decl.state, state, `1-1 ${id} 状态 = ${state}`);
    ok(typeof decl.reason === 'string' && decl.reason.includes(reason),
      `1-2 ${id} 原因如实（含「${reason}」）`, decl.reason);
    eq(decl.source, 'extension', `1-3 ${id} 证据来源标记为扩展表`);
  }
  const none = targets.injectionDeclFor('not-a-real-agent');
  eq(none.state, 'unsupported', '1-4 名单外 Agent 不猜支持');
} else ok(false, '1-0 模块可用（防止整段跳过假绿）');

// ============= [2] 声明与实际挂载方式对齐 =============
console.log('\n[2] 诚实性：声明的注入方式必须与真实代码路径一致');
if (targets && inject) {
  ok(String(inject.buildSkillsBlock('codex')) === '', '2-1 codex 没有提示词注入块（声明 unsupported 才诚实）');
  ok(String(inject.buildSkillsBlock('qoder')) === '', '2-2 qoder 没有提示词注入块');
  ok(/插件目录/.test(targets.injectionDeclFor('qoder').reason) &&
     !/提示词注入/.test(targets.injectionDeclFor('qoder').reason),
    '2-3 qoder 原因明说插件目录，不谎称提示词注入', targets.injectionDeclFor('qoder').reason);
  const forClaude = inject.skillsForAgent('claude');
  ok(Array.isArray(forClaude) && forClaude.length > 0, '2-4 claude 真有可读技能清单（supported 有证据）');
} else ok(false, '2-0 模块可用（防止整段跳过假绿）');

// ============= [3] 适配器能力位：HTTP 内联不再 unknown =============
console.log('\n[3] 适配器声明：HTTP 型真内联注入');
if (httpMod) {
  const adapter = new httpMod.HttpAdapter({
    descriptor: { id: 'test-http', name: '测试直连', kind: 'http', vendor: 'x', icon: 'x', description: 'x', capabilities: ['chat'] },
    http: { url: 'https://example.invalid/v1/chat', dialect: 'openai' },
  } as any);
  const decl = adapter.getCapabilities?.().injection;
  eq(decl?.state, 'supported', '3-1 HTTP 适配器声明 supported（不再全 unknown）');
  ok(/内联/.test(decl?.reason ?? ''), '3-2 原因说明是 system 提示内联', decl?.reason);
  ok(caps && caps.SESSION_CAPABILITIES.includes('injection'), '3-3 injection 是共享九键之一，不是第三份类型');
} else ok(false, '3-0 模块可用（防止整段跳过假绿）');

// ============= [4] 静态接线：双份类型 + 详情页 chip + 零写入 =============
console.log('\n[4] 静态接线：类型双份 / UI 出口 / 零写入红线');
{
  const srv = stripComments(read('server/agents/types.ts'));
  const front = stripComments(read('src/types.ts'));
  ok(/sessionCapabilities\??:/.test(srv) && /sessionCapabilities\??:/.test(front), '4-1 能力字段前后端双份');
  const detail = stripComments(read('src/components/AgentDetailSections.tsx'));
  ok(/data-session-capability/.test(detail) && /SESSION_CAPABILITIES/.test(detail),
    '4-2 详情页从共享键表渲染能力 chip');
  const meta = stripComments(read('shared/agent-capabilities.ts'));
  ok(/injection:\s*\{/.test(meta), '4-3 文案键表含 injection（中英双语）');
  const targetSrc = stripComments(read('server/extensions/targets.ts'));
  const injectSrc = stripComments(read('server/extensions/inject.ts'));
  // 写只发生在 dataDir 的镜像根；mkdirSync/writeFileSync 出现在镜像逻辑里
  // 是允许的，不能一刀切判红（那会把合法镜像也一起禁掉）。
  ok(!/writeFileSync|appendFileSync|mkdirSync/.test(targetSrc) &&
     /MIRROR_ROOT\s*=\s*path\.join\(dataDirPath/.test(injectSrc),
    '4-4 扩展层只写 dataDir 镜像根，不写用户 home 的 Agent 目录');
}

// ============= [5] 真服务端：名册里每个 Agent 都带注入状态 =============
console.log('\n[5] 真服务端：/api/agents 每条都说得出注入状态');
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
{
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const child = spawn('npx tsx server/index.ts', {
    cwd: ROOT, shell: true, windowsHide: true,
    env: { ...process.env, PORT: String(port), NODE_OPTIONS: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout?.on('data', d => (log += String(d)));
  child.stderr?.on('data', d => (log += String(d)));
  let ready = false;
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline && !ready) {
    if (child.exitCode != null) break;
    try { const r = await fetch(base + '/api/health'); if (r.ok) ready = true; }
    catch { await new Promise(r => setTimeout(r, 400)); }
  }
  ok(ready, '5-0 服务端就绪', ready ? undefined : log.slice(-500));
  if (ready) {
    const res = await fetch(base + '/api/agents');
    const body = await res.json() as any;
    const agents = body?.agents ?? [];
    ok(Array.isArray(agents) && agents.length > 0, '5-1 名册非空（防止 0 条假绿）', agents.length);
    const bad = agents.filter((a: any) => {
      const d = a.sessionCapabilities?.injection;
      return !d || !['supported', 'unsupported', 'unknown'].includes(d.state) ||
        typeof d.reason !== 'string' || !d.reason;
    });
    eq(bad.map((a: any) => a.id), [], '5-2 每条都有合法的注入状态与人话原因');
  }
  if (child.pid && child.exitCode == null) {
    spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  }
}

if (failures.length) {
  console.error(`\n[injection-status] ✗ ${failures.length}/${total} 失败`);
  for (const f of failures) console.error('  - ' + f);
  process.exit(1);
}
console.log(`\n[injection-status] ✓ ${total}/${total} 全绿`);
