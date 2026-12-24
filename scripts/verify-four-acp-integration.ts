/**
 * 四家 ACP-first Agent 接入与模型通道闸门（2026-12-24）。
 *
 * 覆盖 GitHub Copilot CLI / CodeBuddy Code / MiMo Code / MiniMax Code 四家：
 *   [1] 定义与启动契约：id/kind/acp args/modelSelection/extraPaths/login 核实日期/图标与安装来源，
 *       Copilot 严禁在 acp.args 里带 `--model`（真机实测：传了 --model 会把模型钉死，set_config_option 失效）
 *   [2] 协议与模型取值契约：VANILLA flavor、session/update → 事件、四家模型选项值编码与反查、
 *       权限 mode 映射（Copilot URL mode / MiniMax permissionMode 如实不强配）
 *   [3] 通道分档与写配置集成（全沙箱临时 env，不碰用户真实 home）：
 *       授权写入 → 回读校验 → 模型菜单完整引用 → 子进程 env 注入白名单 → 修改后摘除/未修改整字节还原
 *   [4] 反向探针（**真退版本**）：把 Copilot 定义退成带 `--model` 的版本重跑本闸门，
 *       断言 [1] 精确变红，随后逐字恢复再跑一遍确认全绿
 *
 * 运行：npx tsx scripts/verify-four-acp-integration.ts
 *      加 `--no-probe` 跳过 [4]（子进程用，避免递归）
 */
import './lib/temp-data-dir.js';

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  AGENT_DEFS,
  findDef,
} from '../server/agents/definitions.js';
import { COMING_SOON_AGENTS, comingSoonIds } from '../server/agents/comingSoon.js';
import { mapUpdate } from '../server/agents/adapters/acp.js';
import { flavorFor, VANILLA } from '../server/agents/adapters/acp-flavors.js';
import {
  parseModelRouteValue,
  pickAcpModelOptionValue,
  pickAcpModeValue,
  routeKey,
} from '../shared/model-route.js';
import {
  CHANNEL_AGENT_TARGETS,
  CURRENT_CHANNEL_PHASE,
  agentChannelEligibility,
  channelTarget,
} from '../shared/model-channel.js';
import {
  channelModelRefOf,
  channelRefEnvName,
  renderWriterText,
  verifyWrittenText,
  writerSpecOf,
  writtenTargetsOf,
} from '../server/channel-writers.js';
import { initCredentialCrypto } from '../server/credential-crypto.js';
import {
  __resetModelChannelCache,
  channelEnvFor,
  channelModelEntriesFor,
  createChannel,
  deleteChannel,
} from '../server/model-channels.js';
import { __resetCredentialCache, agentSpawnEnv } from '../server/agent-credentials.js';
import { resolveLaunchTarget, isUnresolvedShim, nodeExecutable } from '../server/agents/probe.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SELF = path.join('scripts', 'verify-four-acp-integration.ts');
const WITH_PROBE = !process.argv.includes('--no-probe');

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
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const IDS = ['copilot-cli', 'codebuddy-code', 'mimo-code', 'minimax-code'] as const;

/* ═════════════ [1] 定义与启动契约 ═════════════ */
section('[1] 定义与启动契约：四家 ACP-first 本体');
for (const id of IDS) {
  const def = findDef(id);
  ok(Boolean(def), `1-${id} findDef 存在`);
  if (!def) continue;
  const d = def.descriptor;
  eq(AGENT_DEFS.filter(x => x.descriptor.id === id).length, 1, `${id} 在 AGENT_DEFS 恰好一条`);
  eq(d.id, id, `${id} descriptor.id 与 id 一致`);
  eq(d.kind, 'acp', `${id} kind=acp`);
  eq(d.surface, 'acp', `${id} surface=acp`);
  eq(d.icon, id, `${id} icon 键与 id 同名（对齐 AGENT_LOGOS）`);
  ok(Boolean(d.install && d.install.method !== 'npm' && d.install.method !== 'key'), `${id} install 合法（ACP 不标 npm/key）`);
  eq(def.modelSelection, 'client', `${id} modelSelection=client（set_config_option 均已实测生效）`);
  ok((def.probeBudgetMs ?? 0) >= 30000, `${id} probeBudgetMs 足够 ACP 冷启动`);
  eq(flavorFor(id), VANILLA, `${id} 走 VANILLA flavor（无硬编码协议分支）`);
  ok((d.installHint ?? '').length > 10, `${id} installHint 非空`);
}

{
  const copilot = findDef('copilot-cli')!;
  eq(copilot.acp?.args, ['--acp', '--stdio'], '1-1 Copilot ACP 启动参数 --acp --stdio');
  ok(!copilot.acp?.args?.includes('--model'), '1-8 copilot ACP 参数不含 --model（--model 会钉死模型导致 set_config_option 失效）');
  eq(copilot.login?.args, ['login'], 'Copilot login 子命令为 login（terminal-auth 实测）');
  ok(Boolean(copilot.login?.checkedAt && copilot.login?.checkedFrom), 'Copilot login 带来源与核实日期');

  eq(findDef('codebuddy-code')!.acp?.args, ['--acp'], '1-2 CodeBuddy ACP 启动参数 --acp');
  eq(findDef('codebuddy-code')?.credential?.keyEnv, ['CODEBUDDY_API_KEY'], 'CodeBuddy 凭据变量 CODEBUDDY_API_KEY');
  eq(findDef('codebuddy-code')?.credential?.baseUrlEnv, 'CODEBUDDY_BASE_URL', 'CodeBuddy 地址变量 CODEBUDDY_BASE_URL');
  eq(findDef('codebuddy-code')?.login, undefined, 'CodeBuddy 未核实 login 子命令，不写假登录命令');
  ok((findDef('codebuddy-code')?.authEnvs ?? []).includes('CODEBUDDY_API_KEY'), 'CodeBuddy authEnvs 含 CODEBUDDY_API_KEY');

  eq(findDef('mimo-code')!.acp?.args, ['acp'], '1-3 MiMo ACP 启动参数 acp');
  eq(findDef('mimo-code')?.login?.args, ['auth', 'login'], 'MiMo login 为 mimo auth login');
  ok((findDef('mimo-code')?.authFiles ?? []).includes('.local/share/mimocode/auth.json'), 'MiMo authFiles 指向实测凭据路径');

  eq(findDef('minimax-code')!.acp?.args, ['acp'], '1-4 MiniMax ACP 启动参数 acp');
  eq(findDef('minimax-code')?.login?.args, ['login'], 'MiniMax login 为 mcode login');
  ok((findDef('minimax-code')?.extraPaths ?? []).some(p => p.includes('.minimax-code')), 'MiniMax extraPaths 含 ~/.minimax-code');

  for (const id of IDS) ok(!comingSoonIds().includes(id), `${id} 已从 comingSoon 占位移除`);
  eq(COMING_SOON_AGENTS.length, 2, 'comingSoon 占位清单剩 2 家（kiro-cli / comate-cli）');

  const logosSrc = read('src/agentLogos.ts');
  for (const id of IDS) {
    ok(new RegExp(`'${id}':\\s*\\{`).test(logosSrc), `AGENT_LOGOS 含 '${id}' 键`);
    for (const ext of ['.svg', '.png']) {
      const p = path.join(ROOT, 'src', 'assets', 'agent-logos', `${id}${ext}`);
      if (fs.existsSync(p)) ok(fs.statSync(p).size > 500, `logo 资源 ${id}${ext} 非空`);
    }
  }

  // Copilot 垫片跳过逻辑接线（防 VS Code copilot-shim 抢占 PATH）
  const acpSrc = read('server/agents/adapters/acp.ts');
  ok(acpSrc.includes("findExecutableSkippingDir") && acpSrc.includes("'copilot-shim'"),
    'resolveAcpBin 对 copilot-cli 跳过 copilot-shim 垫片目录');
  // v2 AcpPort 对冒号形态模型值的下发接线
  const portSrc = read('server/engine/ports/acp.ts');
  ok(portSrc.includes("this.agentId === 'codebuddy-code'") && portSrc.includes("this.agentId === 'minimax-code'"),
    'v2 AcpPort 对 codebuddy-code / minimax-code 的冒号形态模型选项值下发 set_config_option');
}

/* ═════════════ [2] 协议与模型取值契约 ═════════════ */
section('[2] 协议与模型取值契约：四家模型编码反查与权限模式');
{
  eq(mapUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'pong' } } as never, VANILLA),
    { type: 'text', content: 'pong' }, '2-1 agent_message_chunk → text 事件');

  // Copilot / MiMo：opc-<chKey>/<model> 形态，parseModelRouteValue 给出 providerId，与 v2 归属闸同口径
  for (const id of ['copilot-cli', 'mimo-code'] as const) {
    const ref = channelModelRefOf(id, 'ch-test', 'model-b');
    const route = parseModelRouteValue(ref)!;
    eq(route.providerId, 'opc-ch-test', `${id} 模型引用解析出受管 providerId`);
    eq(routeKey(route), `opc-ch-test/model-b`, `${id} routeKey 与 ACP 选项值一致`);
    eq(
      pickAcpModelOptionValue({ id: 'model', options: [{ value: 'auto' }, { value: `opc-ch-test/model-b` }] }, route),
      `opc-ch-test/model-b`,
      `${id} pickAcpModelOptionValue 命中斜杠串选项值`
    );
  }

  // CodeBuddy / MiniMax：冒号形态，反查必须逐字命中 ACP 选项值
  const cbRoute = parseModelRouteValue('custom-local:model-b')!;
  eq(
    pickAcpModelOptionValue(
      { id: 'model', options: [{ value: 'custom-local:model-a' }, { value: 'custom-local:model-b' }] },
      cbRoute
    ),
    'custom-local:model-b',
    'CodeBuddy 模型引用 custom-local:<id> 反查命中 ACP 选项值'
  );
  const mmRef = channelModelRefOf('minimax-code', 'ch-test', 'model-b');
  eq(mmRef, 'm:opc-ch-test:model-b:u', 'MiniMax channelModelRefOf 输出 m:<provider>:<model>:u');
  eq(
    pickAcpModelOptionValue(
      { id: 'model', options: [{ value: 'm:opc-ch-test:model-a:u' }, { value: 'm:opc-ch-test:model-b:u' }] },
      parseModelRouteValue(mmRef)!
    ),
    mmRef,
    'MiniMax 模型引用原样命中 ACP 选项值（v2 按精确值下发）'
  );

  // 权限：Copilot mode 值是 URL（不强配 default/plan）；MiniMax permissionMode 不属于 mode 类（返回 null 不强配）
  eq(pickAcpModeValue({ id: 'permissionMode', category: '_permission', options: [{ value: 'auto' }] } as never, 'bypassPermissions'), null,
    '权限：MiniMax permissionMode（category _permission）不被误当成 mode 配置项');
  ok(pickAcpModeValue({ id: 'mode', options: [{ value: 'plan' }, { value: 'build' }] }, 'plan') === 'plan', '权限：MiMo mode=plan 命中 plan');
}

/* ═════════════ [3] 通道分档与写配置集成（沙箱） ═════════════ */
section('[3] 通道分档与写配置集成（临时 env + 临时 OPC_DATA_DIR）');
{
  eq(CHANNEL_AGENT_TARGETS.length, 21, '3-1 分档表共 21 家（17 → 21）');
  for (const id of IDS) {
    const t = channelTarget(id)!;
    eq(t.method, 'write-file', `${id} 分档 method=write-file`);
    eq(t.phase, 2, `${id} 分档 phase=2`);
    eq(agentChannelEligibility(t, t.protocols ?? ['chat'], CURRENT_CHANNEL_PHASE).selectable, true, `${id} 当前阶段可勾选`);
  }

  initCredentialCrypto({ key: '0123456789abcdef'.repeat(4), backend: 'test' }); // secret-scan:ignore 固定测试密钥
  __resetModelChannelCache();
  __resetCredentialCache();

  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'opc-four-acp-'));
  const envKeys = ['COPILOT_HOME', 'CODEBUDDY_CONFIG_DIR', 'MIMOCODE_HOME', 'MINIMAX_DATA_DIR'] as const;
  const savedEnv: Record<string, string | undefined> = {};
  for (const k of envKeys) savedEnv[k] = process.env[k];
  for (const k of envKeys) process.env[k] = path.join(sandbox, k);

  try {
    const baseInput = (id: string, protocols: Array<'chat' | 'anthropic' | 'responses'>) => ({
      name: `通道-${id}`,
      protocols,
      baseUrl: 'https://byok.example.com/v1',
      apiKey: 'sk-four-acp-test-key-9876543210', // secret-scan:ignore 闸门固定夹具
      models: ['model-a', 'model-b'],
      scope: { mode: 'selected' as const, agents: [id] },
    });

    // ① Copilot CLI：providers.json，apiKeyCommand 引用环境变量，不含明文，用户原 provider 不动
    {
      const home = process.env.COPILOT_HOME!;
      fs.mkdirSync(home, { recursive: true });
      const file = path.join(home, 'providers.json');
      const originalObj = {
        providers: [{ name: 'user-own', type: 'openai', baseUrl: 'https://own.example.com/v1', wireApi: 'completions' }],
        models: [{ id: 'own-m', provider: 'user-own', name: 'own-m' }],
      };
      const originalText = JSON.stringify(originalObj, null, 2) + '\n';
      fs.writeFileSync(file, originalText);

      const input = baseInput('copilot-cli', ['chat']);
      const ch = createChannel(input, { authorizeWriteFiles: true, writeTargets: ['copilot-cli'] });
      const ref = channelRefEnvName(ch.id);
      const written = fs.readFileSync(file, 'utf8');
      ok(written.includes(ref) && written.includes(`process.env.${ref}`), 'Copilot 写入 apiKeyCommand 环境变量引用');
      ok(!written.includes(input.apiKey), 'Copilot providers.json 不含明文 Key');
      ok(written.includes('user-own') && written.includes('own-m'), 'Copilot 用户原有 provider / 模型条目保留');

      // chat 协议默认写 completions；responses-only 写 responses（纯函数验证，不碰盘）
      const spec = writerSpecOf('copilot-cli')!;
      const respText = renderWriterText(spec, { ...input, id: ch.id, protocols: ['responses'] } as never, '{}', {});
      ok(respText.includes('"wireApi": "responses"'), 'Copilot responses-only 通道写 wireApi=responses');
      ok(verifyWrittenText(spec, { ...input, id: ch.id } as never, written).ok, 'Copilot 写后回读校验通过');

      eq(channelModelEntriesFor('copilot-cli').map(m => m.id), [
        channelModelRefOf('copilot-cli', ch.id, 'model-a'),
        channelModelRefOf('copilot-cli', ch.id, 'model-b'),
      ], 'Copilot 模型菜单下发 provider/model 完整引用');
      eq(channelEnvFor('copilot-cli')[ref], input.apiKey, 'Copilot 子进程拿到 apiKeyCommand 所需的环境变量明文');
      eq(channelEnvFor('mimo-code')[ref], undefined, 'Copilot 写配置引用变量不会泄漏给未勾选的 MiMo');

      // 用户改动后删除 → 只摘受管 provider/models，保留用户 provider 与用户手改
      const withUserEdit = written.replace('"name": "user-own"', '"name": "user-own-edited"');
      fs.writeFileSync(file, withUserEdit);
      eq(deleteChannel(ch.id), true, 'Copilot 删除通道成功（用户已手改文件）');
      const after = fs.readFileSync(file, 'utf8');
      ok(after.includes('user-own-edited') && after.includes('own-m'), 'Copilot 删除后用户手改与原 provider 保留');
      ok(!after.includes(ref) && !after.includes('opc-'), 'Copilot 删除后受管 provider/模型/元数据摘干净');
    }

    // ② CodeBuddy Code：models.json 写清单 + 运行时 CODEBUDDY_API_KEY / BASE_URL 注入白名单
    {
      const dir = process.env.CODEBUDDY_CONFIG_DIR!;
      fs.mkdirSync(dir, { recursive: true });
      const originalCb = '{\n  "models": [],\n  "userKeep": 1\n}\n';
      fs.writeFileSync(path.join(dir, 'models.json'), originalCb);
      const input = baseInput('codebuddy-code', ['chat']);
      const ch = createChannel(input, { authorizeWriteFiles: true, writeTargets: ['codebuddy-code'] });
      const file = path.join(process.env.CODEBUDDY_CONFIG_DIR!, 'models.json');
      ok(fs.existsSync(file), 'CodeBuddy 写入路径为 $CODEBUDDY_CONFIG_DIR/models.json');
      const text = fs.readFileSync(file, 'utf8');
      ok(text.includes('custom-local:model-a') && text.includes('custom-local:model-b'), 'CodeBuddy availableModels 为 custom-local 引用');
      ok(!text.includes(input.apiKey) && !text.includes(input.baseUrl), 'CodeBuddy models.json 不含 Key 与 baseUrl（走 env）');

      const env = channelEnvFor('codebuddy-code');
      eq(env.CODEBUDDY_API_KEY, input.apiKey, 'CodeBuddy channelEnvFor 注入 CODEBUDDY_API_KEY');
      eq(env.CODEBUDDY_BASE_URL, input.baseUrl, 'CodeBuddy channelEnvFor 注入 CODEBUDDY_BASE_URL');
      const child = agentSpawnEnv('codebuddy-code');
      eq(child.CODEBUDDY_API_KEY, input.apiKey, 'CodeBuddy agentSpawnEnv 真把 Key 传进子进程白名单');
      eq(child.CODEBUDDY_BASE_URL, input.baseUrl, 'CodeBuddy agentSpawnEnv 真把地址传进子进程白名单');
      eq(channelEnvFor('workbuddy').CODEBUDDY_API_KEY, undefined, '作用域白名单：未勾选的 workbuddy 拿不到这把 CodeBuddy Key');
      eq(channelEnvFor('mimo-code').CODEBUDDY_API_KEY, undefined, '作用域白名单：MiMo 拿不到 CodeBuddy Key');

      eq(channelModelEntriesFor('codebuddy-code').map(m => m.id),
        ['custom-local:model-a', 'custom-local:model-b'], 'CodeBuddy 模型菜单下发 custom-local:<id>');
      ok(deleteChannel(ch.id), 'CodeBuddy 删除通道');
      const after = fs.readFileSync(file, 'utf8');
      eq(after, originalCb, 'CodeBuddy 未改动文件删除后逐字节还原原 models.json');
      eq(channelEnvFor('codebuddy-code').CODEBUDDY_API_KEY, undefined, 'CodeBuddy 删除后不再注入 CODEBUDDY_API_KEY');
    }

    // ③ MiMo Code：严格 schema 不写元数据，$schema 保留，{env:VAR} 引用
    {
      const cfgDir = path.join(process.env.MIMOCODE_HOME!, 'config');
      fs.mkdirSync(cfgDir, { recursive: true });
      const file = path.join(cfgDir, 'mimocode.jsonc');
      fs.writeFileSync(file, '{\n  "$schema": "https://mimo.xiaomi.com/mimocode/config.json"\n}\n');

      const input = baseInput('mimo-code', ['chat']);
      const ch = createChannel(input, { authorizeWriteFiles: true, writeTargets: ['mimo-code'] });
      const ref = channelRefEnvName(ch.id);
      const written = fs.readFileSync(file, 'utf8');
      ok(written.includes('$schema'), 'MiMo 原有 $schema 字段保留');
      ok(!written.includes('__opcChannels'), 'MiMo 严格 schema 不写 __opcChannels');
      ok(written.includes(`{env:${ref}}`) && !written.includes(input.apiKey), 'MiMo apiKey 为 {env:VAR} 引用且无明文');
      eq(writtenTargetsOf(ch.id)['mimo-code']?.file, file, 'MiMo 写配置记录路径与实际文件一致');
      eq(channelModelEntriesFor('mimo-code').map(m => m.id), [
        channelModelRefOf('mimo-code', ch.id, 'model-a'),
        channelModelRefOf('mimo-code', ch.id, 'model-b'),
      ], 'MiMo 模型菜单下发 provider/model 完整引用');
      eq(channelEnvFor('mimo-code')[ref], input.apiKey, 'MiMo 子进程拿到 {env:VAR} 引用的环境变量值');

      // 用户加注释/改字段后删除：走 strip 路径仍能精确摘除 opc-key
      fs.writeFileSync(file, written.replace('"$schema"', '"$schema"').replace('\n  "$schema"', '\n  "userOther": 1,\n  "$schema"'));
      ok(deleteChannel(ch.id), 'MiMo 删除通道成功（用户已改动文件）');
      const after = fs.readFileSync(file, 'utf8');
      ok(after.includes('userOther') && after.includes('$schema'), 'MiMo 用户手改字段保留');
      ok(!after.includes(`opc-${ch.id}`) && !after.includes(ref), 'MiMo 受管 provider 键与变量引用摘干净');
    }

    // ④ MiniMax Code：YAML provider + defaultModel + anthropic 明文特例，未改动删除整字节还原
    {
      const root = process.env.MINIMAX_DATA_DIR!;
      fs.mkdirSync(root, { recursive: true });
      const file = path.join(root, 'config.yaml');
      const original = 'defaultModel: minimax/MiniMax-M3\nprovider:\n  minimax:\n    name: MiniMax\n';
      fs.writeFileSync(file, original);

      const input = baseInput('minimax-code', ['anthropic']);
      const ch = createChannel(input, { authorizeWriteFiles: true, writeTargets: ['minimax-code'] });
      const written = fs.readFileSync(file, 'utf8');
      ok(written.includes(`opc-${ch.id}/model-a`) && written.includes('defaultModel'), 'MiniMax 写入 defaultModel 指向受管模型');
      ok(written.includes(input.apiKey), 'MiniMax apiKey 按实测契约写明文（仅 anthropic）');
      ok(written.includes('minimax:') && written.includes('name: MiniMax'), 'MiniMax 用户原 provider 段保留');
      eq(channelModelEntriesFor('minimax-code').map(m => m.id), [
        channelModelRefOf('minimax-code', ch.id, 'model-a'),
        channelModelRefOf('minimax-code', ch.id, 'model-b'),
      ], 'MiniMax 模型菜单下发 m:provider:model:u 引用');

      ok(deleteChannel(ch.id), 'MiniMax 删除通道');
      eq(fs.readFileSync(file, 'utf8'), original, 'MiniMax 未改动文件删除后逐字节还原原配置');
    }
  } finally {
    for (const k of envKeys) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    try {
      fs.rmSync(sandbox, { recursive: true, force: true });
    } catch {
      /* 沙箱清理失败不影响断言 */
    }
  }
}

/* ═════════════ [4] 反向探针（真退版本） ═════════════ */
if (WITH_PROBE) {
  section('[4] 反向探针：Copilot acp.args 真退成带 --model → 闸门必须变红');
  const target = path.join(ROOT, 'server', 'agents', 'definitions.ts');
  const backup = fs.readFileSync(target, 'utf8');
  const ANCHOR = "acp: { args: ['--acp', '--stdio'] },";
  const MUTANT = "acp: { args: ['--acp', '--stdio', '--model', 'pinned-by-flag'] },";
  eq(backup.split(ANCHOR).length - 1, 1, '4-0 变异锚点在 definitions.ts 中恰好命中一次');

  const runGate = () =>
    spawnSync(process.execPath, [
      path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'),
      path.join(ROOT, SELF),
      '--no-probe',
    ], { cwd: ROOT, encoding: 'utf8', timeout: 120_000, env: { ...process.env, NODE_OPTIONS: '' } });

  try {
    fs.writeFileSync(target, backup.replace(ANCHOR, MUTANT), 'utf8');
    const red = runGate();
    const out = `${red?.stdout ?? ''}${red?.stderr ?? ''}`;
    ok(red.status !== 0, '4-1 变异后闸门退出码非 0', `status=${red.status}`);
    ok(out.includes('✗ 1-8 copilot ACP 参数不含 --model'), '4-2 精确变红在 --model 钉死断言（不是别处误红）', out.slice(-400));
  } finally {
    fs.writeFileSync(target, backup, 'utf8');
  }
  const green = runGate();
  ok(green.status === 0, '4-3 恢复源码后子进程重跑全绿', String(green.stderr ?? '').slice(-300));
  eq(fs.readFileSync(target, 'utf8'), backup, '4-4 definitions.ts 已逐字节恢复（探针不留痕）');
}

/* ═════════════ [5] 双层 CALL 转发垫片（MiniMax mcode.cmd 真缺陷回归） ═════════════ */
section('[5] 双层 CALL 转发垫片解析（mcode.cmd → .mcode-launcher.cmd → node cli.js）');
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'opc-call-shim-'));
  try {
    const rel = '0.8.2';
    const nextDir = path.join(tmp, 'releases', rel);
    const cliRel = path.join('node_modules', '@minimax-ai', 'code', 'cli.js');
    const cliAbs = path.join(nextDir, cliRel);
    fs.mkdirSync(path.dirname(cliAbs), { recursive: true });
    fs.writeFileSync(cliAbs, '#!/usr/bin/env node\n');
    fs.writeFileSync(path.join(tmp, 'current'), rel + '\n');
    fs.writeFileSync(
      path.join(nextDir, '.mcode-launcher.cmd'),
      '@ECHO off\r\n"%~dp0node.exe" "%~dp0' + cliRel + '" %*\r\n'
    );
    const outer = path.join(tmp, 'mcode.cmd');
    fs.writeFileSync(
      outer,
      '@ECHO off\r\nSET /P MCODE_RELEASE=<"%~dp0current"\r\nCALL "%~dp0releases\\%MCODE_RELEASE%\\.mcode-launcher.cmd" %*\r\n'
    );

    const target = resolveLaunchTarget(outer);
    eq(target.command.toLowerCase(), nodeExecutable().toLowerCase(), '5-1 解析出 node 解释器（非原样 .cmd）');
    eq(path.resolve(target.prefixArgs[0] ?? ''), path.resolve(cliAbs), '5-2 prefixArgs 指向下一层真实 cli.js');
    eq(target.displayPath, outer, '5-3 displayPath 保留最外层 mcode.cmd');
    ok(!isUnresolvedShim(target, outer), '5-4 isUnresolvedShim 为假（守卫放行）');

    // 版本指针文件缺失 → 展开不出下一层 → 退回原样，不猜路径
    fs.rmSync(path.join(tmp, 'current'));
    const broken = resolveLaunchTarget(outer);
    ok(isUnresolvedShim(broken, outer), '5-5 指针缺失时退回不可解析（不猜路径）');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/* ═════════════ [6] 反向探针（真退版本）：去掉 CALL 转发 → [5] 必须变红 ═════════════ */
if (WITH_PROBE) {
  section('[6] 反向探针：probe.ts 去掉 CALL 转发 → 闸门必须变红');
  const target = path.join(ROOT, 'server', 'agents', 'probe.ts');
  const backup = fs.readFileSync(target, 'utf8');
  const ANCHOR = 'const nextCmd = resolveCmdCallForward(content, dir);';
  const MUTANT = 'const nextCmd = null as string | null;';
  eq(backup.split(ANCHOR).length - 1, 1, '6-0 变异锚点在 probe.ts 中恰好命中一次');

  const runGate = () =>
    spawnSync(process.execPath, [
      path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'),
      path.join(ROOT, SELF),
      '--no-probe',
    ], { cwd: ROOT, encoding: 'utf8', timeout: 120_000, env: { ...process.env, NODE_OPTIONS: '' } });

  try {
    fs.writeFileSync(target, backup.replace(ANCHOR, MUTANT), 'utf8');
    const red = runGate();
    const out = `${red?.stdout ?? ''}${red?.stderr ?? ''}`;
    ok(red.status !== 0, '6-1 变异后闸门退出码非 0', `status=${red.status}`);
    ok(out.includes('✗ 5-1'), '6-2 精确变红在 5-1 CALL 转发断言（不是别处误红）', out.slice(-400));
  } finally {
    fs.writeFileSync(target, backup, 'utf8');
  }
  const green = runGate();
  ok(green.status === 0, '6-3 恢复源码后子进程重跑全绿', String(green.stderr ?? '').slice(-300));
  eq(fs.readFileSync(target, 'utf8'), backup, '6-4 probe.ts 已逐字节恢复（探针不留痕）');
}

if (failures.length) {
  console.error(`\n[verify-four-acp-integration] ✗ ${failures.length}/${total} 失败`);
  for (const f of failures) console.error('  - ' + f);
  process.exit(1);
}
console.log(`\n[verify-four-acp-integration] ✓ ${total}/${total} 全绿`);
