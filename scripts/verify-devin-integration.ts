/**
 * Devin CLI 接入闸门（2026-12-21）。
 *
 * ## 为什么需要这一条
 *
 * Devin CLI（Cognition）走的是官方 ACP 服务器 `devin acp`，协议层复用既有
 * `AcpAdapter` + VANILLA flavor，没有新写一行适配器代码。复用带来的风险与
 * deveco 那次同类：**没有专门闸门时，定义里的关键约束（id / family /
 * 启动参数 / 进程模型 / 登录态路径 / 转正清单）被谁改掉都不会有人发现**，
 * 界面上照样能打开，只是某天启动参数缺了 `--process-model in-process`、
 * 留下后台 daemon，或者 id 被改成 `devin` 让历史会话变成孤儿。
 *
 * ## 四段
 *
 *   [1] 静态契约：id/name/vendor/kind/family/surface/region/能力/ACP argv/
 *       模型可切/extraPaths/authFiles/安装来源
 *   [2] 转正与清单：comingSoon 占位已移除（同 id 转正）、AGENT_DEFS 恰好一条、
 *       图标资源与 AGENT_LOGOS 登记都在位
 *   [3] 协议层实测夹具：2026-12-21 本机 `devin acp`（3000.17.27 / Free）
 *       抓到的 `session/update` 原文喂给 `mapUpdate`，产出事件逐条比对；
 *       权限档映射只认对方真实列出的 mode 值（Devin 无 `default` 档，不许编）
 *   [4] 反向探针（**真退版本**）：把 `acp.args` 改成只剩 `['acp']`，
 *       起子进程重跑本闸门，断言 [1] 精确变红并打印「探针有效」，再恢复成绿
 *
 * 运行：npx tsx scripts/verify-devin-integration.ts
 *      加 `--no-probe` 跳过 [4]（子进程用，避免递归）
 */
import './lib/temp-data-dir.js';

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SELF = path.join('scripts', 'verify-devin-integration.ts');
const WITH_PROBE = !process.argv.includes('--no-probe');

/** 缺文件返回空串；每条静态断言都必须先证明源码非空，否则「没找到」会假绿 */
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
  if (cond) console.log(`  ✓ ${label}`);
  else {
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
const section = (t: string) => console.log(`\n— ${t}`);

/* ══════════════════════════════════════════════════════════════════════
 * 实测夹具（**真跑抓的，不是照文档编的**）
 *
 * 采集：2026-12-21 13:50，本机 `devin 3000.17.27`（Devin Free，已登录），
 * `devin acp --process-model in-process` 的 `session/update` 通知原文。
 * 只保留字段名与值，`_meta.cognition.ai/*` 里的时间戳保留原值（每次不同，
 * 只为证明它们是厂商私有元数据、映射器不该依赖它们）。
 * ══════════════════════════════════════════════════════════════════════ */
const FIXTURE = {
  thought: {
    sessionUpdate: 'agent_thought_chunk',
    content: { type: 'text', text: 'Simple' },
    _meta: { 'cognition.ai/timestamp': '2026-12-21T05:47:31.955221700+00:00' },
  },
  message: {
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: 'hello-opc\n' },
    _meta: { 'cognition.ai/timestamp': '2026-12-21T05:47:34.082149700+00:00' },
  },
  usage: {
    sessionUpdate: 'usage_update',
    used: 12972,
    size: 262144,
    _meta: {
      'cognition.ai/inputTokens': 12943,
      'cognition.ai/outputTokens': 29,
      'cognition.ai/cachedReadTokens': 512,
    },
  },
  tool: {
    sessionUpdate: 'tool_call',
    toolCallId: 'call-dbfd70e7-d21c-4422-a15a-69537480a056',
    title: 'Ran echo',
    kind: 'execute',
    rawInput: { command: 'echo hello-opc' },
    _meta: { 'cognition.ai/inferenceToolName': 'exec' },
  },
  toolDone: {
    sessionUpdate: 'tool_call_update',
    toolCallId: 'call-dbfd70e7-d21c-4422-a15a-69537480a056',
    status: 'completed',
    _meta: { 'cognition.ai/inferenceToolName': 'exec' },
  },
  mode: {
    sessionUpdate: 'current_mode_update',
    currentModeId: 'accept-edits',
  },
} as const;

const { AGENT_DEFS, INSTALL_HOSTS, findDef } = await import('../server/agents/definitions.js');
const { COMING_SOON_AGENTS, comingSoonIds } = await import('../server/agents/comingSoon.js');
const { mapUpdate } = await import('../server/agents/adapters/acp.js');
const { flavorFor, VANILLA } = await import('../server/agents/adapters/acp-flavors.js');
const { pickAcpModeValue } = await import('../shared/model-route.js');

/* ═════════════ [1] 静态契约 ═════════════ */
section('[1] 静态契约：定义表里的 devin-cli');
{
  const devin = findDef('devin-cli');
  ok(Boolean(devin), '1-1 findDef 找得到 devin-cli');
  if (devin) {
    const d = devin.descriptor;
    eq(d.id, 'devin-cli', '1-2 id 沿用 comingSoon 占位名 devin-cli');
    eq(d.name, 'Devin CLI', '1-3 显示名');
    eq(d.vendor, 'Cognition', '1-4 厂商');
    eq(d.kind, 'acp', '1-5 接入通道 kind=acp（走 devin acp）');
    eq(d.surface, 'acp', '1-6 产品形态 surface=acp');
    eq(d.family, 'devin', '1-7 独立 family');
    eq(d.familyName, 'Devin', '1-8 族名');
    eq(d.region, 'intl', '1-9 只有国际站（region=intl）');
    eq(d.authScope, 'devin', '1-10 独立账号体系 authScope=devin');
    eq(d.icon, 'devin', '1-11 icon 键与族同名');
    eq(d.command, 'devin', '1-12 探测命令名 devin');
    eq(
      d.capabilities.slice().sort(),
      ['chat', 'code', 'tools', 'write'],
      '1-13 能力声明 chat/code/write/tools'
    );
    eq(
      d.eventCapabilities.slice().sort(),
      ['thinking', 'tool', 'usage'],
      '1-14 事件能力按实测声明 thinking/tool/usage'
    );
    ok(
      (d.installHint ?? '').includes('irm https://static.devin.ai/cli/setup.ps1'),
      '1-15 installHint 给出官方 PowerShell 安装脚本',
      d.installHint
    );
    ok(
      (d.installHint ?? '').includes('devin auth login'),
      '1-16 installHint 说明装完要 devin auth login',
      d.installHint
    );

    // ACP 启动参数：devin acp + 进程模型显式 in-process
    const args = devin.acp?.args ?? [];
    eq(args[0], 'acp', '1-17 启动参数以 acp 子命令开头');
    const pm = args.indexOf('--process-model');
    eq(pm >= 0 ? args[pm + 1] : null, 'in-process', '1-18 显式 --process-model in-process（不留后台 daemon）');
    eq(args.length, 3, '1-19 启动参数恰好三条（acp / --process-model / in-process）');

    eq(devin.modelSelection, 'client', '1-20 模型可在会话内切（modelSelection=client）');
    ok(
      (devin.extraPaths ?? []).some(p => p.toLowerCase().includes('devin') && p.includes('cli\\bin')),
      '1-21 extraPaths 含官方安装目录 %LOCALAPPDATA%\\devin\\cli\\bin',
      JSON.stringify(devin.extraPaths)
    );
    ok(
      (devin.authFiles ?? []).some(p => p.includes('devin/credentials.toml')),
      '1-22 authFiles 指向 devin 的 credentials.toml（登录态判据）',
      JSON.stringify(devin.authFiles)
    );

    // 安装来源（INSTALL_INFO 合并进 descriptor.install）
    const inst = d.install;
    ok(Boolean(inst), '1-23 安装来源元数据已登记（INSTALL_INFO 合并进来）');
    if (inst) {
      eq(inst.method, 'script', '1-24 method=script（官方安装脚本）');
      eq(inst.requires, 'powershell', '1-25 requires=powershell（Git Bash/CMD 跑不了）');
      ok(/^irm\s/.test(inst.command ?? ''), '1-26 command 是 PowerShell 下载并执行形态', inst.command);
      eq(inst.url, 'https://static.devin.ai/cli/setup.ps1', '1-27 url 指向官方脚本原文');
      const host = new URL(inst.url ?? 'https://x.invalid').host;
      ok((INSTALL_HOSTS as readonly string[]).includes(host), '1-28 脚本主机在 INSTALL_HOSTS 白名单里', host);
      ok(/devin auth login/.test(inst.note ?? ''), '1-29 note 保留登录步骤 devin auth login', inst.note);
    }
  }
}

/* ═════════════ [2] 转正与清单一致 ═════════════ */
section('[2] 转正：comingSoon 移除 + AGENT_DEFS 恰好一条 + 图标登记');
{
  ok(!comingSoonIds().includes('devin-cli'), '2-1 comingSoon 占位清单不再含 devin-cli（已转正）');
  eq(COMING_SOON_AGENTS.length, 2, '2-2 占位清单剩 2 家（2026-12-24 四家 ACP 转正后从 6 减到 2，只剩 kiro-cli / comate-cli）');
  eq(
    AGENT_DEFS.filter(x => x.descriptor.id === 'devin-cli').length,
    1,
    '2-3 定义表里有且仅有一条 id=devin-cli'
  );

  const svgRel = 'src/assets/agent-logos/devin.svg';
  const svgPath = path.join(ROOT, svgRel);
  ok(fs.existsSync(svgPath), `2-4 图标资源 ${svgRel} 存在`);
  const svg = read(svgRel);
  ok(svg.length > 200, '2-5 图标文件非空（不是空壳）', `size=${svg.length}`);
  ok(/<svg[^>]*viewBox="0 0 24 24"/.test(svg), '2-6 图标带 viewBox（可缩放不裁切）');
  ok(/#3969CA/i.test(svg), '2-7 图标含品牌色 #3969CA');

  const logosSrc = stripComments(read('src/agentLogos.ts'));
  ok(/import devinLogo from '\.\/assets\/agent-logos\/devin\.svg'/.test(logosSrc), '2-8 引入了 devin.svg');
  ok(/^\s{2}devin:\s*\{/m.test(logosSrc), '2-9 AGENT_LOGOS 登记了 devin 条目');
  const devin = findDef('devin-cli');
  const iconKey = devin?.descriptor.icon ?? '';
  ok(/^\s{2}devin:\s*\{/m.test(logosSrc) && iconKey === 'devin', '2-10 descriptor.icon 与 AGENT_LOGOS 的 key 对上');
}

/* ═════════════ [3] ACP 协议层实测夹具 ═════════════ */
section('[3] 协议层：实测 session/update 夹具 → 统一事件');
{
  ok(flavorFor('devin-cli') === VANILLA, '3-1 Devin 走 VANILLA flavor（无厂商特判，引用相等）');
  eq(flavorFor('devin-cli').id, 'vanilla', '3-2 flavor id 是 vanilla');

  eq(mapUpdate(FIXTURE.thought as never, VANILLA), { type: 'thinking', content: 'Simple' },
    '3-3 agent_thought_chunk → thinking 事件');
  eq(mapUpdate(FIXTURE.message as never, VANILLA), { type: 'text', content: 'hello-opc\n' },
    '3-4 agent_message_chunk → text 事件');
  eq(mapUpdate(FIXTURE.usage as never, VANILLA),
    { type: 'capability', kind: 'contextUsage', data: { used: 12972, size: 262144 } },
    '3-5 usage_update → capability/contextUsage（上下文占用）');
  eq(mapUpdate(FIXTURE.tool as never, VANILLA),
    { type: 'tool', id: 'call-dbfd70e7-d21c-4422-a15a-69537480a056', name: 'Ran echo', input: { command: 'echo hello-opc' } },
    '3-6 tool_call → tool 事件（带命令输入）');
  eq(mapUpdate(FIXTURE.toolDone as never, VANILLA),
    [{ type: 'tool_result', toolId: 'call-dbfd70e7-d21c-4422-a15a-69537480a056', content: '已完成', isError: false }],
    '3-7 tool_call_update(completed) → tool_result 事件');
  eq(mapUpdate(FIXTURE.mode as never, VANILLA),
    { type: 'capability', kind: 'mode', data: { mode: 'accept-edits' } },
    '3-8 current_mode_update → capability/mode');

  /* 权限档映射：Devin session/new 实测列出的 mode 取值是
     accept-edits / smart / ask / plan / bypass（**没有** default）。
     pickAcpModeValue 只认对方列出的值，匹配不到就返回 null，绝不发明。 */
  const devinModeOption = {
    id: 'mode',
    currentValue: 'accept-edits',
    options: [
      { value: 'accept-edits' },
      { value: 'smart' },
      { value: 'ask' },
      { value: 'plan' },
      { value: 'bypass' },
    ],
  };
  eq(pickAcpModeValue(devinModeOption, 'plan'), 'plan', '3-9 plan → plan');
  eq(pickAcpModeValue(devinModeOption, 'acceptEdits'), 'accept-edits', '3-10 acceptEdits → accept-edits');
  eq(pickAcpModeValue(devinModeOption, 'bypassPermissions'), 'bypass', '3-11 bypassPermissions → bypass');
  eq(pickAcpModeValue(devinModeOption, 'default'), null,
    '3-12 default 不在 Devin 的 mode 列表里 → null（不发明假取值）');
}

/* ═════════════ [4] 反向探针（真退版本） ═════════════ */
if (!WITH_PROBE) {
  console.log('\n— [4] 反向探针：已按 --no-probe 跳过（子进程调用）');
} else {
  section('[4] 反向探针：把 acp.args 退成只剩 [acp]，[1] 必须精确变红');
  const target = path.join(ROOT, 'server', 'agents', 'definitions.ts');
  const backup = fs.readFileSync(target, 'utf8');
  const ANCHOR = "    acp: { args: ['acp', '--process-model', 'in-process'] },";
  const MUTANT = "    acp: { args: ['acp'] },";
  const hits = backup.split(ANCHOR).length - 1;
  ok(hits === 1, '4-0 变异锚点在源码里唯一（否则探针改错地方）', `命中 ${hits} 处`);

  const runGate = () =>
    spawnSync('npx', ['tsx', SELF, '--no-probe'], {
      cwd: ROOT,
      shell: true,
      encoding: 'utf8',
      timeout: 240_000,
      env: { ...process.env, NODE_OPTIONS: '' },
    });

  if (hits !== 1) {
    ok(false, '4-1 跳过变异（锚点不唯一，探针无效）');
  } else {
    let red: ReturnType<typeof runGate> | null = null;
    try {
      fs.writeFileSync(target, backup.replace(ANCHOR, MUTANT), 'utf8');
      red = runGate();
    } finally {
      fs.writeFileSync(target, backup, 'utf8');
    }
    const redOut = `${red?.stdout ?? ''}${red?.stderr ?? ''}`;
    ok(red !== null && red.status !== 0, '4-1 变异后闸门退出码非 0', `status=${String(red?.status)}`);
    ok(/✗ 1-18 显式 --process-model in-process/.test(redOut),
      '4-2 [1] 的进程模型断言变红（探针打中的是定义契约）');
    ok(/✗ 1-19 启动参数恰好三条/.test(redOut),
      '4-3 [1] 的参数条数断言也变红');
    if (red?.status !== 0 && /✗ 1-18/.test(redOut)) {
      console.log('  ✓ 探针有效：真退版本后 [1] 按预期变红');
      total++;
    }

    const green = runGate();
    ok(green.status === 0, '4-4 恢复后闸门重新全绿', `status=${String(green.status)}`);
    ok(/全绿/.test(`${green.stdout ?? ''}`), '4-5 恢复后打印全绿');
    ok(fs.readFileSync(target, 'utf8') === backup, '4-6 源码已逐字恢复（探针不留痕迹）');
  }
}

/* ═════════════ 收尾 ═════════════ */
if (failures.length) {
  console.error(`\n[devin-integration] ✗ ${failures.length}/${total} 失败`);
  for (const f of failures) console.error('  - ' + f);
  process.exit(1);
}
console.log(`\n[devin-integration] ✓ ${total}/${total} 全绿`);
