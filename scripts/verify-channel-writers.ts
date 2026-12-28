/**
 * 模型通道第二期 · 写配置框架离线闸门。
 *
 * 守的是「结果错了但全程不报错」那一类缺陷：
 *   1. 九家适配器协议/路径/变量名引用正确，Key 本体永不落对方文件；
 *   2. 授权缺失一律不写；非法写入目标明确报错，不静默纠正；
 *   3. 标记段/受管键幂等、段外内容不动、删除精确还原；
 *   4. 回读校验失败立即回滚（用反向探针证明不是恒绿）；
 *   5. 引用变量只注入作用域命中的 Agent，未勾选者连宿主同名都拿不到；
 *   6. API / 前端确认弹窗 / i18n 的静态接线。
 *
 * 全离线：OPC_DATA_DIR 指临时目录，CLI 配置根用各家 env 指临时沙箱。
 * 运行：npx tsx scripts/verify-channel-writers.ts
 */
import './lib/temp-data-dir.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';
import {
  CHANNEL_AGENT_TARGETS,
  CURRENT_CHANNEL_PHASE,
  channelEligibleAgents,
  channelTarget,
} from '../shared/model-channel.js';
import {
  CHANNEL_WRITER_SPECS,
  applyChannelWrites,
  channelModelRefOf,
  channelRefEnvName,
  cleanLegacyDshSettingsText,
  renderDshPatchRows,
  renderManagedContent,
  renderWriterText,
  resolveWriterFile,
  stripWriterText,
  verifyWrittenText,
  writableTargets,
  writerSpecOf,
  writtenBaseUrlFor,
  writtenTargetsOf,
  type WriterSpec,
} from '../server/channel-writers.js';
import { beginMark, endMark, stripMarkedSection, upsertMarkedSection } from '../server/channel-writer-formats.js';
import { codexModelProviderConfigArgs } from '../server/codex-launch.js';
import { initCredentialCrypto } from '../server/credential-crypto.js';
import {
  __resetModelChannelCache,
  channelEnvFor,
  channelModelEntriesFor,
  channelProviderKeyForModel,
  channelWriteFileEnvFor,
  createChannel,
  deleteChannel,
} from '../server/model-channels.js';
import { agentSpawnEnv, __resetCredentialCache } from '../server/agent-credentials.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const failures: string[] = [];
let checks = 0;

function eq<T>(actual: T, expected: T, label: string) {
  checks++;
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) failures.push(`${label}\n      实际: ${a}\n      期望: ${e}`);
}
function ok(cond: boolean, label: string, detail?: string) {
  checks++;
  if (!cond) failures.push(detail ? `${label} —— ${detail}` : label);
}
function throwsWithError(fn: () => unknown, needle: string, label: string) {
  checks++;
  try {
    fn();
    failures.push(`${label} —— 期望抛错，实际通过`);
  } catch (err) {
    const msg = (err as Error).message;
    if (!msg.includes(needle)) failures.push(`${label} —— 错误文案不含「${needle}」：${msg}`);
  }
}

const TEST_KEY_HEX = '0123456789abcdef'.repeat(4); // secret-scan:ignore 闸门固定夹具，不是真实密钥
const FAKE_KEY = 'sk-fake-channel-key-1234567890'; // secret-scan:ignore 闸门固定夹具，不是真实 Key
const FAKE_KEY_B = 'sk-fake-channel-key-0987654321'; // secret-scan:ignore 闸门固定夹具，不是真实 Key
const BASE_URL = 'https://channel.example.com/v1';
const CHANNEL_ID = 'ch-1234567890ab';

function channelFor(spec: WriterSpec, overrides: Record<string, unknown> = {}) {
  return {
    id: CHANNEL_ID,
    name: '测试通道',
    protocols: [...spec.protocols],
    baseUrl: BASE_URL,
    apiKey: FAKE_KEY,
    models: ['model-a', 'model-b'],
    ...overrides,
  };
}

/** 沙箱配置根：绝不碰用户真实的 ~/.codex / ~/.pi 等目录 */
const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), 'opc-channel-writers-'));
function sandboxEnv(spec: WriterSpec, tag: string): NodeJS.ProcessEnv {
  const root = path.join(SANDBOX, tag);
  fs.mkdirSync(root, { recursive: true });
  return { ...process.env, [spec.homeEnv]: root, USERPROFILE: root, HOME: root };
}
function sampleOriginal(format: string, agentId?: string): string {
  if (agentId === 'deepseek-harness') {
    return '# dsh patch header\n- id: ui-settings\n  name: "@deepseek-ai/dsh-client-ui-settings"\n  config:\n    user: "keep"\n';
  }
  if (format === 'toml') return 'model = "user-model"\n# keep my settings\n';
  if (format === 'json') return '{\n  "user": "keep"\n}\n';
  return '{\n  // user comment\n  "user": "keep",\n}\n';
}
function writeInitial(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, 'utf8');
}

// ════════════════════════════════════════════════════════════════
// [1] 十四家规格与协议筛选
// ════════════════════════════════════════════════════════════════
{
  const ids = CHANNEL_WRITER_SPECS.map(s => s.agentId);
  eq(ids.length, 14, '规格：十四家写配置目标');
  eq(
    ids,
    [
      'codex', 'opencode', 'deveco', 'pi', 'kimicli', 'hermes', 'deepseek-harness', 'grok', 'antigravity', 'qwen',
      'copilot-cli', 'codebuddy-code', 'mimo-code', 'minimax-code',
    ],
    '规格：agentId 与预期顺序一致（原 10 家 + 2026-12-24 四家 ACP）'
  );
  for (const id of ids) ok(Boolean(channelTarget(id)), `规格：${id} 在 21 家分档表里存在`);
  for (const spec of CHANNEL_WRITER_SPECS) {
    const target = channelTarget(spec.agentId)!;
    eq([...spec.protocols], [...(target.protocols ?? [])], `规格：${spec.agentId} 协议与分档表一致`);
  }
  eq(writerSpecOf('codex')?.format, 'toml', '规格：Codex 走 TOML');
  eq(writerSpecOf('qwen')?.format, 'json', '规格：Qwen Code 走 JSON settings');
  eq(writerSpecOf('qwen')?.homeEnv, 'QWEN_CONFIG_DIR', '规格：Qwen Code 沙箱走 QWEN_CONFIG_DIR');
  eq(writerSpecOf('openCode'), undefined, '规格：未知 agentId 查不到适配器');

  eq(
    channelEligibleAgents(['chat'], CURRENT_CHANNEL_PHASE),
    [
      'workbuddy', 'opencode', 'deveco', 'hermes', 'deepseek-harness', 'pi', 'kimicli', 'qwen', 'grok',
      'copilot-cli', 'codebuddy-code', 'mimo-code',
    ],
    '第二阶段：chat 通道开放写配置类 11 家 + WorkBuddy 注入（不含 Codex / Claude / Antigravity / MiniMax）'
  );
  eq(
    channelEligibleAgents(['anthropic'], CURRENT_CHANNEL_PHASE),
    ['opencode', 'claude', 'hermes', 'deepseek-harness', 'pi', 'kimicli', 'minimax-code'],
    '第二阶段：anthropic 通道按各家协议筛选（新增 MiniMax Code 写配置）'
  );
  eq(
    channelEligibleAgents(['responses'], CURRENT_CHANNEL_PHASE),
    ['codex', 'grok', 'copilot-cli'],
    '第二阶段：responses 通道放 Codex、Grok 与 Copilot CLI'
  );
  eq(
    writableTargets({ protocols: ['chat'] }).map(s => s.agentId),
    [
      'opencode', 'deveco', 'pi', 'kimicli', 'hermes', 'deepseek-harness', 'grok', 'qwen',
      'copilot-cli', 'codebuddy-code', 'mimo-code',
    ],
    '写配置目标：chat 协议下十一家'
  );
  eq(writableTargets({ protocols: ['anthropic', 'chat'] }).length, 12, '写配置目标：多协议取并集不重复（11 家 chat + minimax-code）');
  ok(!writableTargets({ protocols: ['chat'] }).some(s => s.agentId === 'antigravity'), 'Antigravity：通用协议下不可写，不做假同步');

  eq(channelRefEnvName('ch-A1B2C3D4E5F6'), 'OPC_CHANNEL_KEY_A1B2C3D4E5F6', '引用变量名：小写 id 归一化为大写');
  eq(channelRefEnvName('ch-a!b@c#'), 'OPC_CHANNEL_KEY_ABC', '引用变量名：非法字符剔除后仍然稳定');
}

// ════════════════════════════════════════════════════════════════
// [2] 九家受管内容渲染：只写变量名引用，不含明文 Key
// ════════════════════════════════════════════════════════════════
{
  for (const spec of CHANNEL_WRITER_SPECS.filter(
    s => !['antigravity', 'qwen', 'minimax-code', 'codebuddy-code', 'deepseek-harness'].includes(s.agentId)
  )) {
    const channel = channelFor(spec);
    const rendered = renderManagedContent(spec, channel as never, channelRefEnvName(channel.id));
    const ref = channelRefEnvName(channel.id);
    // patch 是函数，JSON.stringify 会丢掉它 —— 先作用到空对象再断言
    const patched: Record<string, unknown> = {};
    rendered.patch?.(patched);
    const serialized = JSON.stringify({ tomlBody: rendered.tomlBody, patched });
    ok(!serialized.includes(FAKE_KEY), `渲染 ${spec.agentId}：受管内容不含明文 Key`);
    ok(serialized.includes(ref), `渲染 ${spec.agentId}：引用变量名存在`);
    if (rendered.tomlBody !== undefined) {
      ok(rendered.tomlBody.includes(writtenBaseUrlFor(spec.agentId, channel)), `渲染 ${spec.agentId}：地址存在`);
      if (spec.agentId === 'codex') {
        // Codex 只写 provider 表（模型由会话 `-m` / `-c model_provider` 指定，不写进配置）
        ok(
          rendered.tomlBody.includes(`[model_providers.opc-${channel.id}]`),
          `渲染 ${spec.agentId}：受管 provider 表存在`
        );
      } else {
        ok(rendered.tomlBody.includes('model-a'), `渲染 ${spec.agentId}：首个模型存在`);
      }
    } else {
      const obj: Record<string, unknown> = {};
      rendered.patch!(obj);
      ok(JSON.stringify(obj).includes(writtenBaseUrlFor(spec.agentId, channel)), `渲染 ${spec.agentId}：地址存在`);
      if (spec.agentId === 'deveco' || spec.agentId === 'mimo-code') {
        ok(!JSON.stringify(obj).includes('__opcChannels'), `渲染 ${spec.agentId}：严格 schema 不放顶层元数据`);
        ok(JSON.stringify(obj).includes(`opc-${channel.id}`), `渲染 ${spec.agentId}：靠受管键标识归属`);
      } else {
        ok(JSON.stringify(obj).includes('__opcChannels'), `渲染 ${spec.agentId}：写了受管元数据`);
      }
    }
  }
  // 2026-12-24 minimax-code 明文特例（同 qwen 先例，但走 YAML provider + defaultModel）
  {
    const spec = writerSpecOf('minimax-code')!;
    const channel = channelFor(spec);
    const obj: Record<string, unknown> = {};
    renderManagedContent(spec, channel as never, channelRefEnvName(channel.id)).patch!(obj);
    const key = `opc-${channel.id}`;
    const providers = obj.provider as Record<string, Record<string, unknown>> | undefined;
    const managed = providers?.[key] as Record<string, unknown> | undefined;
    const opts = managed?.options as Record<string, unknown> | undefined;
    ok(Boolean(managed), '渲染 minimax-code：受管 provider 键存在');
    eq(managed?.npm, '@ai-sdk/anthropic', '渲染 minimax-code：npm 适配器为 @ai-sdk/anthropic');
    eq(opts?.apiKey, FAKE_KEY, '渲染 minimax-code：apiKey 为明文特例（该 CLI 只认字面量）');
    eq(opts?.baseURL, channel.baseUrl, '渲染 minimax-code：baseURL 字段');
    eq(obj.defaultModel, `${key}/model-a`, '渲染 minimax-code：写 defaultModel（实测缺失会报 Authentication required）');
    const mmModels = managed?.models as Record<string, { limit?: { context?: number; output?: number } }> | undefined;
    ok(
      typeof mmModels?.['model-a']?.limit?.output === 'number' && mmModels['model-a'].limit!.output! <= 65536,
      '渲染 minimax-code：模型带 limit.output ≤ 65536（缺失会报 MaxTokens invalid）'
    );
    ok(JSON.stringify(obj).includes('__opcChannels'), '渲染 minimax-code：写了受管元数据');
    throwsWithError(
      () => renderManagedContent(spec, channelFor(spec, { protocols: ['chat'] }) as never, 'OPC_CHANNEL_KEY_TEST'),
      '不适合',
      '渲染：chat 通道进不了 minimax-code（只认 anthropic）'
    );
  }
  // 2026-12-24 codebuddy-code：models.json 只写模型清单，地址/Key 走运行时 env 注入
  {
    const spec = writerSpecOf('codebuddy-code')!;
    const channel = channelFor(spec);
    const obj: Record<string, unknown> = {};
    renderManagedContent(spec, channel as never, channelRefEnvName(channel.id)).patch!(obj);
    const ref = channelRefEnvName(channel.id);
    const modelsArr = obj.models as Array<Record<string, unknown>>;
    eq(modelsArr.length, 2, '渲染 codebuddy-code：写全量两个模型');
    ok(!JSON.stringify(obj).includes(FAKE_KEY), '渲染 codebuddy-code：models.json 不含明文 Key');
    ok(!JSON.stringify(obj).includes(channel.baseUrl), '渲染 codebuddy-code：models.json 不写 baseUrl（实测只认 env）');
    eq(obj.availableModels, ['custom-local:model-a', 'custom-local:model-b'], '渲染 codebuddy-code：availableModels 用 custom-local 引用');
    ok(JSON.stringify(obj).includes(ref), '渲染 codebuddy-code：归属元数据含 refEnvName');
    const target = channelTarget('codebuddy-code')!;
    eq(target.envKeys, ['CODEBUDDY_API_KEY'], '契约：codebuddy-code 分档声明 CODEBUDDY_API_KEY 注入');
    eq(target.baseUrlEnv, 'CODEBUDDY_BASE_URL', '契约：codebuddy-code 分档声明 CODEBUDDY_BASE_URL 注入');
  }
  // qwen 明文特例：apiKey 写字面量（该 CLI 无 env 引用解析，见 renderManagedContent qwen 分支），
  // 其余纪律（baseUrl、全量模型、受管键、归属元数据）与 JSON 家一致。
  {
    const spec = writerSpecOf('qwen')!;
    const channel = channelFor(spec);
    const rendered = renderManagedContent(spec, channel as never, channelRefEnvName(channel.id));
    const obj: Record<string, unknown> = {};
    rendered.patch!(obj);
    const providers = obj.providers as Record<string, Record<string, unknown>> | undefined;
    const managed = providers?.[`opc-${channel.id}`] as Record<string, unknown> | undefined;
    ok(Boolean(managed), '渲染 qwen：受管 provider 键存在');
    eq(managed?.apiKey, FAKE_KEY, '渲染 qwen：apiKey 为明文特例（唯一一家）');
    eq(managed?.type, 'openai-compatible', '渲染 qwen：type 字段');
    eq(managed?.protocol, 'openai', '渲染 qwen：protocol 字段');
    eq(managed?.authType, 'bearer', '渲染 qwen：authType 字段');
    eq(managed?.baseUrl, channel.baseUrl, '渲染 qwen：baseUrl 字段');
    eq(managed?.models, [{ model: 'model-a' }, { model: 'model-b' }], '渲染 qwen：写全量模型（与下发契约一致）');
    eq(obj.model, { name: `opc-${channel.id}/model-a` }, '渲染 qwen：默认模型指向通道首个模型（避免残留旧 model.name 被上游拒）');
    ok(JSON.stringify(obj).includes('__opcChannels'), '渲染 qwen：写了受管元数据');
    throwsWithError(
      () => renderManagedContent(spec, channelFor(spec, { protocols: ['anthropic'] }) as never, 'OPC_CHANNEL_KEY_TEST'),
      '不适合',
      '渲染：anthropic 通道进不了 qwen（只认 chat）'
    );
  }
  // 协议不匹配必须直接抛错，不能渲染出一个「看起来能同步」的段
  const codex = writerSpecOf('codex')!;
  throwsWithError(
    () => renderManagedContent(codex, channelFor(codex, { protocols: ['chat'] }) as never, 'OPC_CHANNEL_KEY_TEST'),
    '不适合',
    '渲染：chat 通道进不了 Codex'
  );

  // 路线 A：写配置类渲染与 channelModelRefOf 契约逐字一致（写全量模型）
  const key = `opc-${CHANNEL_ID}`;
  eq(channelModelRefOf('deveco', CHANNEL_ID, 'model-a'), `${key}/model-a`, '契约：DevEco 完整引用 provider/model');
  eq(channelModelRefOf('opencode', CHANNEL_ID, 'model-a'), `${key}/model-a`, '契约：OpenCode 完整引用 provider/model');
  eq(channelModelRefOf('kimicli', CHANNEL_ID, 'model-a'), `${key}/model-a`, '契约：Kimi 完整引用 provider/model');
  eq(channelModelRefOf('qwen', CHANNEL_ID, 'model-a'), `${key}/model-a`, '契约：Qwen 完整引用 provider/model（真机 --list-models 实测）');
  eq(channelModelRefOf('grok', CHANNEL_ID, 'model-a'), `${key}-model-a`, '契约：Grok 完整引用 provider-model');
  eq(channelModelRefOf('copilot-cli', CHANNEL_ID, 'model-a'), `${key}/model-a`, '契约：Copilot 完整引用 provider/model');
  eq(channelModelRefOf('mimo-code', CHANNEL_ID, 'model-a'), `${key}/model-a`, '契约：MiMo 完整引用 provider/model');
  eq(channelModelRefOf('codebuddy-code', CHANNEL_ID, 'model-a'), 'custom-local:model-a', '契约：CodeBuddy 完整引用 custom-local:<id>');
  eq(channelModelRefOf('minimax-code', CHANNEL_ID, 'model-a'), `m:${key}:model-a:u`, '契约：MiniMax 完整引用 m:provider:model:u');
  eq(channelModelRefOf('workbuddy', CHANNEL_ID, 'model-a'), 'model-a', '契约：WorkBuddy 注入类仍用裸名');
  for (const id of ['deveco', 'opencode']) {
    const spec = writerSpecOf(id)!;
    const rendered = renderManagedContent(spec, channelFor(spec) as never, channelRefEnvName(CHANNEL_ID));
    const obj: Record<string, unknown> = {};
    rendered.patch!(obj);
    const provider = (obj.provider as Record<string, Record<string, unknown>> | undefined)?.[key];
    const models = (provider?.models ?? {}) as Record<string, unknown>;
    ok('model-a' in models && 'model-b' in models, `渲染 ${id}：写全量模型（与下发契约一致）`);
    ok(Boolean(provider), `渲染 ${id}：受管 provider ${key} 存在`);
  }
  {
    const spec = writerSpecOf('kimicli')!;
    const body = renderManagedContent(spec, channelFor(spec) as never, channelRefEnvName(CHANNEL_ID)).tomlBody ?? '';
    ok(body.includes(`[models."${key}/model-a"]`) && body.includes(`[models."${key}/model-b"]`), '渲染 Kimi：写全量模型（与下发契约一致）');
    eq((body.match(/\[models\./g) ?? []).length, 2, '渲染 Kimi：两个模型各一条 [models.*] 表');
    // 2026-12-28 真机：缺 max_context_size 整个模型被 Kimi 拒绝；anthropic 协议基址带 /v1 会 404
    eq((body.match(/^max_context_size = [1-9]\d*$/gm) ?? []).length, 2, '渲染 Kimi：每个模型都写正整数 max_context_size');
    ok(body.includes('base_url = "https://channel.example.com"'), '渲染 Kimi：anthropic 协议基址剥掉 /v1（SDK 自己拼 /v1/messages）');
    const chatOnly = renderManagedContent(
      spec,
      channelFor(spec, { protocols: ['chat'] }) as never,
      channelRefEnvName(CHANNEL_ID)
    ).tomlBody ?? '';
    ok(chatOnly.includes('type = "openai"'), '渲染 Kimi：chat 通道走 openai 协议');
    ok(chatOnly.includes('base_url = "https://channel.example.com/v1"'), '渲染 Kimi：openai 协议基址保留 /v1（与旧手工 provider 同形）');
  }
  {
    // pi / deepseek-harness：anthropic-messages 走官方 Anthropic SDK（自己拼 /v1/messages）→ 基址必须剥 /v1；
    // chat 协议走 openai-completions（自己拼 /chat/completions）→ 基址保留 /v1。
    for (const id of ['pi'] as const) {
      const spec = writerSpecOf(id)!;
      const obj: Record<string, unknown> = {};
      renderManagedContent(spec, channelFor(spec) as never, channelRefEnvName(CHANNEL_ID)).patch!(obj);
      const holder = obj.providers as Record<string, Record<string, unknown>>;
      const managed = holder[key];
      eq(managed.api, 'anthropic-messages', `渲染 ${id}：anthropic 协议走 anthropic-messages`);
      eq(managed.baseUrl ?? managed.baseURL, 'https://channel.example.com', `渲染 ${id}：anthropic-messages 基址剥掉 /v1（否则打 /v1/v1/messages 404）`);
      const objChat: Record<string, unknown> = {};
      renderManagedContent(spec, channelFor(spec, { protocols: ['chat'] }) as never, channelRefEnvName(CHANNEL_ID)).patch!(objChat);
      const holderChat = objChat.providers as Record<string, Record<string, unknown>>;
      eq(holderChat[key].api, 'openai-completions', `渲染 ${id}：chat 通道走 openai-completions`);
      eq(holderChat[key].baseUrl ?? holderChat[key].baseURL, 'https://channel.example.com/v1', `渲染 ${id}：openai-completions 基址保留 /v1`);
    }
  }
  {
    // DSH：写 profiles/acp/cordis.patch.yml（顶层数组 id: llm-pi-ai → config.providers），引用 JSON 数组
    const spec = writerSpecOf('deepseek-harness')!;
    ok(spec.configPath.endsWith('cordis.patch.yml') && spec.winRoot === 'userprofile',
      'DSH 写入目标是 ~/.dsh/profiles/acp/cordis.patch.yml（不再是废弃 settings.yaml）');
    eq(channelModelRefOf('deepseek-harness', CHANNEL_ID, 'model-a'), `["${key}","model-a"]`,
      'DSH channelModelRefOf 输出 JSON 数组 ["provider","model"]（AcpPort 能解析出 providerId 下发）');
    const userRows = YAML.parse(sampleOriginal('yaml', 'deepseek-harness'));
    // 预置用户自己的 provider 与 llm-pi-ai 行（确认不覆盖用户 provider / 不重置行内其他键）
    userRows.push({ id: 'llm-pi-ai', name: '@deepseek-ai/dsh-llm-pi-ai', config: { providers: { sensenova: { baseURL: 'https://user-sensenova.example/v1' } } }, extraUserKey: 1 });
    const withUser = '# dsh patch header\n' + YAML.stringify(userRows);
    const outA = renderWriterText(spec, channelFor(spec) as never, withUser, {});
    eq(renderWriterText(spec, channelFor(spec) as never, outA, {}), outA, 'DSH 幂等：带用户 llm-pi-ai 行重复写结果一致');
    const rowsA = YAML.parse(outA) as Array<Record<string, unknown>>;
    const llmRow = rowsA.find(r => r.id === 'llm-pi-ai')!;
    const providersA = (llmRow.config as Record<string, Record<string, Record<string, unknown>>>).providers;
    ok(Boolean(providersA.sensenova && providersA[`opc-${CHANNEL_ID}`]), 'DSH 写入不覆盖用户 sensenova provider');
    eq(llmRow.extraUserKey, 1, 'DSH 保留 llm-pi-ai 行内其他字段');
    ok(rowsA.some(r => r.id === 'ui-settings'), 'DSH 保留其他补丁行（ui-settings）');
    ok(outA.startsWith('# dsh patch header'), 'DSH 保留文件头 # 注释');
    const managed = providersA[key];
    eq(managed.api, 'anthropic-messages', '渲染 deepseek-harness：anthropic 协议走 anthropic-messages');
    eq(managed.baseURL, 'https://channel.example.com', '渲染 deepseek-harness：anthropic-messages 基址剥 /v1');
    eq(managed.apiKeyEnv, channelRefEnvName(CHANNEL_ID), 'DSH provider 用 apiKeyEnv 引用变量名');
    const models = managed.models as Array<Record<string, unknown>>;
    ok(models.length === 2 && models.every(m => typeof m.contextWindow === 'number' && m.contextWindow > 0), 'DSH models 带正整数 contextWindow');
    const chatText = renderWriterText(spec, channelFor(spec, { protocols: ['chat'] }) as never, '', {});
    ok(chatText.includes('openai-completions') && chatText.includes('https://channel.example.com/v1'), 'DSH chat 协议走 openai-completions 且保留 /v1');
    ok(verifyWrittenText(spec, channelFor(spec) as never, outA).ok, 'DSH 回读校验正常文本通过');
    ok(!verifyWrittenText(spec, channelFor(spec) as never, outA.replace(key, 'opc-tampered')).ok, '反向探针 DSH：provider 键被改名判红');
    ok(!verifyWrittenText(spec, channelFor(spec) as never, outA.replace(channelRefEnvName(CHANNEL_ID), 'WRONG_REF')).ok, '反向探针 DSH：apiKeyEnv 被篡改判红');
    throwsWithError(() => renderDshPatchRows(channelFor(spec) as never, 'foo: bar\n'), '顶层应为 YAML 数组', '反向探针 DSH：非数组根节点拒绝写入');
    const stripped = stripWriterText(spec, CHANNEL_ID, outA);
    const strippedProviders = ((YAML.parse(stripped).find((r: Record<string, unknown>) => r.id === 'llm-pi-ai') as Record<string, unknown>).config as Record<string, Record<string, unknown>>).providers;
    ok(!strippedProviders[key] && Boolean(strippedProviders.sensenova) && stripped.includes('user: keep'), 'DSH 摘除只去本通道 provider，用户 provider 与 ui-settings 不动');
    // 兼容旧对象格式 settings.yaml 的摘除（不丢旧 llm-pi-ai.providers 键）
    const legacyObjYaml = YAML.stringify({ 'llm-pi-ai': { providers: { [key]: { apiKeyEnv: 'X' }, sensenova: { baseURL: 'u' } } }, __opcChannels: { [CHANNEL_ID]: { refEnvName: 'X' }, other: { refEnvName: 'Y' } }, user: 'keep' });
    const legacyStripped = stripWriterText(spec, CHANNEL_ID, legacyObjYaml);
    ok(!legacyStripped.includes(`opc-${CHANNEL_ID}`) && legacyStripped.includes('sensenova') && legacyStripped.includes('other'), '旧 settings.yaml 摘除：连 llm-pi-ai.providers 受管键一起删且保留其他通道');
    const cleanedLegacy = cleanLegacyDshSettingsText(legacyObjYaml);
    ok(!cleanedLegacy.includes(key) && !cleanedLegacy.includes('__opcChannels') && cleanedLegacy.includes('sensenova') && cleanedLegacy.includes('keep'), 'cleanLegacyDshSettingsText 清掉全部受管 provider 与元数据、保留用户内容');
  }
  {
    // hermes / minimax 反向钉住（原循环尾部）
    // 明确不套用剥 /v1 的两家（hermes 自己剥；minimax 的 @ai-sdk/anthropic 要带 /v1）—— 反向钉住别误伤
    eq(writtenBaseUrlFor('hermes', { protocols: ['anthropic'], baseUrl: BASE_URL }), BASE_URL, '契约：hermes 写原值（适配器自行归一）');
    eq(writtenBaseUrlFor('minimax-code', { protocols: ['anthropic'], baseUrl: BASE_URL }), BASE_URL, '契约：minimax-code 保留 /v1（@ai-sdk/anthropic 只拼 /messages）');
    eq(writtenBaseUrlFor('pi', { protocols: ['anthropic'], baseUrl: 'https://channel.example.com/v1/' }), 'https://channel.example.com', '契约：基址末尾斜杠 + /v1 一并归一');
  }
  {
    const spec = writerSpecOf('grok')!;
    const body = renderManagedContent(spec, channelFor(spec) as never, channelRefEnvName(CHANNEL_ID)).tomlBody ?? '';
    ok(body.includes(`${key}-model-a`) && body.includes(`${key}-model-b`), '渲染 Grok：写全量模型（与下发契约一致）');
  }
}

// ════════════════════════════════════════════════════════════════
// [3] 幂等 / 段外不动 / 回读校验反向探针
// ════════════════════════════════════════════════════════════════
{
  for (const spec of CHANNEL_WRITER_SPECS.filter(s => s.agentId !== 'antigravity')) {
    const env = sandboxEnv(spec, `render-${spec.agentId}`);
    const channel = channelFor(spec);
    const original = sampleOriginal(spec.format, spec.agentId);
    const once = renderWriterText(spec, channel as never, original, env);
    const twice = renderWriterText(spec, channel as never, once, env);
    eq(twice, once, `幂等 ${spec.agentId}：同一通道写两次结果一致`);
    ok(once.includes('user'), `受管 ${spec.agentId}：用户原有内容保留`);
    // qwen / minimax-code 是明文特例（apiKey 字面量），其余家文件里绝不出现明文 Key
    if (spec.agentId === 'qwen' || spec.agentId === 'minimax-code') {
      ok(once.includes(FAKE_KEY), `受管 ${spec.agentId}：明文特例生效（apiKey 字面量落盘）`);
    } else {
      ok(!once.includes(FAKE_KEY), `受管 ${spec.agentId}：文件里没有明文 Key`);
    }

    const check = verifyWrittenText(spec, channel as never, once);
    ok(check.ok, `回读 ${spec.agentId}：正常写入校验通过`, check.ok ? '' : check.error);

    // 反向探针：qwen / minimax-code 明文本就合法，改用「归属元数据被篡改」判红；
    // 其余家把变量名替换成明文 Key 必须判红。
    if (spec.agentId === 'qwen') {
      const tampered = once.replace(`"refEnvName": "${channelRefEnvName(channel.id)}"`, '"refEnvName": "OPC_CHANNEL_KEY_OTHER"');
      ok(!verifyWrittenText(spec, channel as never, tampered).ok, `反向探针 qwen：归属元数据被篡改被抓到`);
      const noMeta = once.replace(/,\s*"__opcChannels"[\s\S]*?\}/, '}');
      ok(!verifyWrittenText(spec, channel as never, noMeta).ok, `反向探针 qwen：归属元数据丢失被抓到`);
    } else if (spec.agentId === 'minimax-code') {
      const ref = channelRefEnvName(channel.id);
      const tampered = once.replace(ref, 'OPC_CHANNEL_KEY_OTHER');
      ok(!verifyWrittenText(spec, channel as never, tampered).ok, `反向探针 minimax-code：归属元数据被篡改被抓到`);
      const parsedYaml = YAML.parse(once) as Record<string, unknown>;
      delete parsedYaml.__opcChannels;
      ok(!verifyWrittenText(spec, channel as never, YAML.stringify(parsedYaml)).ok, `反向探针 minimax-code：归属元数据丢失被抓到`);
    } else {
      const leaked = once.replace(channelRefEnvName(channel.id), FAKE_KEY);
      const leakCheck = verifyWrittenText(spec, channel as never, leaked);
      ok(!leakCheck.ok, `反向探针 ${spec.agentId}：明文 Key 落盘被抓到`);
    }

    const stripped = stripWriterText(spec, channel.id, once);
    ok(!stripped.includes(channelRefEnvName(channel.id)), `摘除 ${spec.agentId}：引用变量被清掉`);
    ok(stripped.includes('user'), `摘除 ${spec.agentId}：用户内容保留`);
    if (spec.agentId === 'qwen') {
      ok(!stripped.includes(`"opc-${channel.id}"`), `摘除 qwen：受管 provider 键被清掉`);
      ok(!stripped.includes(FAKE_KEY), `摘除 qwen：明文 Key 随受管键一起清掉`);
      ok(!stripped.includes(`"opc-${channel.id}/`), `摘除 qwen：默认 model.name 指向受管模型的引用被清掉`);
    }
    if (spec.agentId === 'minimax-code') {
      ok(!stripped.includes(FAKE_KEY), `摘除 minimax-code：明文 Key 随受管 provider 一起清掉`);
      ok(!stripped.includes('defaultModel'), `摘除 minimax-code：指向受管 provider 的 defaultModel 被清掉`);
    }
    if (spec.agentId === 'mimo-code') {
      ok(!stripped.includes(`opc-${channel.id}`), `摘除 mimo-code：受管 provider 键被清掉`);
      ok(stripped.includes('$schema') === false || stripped.includes('user'), `摘除 mimo-code：用户内容保留`);
    }
    if (spec.format !== 'toml') {
      ok(!stripped.includes('__opcChannels'), `摘除 ${spec.agentId}：元数据条目被清掉`);
    }
  }

  const codex = writerSpecOf('codex')!;
  const broken = beginMark(CHANNEL_ID) + '\nmodel = "x"\n'; // 故意没有 END
  ok(!hasMarkFor(broken, CHANNEL_ID), '反向探针：标记段没闭合不算存在');
  ok(stripMarkedSection('keep\n', CHANNEL_ID) === 'keep\n', '摘除：不存在的段不改原文');
  eq(
    stripMarkedSection(`${beginMark(CHANNEL_ID)}\nx\n${endMark(CHANNEL_ID)}\nkeep\n`, 'ch-other'),
    `${beginMark(CHANNEL_ID)}\nx\n${endMark(CHANNEL_ID)}\nkeep\n`,
    '摘除：别的通道标记段不受影响'
  );

  const jsonSpec = writerSpecOf('pi')!;
  const jsonChannel = channelFor(jsonSpec);
  const badJson = renderWriterText(jsonSpec, jsonChannel as never, '{}', {});
  const brokenJson = badJson.replace(/"baseUrl": "[^"]+"/, '"baseUrl":');
  ok(!verifyWrittenText(jsonSpec, jsonChannel as never, brokenJson).ok, '反向探针：坏 JSON 校验判红');
  ok(
    !verifyWrittenText(jsonSpec, jsonChannel as never, badJson.split(channelRefEnvName(CHANNEL_ID)).join('NOPE')).ok,
    '反向探针：变量名丢失校验判红'
  );
}

function hasMarkFor(text: string, id: string): boolean {
  return text.includes(beginMark(id)) && text.includes(endMark(id));
}

/** 逐行扫 TOML：返回首个 `key =` 所在表名（顶层为 ''，找不到为 null）。 */
function tomlSectionOfKey(text: string, key: string): string | null {
  let section = '';
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const header = /^\[\[?([^\]]+)\]\]?$/.exec(line);
    if (header) {
      section = header[1].trim();
      continue;
    }
    const kv = /^([A-Za-z0-9_.-]+)\s*=/.exec(line);
    if (kv && kv[1] === key) return section;
  }
  return null;
}

// ════════════════════════════════════════════════════════════════
// [3b] Codex 顶层键不被表头吞掉（2026-12-28 修）
//   旧实现用 placement:'start' 把带 [model_providers.opc-<id>] 表头的块拼到文件
//   最前面，用户原有顶层键（model / model_reasoning_effort / notify…）全落在表头
//   之后被解析成该 provider 的子键 —— Codex 逐条报 `is ignored`，用户配置静默失效。
//   新契约：只追加 provider 表（end），provider 由启动参数 `-c model_provider` 指定。
// ════════════════════════════════════════════════════════════════
{
  const spec = writerSpecOf('codex')!;
  const channel = channelFor(spec);
  const key = `opc-${channel.id}`;
  const rendered = renderManagedContent(spec, channel as never, channelRefEnvName(channel.id));
  ok((rendered.tomlBody ?? '').startsWith(`[model_providers.${key}]`), '渲染 Codex：块以 provider 表开头（不再写顶层键）');
  ok(!/^model_provider\s*=/m.test(rendered.tomlBody ?? ''), '渲染 Codex：不写顶层 model_provider（改由启动参数 -c 指定）');
  ok(!/^model\s*=/m.test(rendered.tomlBody ?? ''), '渲染 Codex：不写顶层 model（不覆盖用户默认模型）');
  eq(rendered.placement, 'end', '渲染 Codex：provider 表追加到文件末尾');

  const userOriginal = [
    'model = "user-model"',
    'model_reasoning_effort = "low"',
    'notify = ["hook.exe", "turn-ended"]',
    '',
    '[desktop]',
    'appearanceTheme = "system"',
    '',
  ].join('\n');
  const written = renderWriterText(spec, channel as never, userOriginal, {});
  eq(tomlSectionOfKey(written, 'model'), '', 'Codex 写入后：用户顶层 model 仍在顶层');
  eq(tomlSectionOfKey(written, 'model_reasoning_effort'), '', 'Codex 写入后：用户顶层 model_reasoning_effort 仍在顶层');
  eq(tomlSectionOfKey(written, 'notify'), '', 'Codex 写入后：用户顶层 notify 仍在顶层');
  eq(tomlSectionOfKey(written, 'base_url'), `model_providers.${key}`, 'Codex 写入后：provider 表落在受管段内');
  ok(
    written.indexOf('model = "user-model"') < written.indexOf(`[model_providers.${key}]`),
    'Codex 写入后：用户顶层键在受管表头之前'
  );

  // 反向探针：旧格式（带表头的块拼在文件最前面）必须被上面的判据抓成「不在顶层」
  const legacyBlock = [
    beginMark(channel.id),
    `model_provider = "${key}"`,
    'model = "model-a"',
    `[model_providers.${key}]`,
    `base_url = "${BASE_URL}"`,
    endMark(channel.id),
  ].join('\n') + '\n';
  const legacyBroken = legacyBlock + userOriginal;
  eq(tomlSectionOfKey(legacyBroken, 'model_reasoning_effort'), `model_providers.${key}`, '反向探针：旧格式确实把用户顶层 model_reasoning_effort 吞进 provider 表');
  eq(tomlSectionOfKey(legacyBroken, 'notify'), `model_providers.${key}`, '反向探针：旧格式确实把用户顶层 notify 吞进 provider 表');

  // 旧格式写过的文件再次写入：摘旧块、改新格式，用户顶层键恢复
  const healed = renderWriterText(spec, channel as never, legacyBroken, {});
  eq(tomlSectionOfKey(healed, 'model'), '', '旧格式自愈：再次写入后用户顶层 model 回到顶层');
  eq(tomlSectionOfKey(healed, 'notify'), '', '旧格式自愈：再次写入后用户顶层 notify 回到顶层');
  ok(!/^model_provider\s*=/m.test(healed), '旧格式自愈：顶层 model_provider 被摘掉');
  eq(tomlSectionOfKey(healed, 'base_url'), `model_providers.${key}`, '旧格式自愈：新 provider 表存在');
  eq(renderWriterText(spec, channel as never, healed, {}), healed, '旧格式自愈：再写一次幂等');

  // placement:'start' 原语语义：插在原文件顶层键区之后、首个表头之前（不再拼到文件最前）
  const withPreamble = upsertMarkedSection('model = "u"\n\n[desktop]\na = 1\n', 'ch-x', '[t]\nb = 2', 'start');
  ok(withPreamble.indexOf('model = "u"') < withPreamble.indexOf(beginMark('ch-x')), 'placement=start：原文件顶层键仍在块之前');
  ok(withPreamble.indexOf(beginMark('ch-x')) < withPreamble.indexOf('[desktop]'), 'placement=start：块落在首个表头之前');
  eq(tomlSectionOfKey(withPreamble, 'model'), '', 'placement=start：用户顶层键不被块内表头吞掉');
  eq(tomlSectionOfKey(withPreamble, 'b'), 't', 'placement=start：块内表仍生效');
}

// ════════════════════════════════════════════════════════════════
// [4] 落盘执行：备份 / 回读 / 回滚 / 删除还原
// ════════════════════════════════════════════════════════════════
{
  initCredentialCrypto({ key: TEST_KEY_HEX, backend: 'test' });
  __resetModelChannelCache();
  __resetCredentialCache();
  for (const id of ['codex', 'opencode', 'pi', 'hermes', 'deepseek-harness', 'qwen', 'copilot-cli', 'codebuddy-code', 'mimo-code', 'minimax-code']) {
    const spec = writerSpecOf(id)!;
    const env = sandboxEnv(spec, `apply-${id}`);
    const file = resolveWriterFile(spec, env);
    const original = sampleOriginal(spec.format, id);
    writeInitial(file, original);
    const channel = channelFor(spec);
    const results = applyChannelWrites(channel as never, [spec.agentId], env);
    eq(results.map(r => r.status), ['written'], `落盘 ${id}：写入成功`);
    const written = fs.readFileSync(file, 'utf8');
    if (id === 'qwen' || id === 'minimax-code') {
      ok(written.includes(FAKE_KEY), `落盘 ${id}：明文特例 apiKey 落盘`);
      ok(written.includes(`opc-${channel.id}`), `落盘 ${id}：受管 provider 键落盘`);
    } else {
      ok(written.includes(channelRefEnvName(channel.id)), `落盘 ${id}：只写变量名引用`);
      ok(!written.includes(FAKE_KEY), `落盘 ${id}：磁盘没有明文 Key`);
    }
    ok(results[0].backup !== null && fs.existsSync(results[0].backup!), `落盘 ${id}：写前备份存在`);
    ok(Boolean(writtenTargetsOf(channel.id)[id]), `落盘 ${id}：同步记录已写入`);
    const restored = stripWriterText(spec, channel.id, written);
    ok(restored.includes('user'), `还原 ${id}：用户内容没被吞掉`);
  }
}

// ════════════════════════════════════════════════════════════════
// [5] 授权 / 作用域白名单 / 删除精确还原（走真实 CRUD）
// ════════════════════════════════════════════════════════════════
{
  initCredentialCrypto({ key: TEST_KEY_HEX, backend: 'test' });
  __resetModelChannelCache();
  __resetCredentialCache();
  const spec = writerSpecOf('codex')!;
  const env = sandboxEnv(spec, 'crud-codex');
  for (const [k, v] of Object.entries(env)) if (k.startsWith('CODEX_') || k === 'USERPROFILE' || k === 'HOME') process.env[k] = v;

  const file = resolveWriterFile(spec, env);
  const original = 'model = "user-model"\n# keep\n';
  writeInitial(file, original);

  const base = {
    name: 'Codex 通道', protocols: ['responses'], baseUrl: BASE_URL, apiKey: FAKE_KEY,
    models: ['gpt-test'], scope: { mode: 'selected', agents: ['codex'] },
  };

  // 没授权：即使 body 里塞了 writeTargets 也绝不写文件
  const noAuth = createChannel({ ...base, writeTargets: ['codex'] });
  const refNoAuth = channelRefEnvName(noAuth.id);
  ok(!fs.readFileSync(file, 'utf8').includes(refNoAuth), '授权：没带 authorizeWriteFiles 时文件未被改动');
  eq(channelEnvFor('codex')[refNoAuth], undefined, '授权：没写文件时也不注入悬空引用变量');
  eq(channelProviderKeyForModel('codex', 'gpt-test'), null, '通道模型判定：通道存在但没写配置 → null（不注入 provider）');
  eq(deleteChannel(noAuth.id), true, '前置：无授权通道可删除');
  ok(!deleteChannel('ch-does-not-exist'), '前置：删除不存在的通道返回 false');

  // 非法目标：明确报错，不静默纠正
  throwsWithError(
    () => createChannel(base, { authorizeWriteFiles: true, writeTargets: ['opencode'] }),
    '不在当前协议允许写配置',
    '授权：非当前协议允许的目标被拒'
  );

  const ch = createChannel(base, { authorizeWriteFiles: true });
  const ref = channelRefEnvName(ch.id);
  process.env[ref] = 'host-leak-1234567890'; // secret-scan:ignore 宿主同名变量夹具
  const written = fs.readFileSync(file, 'utf8');
  ok(written.includes(ref), '写入：授权后 Codex 配置文件出现变量名引用');
  ok(!written.includes(FAKE_KEY), '写入：Codex 配置文件没有明文 Key');
  eq(channelWriteFileEnvFor('codex'), { [ref]: FAKE_KEY }, '注入：勾选的 Codex 拿到引用变量的值');
  eq(channelEnvFor('codex')[ref], FAKE_KEY, '注入：channelEnvFor 合并了写配置路变量');
  eq(channelEnvFor('claude')[ref], undefined, '白名单：未勾选的 Claude 拿不到引用变量');
  ok(agentSpawnEnv('claude')[ref] === undefined, '白名单：未勾选 Agent 子进程里连宿主同名变量都被剔除');
  eq(agentSpawnEnv('codex')[ref], FAKE_KEY, '白名单：勾选的 Codex 子进程拿到注入值（非宿主值）');
  eq(channelProviderKeyForModel('codex', 'gpt-test'), `opc-${ch.id}`, '通道模型判定：已写配置的通道模型 → 受管 provider 键');
  eq(channelProviderKeyForModel('codex', 'gpt-6-luna'), null, '通道模型判定：非通道模型 → null（不覆盖用户 provider）');
  eq(channelProviderKeyForModel('codex', undefined), null, '通道模型判定：缺省模型 → null');
  eq(channelProviderKeyForModel('opencode', 'gpt-test'), null, '通道模型判定：未写配置的 Agent → null');
  eq(
    codexModelProviderConfigArgs(`opc-${ch.id}`),
    ['-c', `model_provider="opc-${ch.id}"`],
    'Codex provider 注入：生成 -c model_provider 启动参数'
  );
  eq(codexModelProviderConfigArgs(''), [], 'Codex provider 注入：空值不发参数');
  eq(codexModelProviderConfigArgs('opc-ch-x"; echo pwn'), [], 'Codex provider 注入：非法字符拒绝注入');

  // 用户手改后删除：只摘受管段，保留用户改动
  fs.appendFileSync(file, '# my own change\n');
  eq(deleteChannel(ch.id), true, '删除：通道被删掉');
  const afterDelete = fs.readFileSync(file, 'utf8');
  ok(afterDelete.includes('# my own change'), '删除：用户手改内容保留');
  ok(!afterDelete.includes(ref), '删除：引用变量被精确摘除');
  ok(!afterDelete.includes(beginMark(ch.id)), '删除：OPC 标记段被摘除');
  eq(Boolean(writtenTargetsOf(ch.id)[spec.agentId]), false, '删除：同步记录清空');
  eq(channelProviderKeyForModel('codex', 'gpt-test'), null, '通道模型判定：通道删除后 → null');

  // 未被用户改动时删除：整文件还原备份（一字节不差）
  writeInitial(file, original);
  const ch2 = createChannel(base, { authorizeWriteFiles: true });
  const ref2 = channelRefEnvName(ch2.id);
  eq(deleteChannel(ch2.id), true, '删除：第二条通道可删');
  eq(fs.readFileSync(file, 'utf8'), original, '删除：未改动文件整字节还原备份');

  delete process.env[ref];
  delete process.env[ref2];
  for (const k of ['CODEX_HOME', 'USERPROFILE', 'HOME']) delete process.env[k];

  // Qwen Code 端到端：授权写 settings.json → 模型菜单真下发完整引用 → 删除摘干净。
  // 这是防假控件的关键链：写配置类只有真实写过配置才下发（writtenTargetsOf 门槛）。
  {
    const qspec = writerSpecOf('qwen')!;
    const qenv = sandboxEnv(qspec, 'crud-qwen');
    for (const [k, v] of Object.entries(qenv)) if (k === 'QWEN_CONFIG_DIR' || k === 'USERPROFILE' || k === 'HOME') process.env[k] = v;
    const qfile = resolveWriterFile(qspec, qenv);
    writeInitial(qfile, '{\n  "model": { "name": "qfmodel" },\n  "security": { "auth": { "selectedType": "qoder-oauth" } }\n}\n');
    const qch = createChannel({
      name: 'Qwen 通道', protocols: ['chat'], baseUrl: BASE_URL, apiKey: FAKE_KEY,
      models: ['model-a', 'model-b'], scope: { mode: 'selected', agents: ['qwen'] },
    }, { authorizeWriteFiles: true });
    const qwritten = fs.readFileSync(qfile, 'utf8');
    ok(qwritten.includes('"selectedType": "qoder-oauth"'), 'Qwen E2E：用户其它 settings 内容保留');
    ok(qwritten.includes(`"name": "opc-${qch.id}/model-a"`), 'Qwen E2E：默认模型改为通道首个模型（替换掉残留的旧 model.name）');
    ok(qwritten.includes(FAKE_KEY), 'Qwen E2E：明文特例 apiKey 落盘');
    ok(qwritten.includes(`"opc-${qch.id}"`), 'Qwen E2E：受管 provider 键落盘');
    const entries = channelModelEntriesFor('qwen').filter(m => m.id.includes(qch.id));
    eq(entries.map(m => m.id), [`opc-${qch.id}/model-a`, `opc-${qch.id}/model-b`], 'Qwen E2E：模型菜单下发完整引用（与 channelModelRefOf 逐字一致）');
    ok(entries.every(m => m.label === m.id.slice(m.id.indexOf('/') + 1)), 'Qwen E2E：label 保持裸模型名');
    eq(deleteChannel(qch.id), true, 'Qwen E2E：删除通道');
    const qafter = fs.readFileSync(qfile, 'utf8');
    ok(qafter.includes('"selectedType": "qoder-oauth"'), 'Qwen E2E：删除后用户其它 settings 保留');
    ok(!qafter.includes(`"opc-${qch.id}/`), 'Qwen E2E：删除后默认模型引用被清掉');
    ok(!qafter.includes(FAKE_KEY), 'Qwen E2E：删除后明文 Key 摘干净');
    ok(!qafter.includes(`"opc-${qch.id}"`), 'Qwen E2E：删除后受管键摘干净');
    ok(!qafter.includes('__opcChannels'), 'Qwen E2E：删除后归属元数据摘干净');
    for (const k of ['QWEN_CONFIG_DIR', 'USERPROFILE', 'HOME']) delete process.env[k];
  }
}

// ════════════════════════════════════════════════════════════════
// [6] 静态接线：API / 前端确认 / i18n
// ════════════════════════════════════════════════════════════════
{
  const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
  const routes = read('server/routes/model-channels.ts');
  const store = read('server/model-channels.ts');
  const comp = read('src/components/ModelChannelSettings.tsx');
  const zh = read('src/i18n/zh.ts');
  const en = read('src/i18n/en.ts');
  const childEnv = read('server/child-env.ts');

  for (const sig of [
    "app.get('/api/model-channels/write-plan'",
    "app.post('/api/model-channels/write-plan'",
    "app.post('/api/model-channels/write-plan/confirm'",
  ]) {
    ok(routes.includes(sig), `接线：路由 ${sig} 存在`);
  }
  ok(routes.includes('if (body.authorizeWriteFiles !== true) return {}'), '授权：路由缺省拒绝写配置');
  ok(routes.includes('authorizeWriteFiles: true'), '授权：确认端点强制打开授权标志');
  ok(store.includes('channelWriteFileEnvFor(') && store.includes('applyAuthorizedWrites('), '接线：存储层接上了写配置与引用变量注入');
  ok(childEnv.includes("startsWith(CHANNEL_KEY_PREFIX)"), '安全：child-env 按前缀剔除 OPC_CHANNEL_KEY_*');

  ok(comp.includes('data-channel-write-confirm'), '界面：写配置确认面板有稳定锚点');
  ok(comp.includes('data-channel-write-target'), '界面：逐家列出将写文件');
  ok(comp.includes('CURRENT_CHANNEL_PHASE'), '界面：作用域资格按当前阶段判定');
  ok(comp.includes("api.post('/api/model-channels/write-plan/confirm'"), '界面：确认后走独立授权端点');
  ok(!comp.includes('authorizeWriteFiles: true, writeTargets:'), '界面：普通保存不夹带授权标志');
  ok(!/#[0-9a-fA-F]{3,8}\b/.test(comp), '令牌：新界面不写死十六进制色值');
  ok(!/rgba?\(/.test(comp), '令牌：新界面不写死 rgb/rgba');
  ok(!/size="small"/.test(comp), '令牌：新界面不引入 24px 按钮欠账');

  const keys = [
    'settings.channel.writeConfirmTitle', 'settings.channel.writeConfirmDesc',
    'settings.channel.writeRef', 'settings.channel.writeBackup',
    'settings.channel.writeConfirm', 'settings.channel.writePlanFailed',
    'settings.channel.syncedWritePlanned', 'settings.channel.syncedWriteFailed',
  ];
  for (const k of keys) {
    ok(zh.includes(`'${k}'`), `i18n：zh 含 ${k}`);
    ok(en.includes(`'${k}'`), `i18n：en 含 ${k}`);
  }
  const extract = (s: string) =>
    [...new Set([...s.matchAll(/'(settings\.channel\.[a-zA-Z0-9_.-]+)'\s*:/g)].map(m => m[1]))].sort();
  eq(extract(zh), extract(en), 'i18n：zh/en 的 settings.channel.* 键集合一致');
}

console.log(`写配置闸门断言：${checks - failures.length}/${checks} 通过`);
if (failures.length) {
  console.log('\n✗ 失败项：');
  for (const f of failures) console.log(`  · ${f}`);
  process.exit(1);
}
console.log('✓ 授权 / 备份 / 标记段 / 变量名引用 / 回读 / 精确还原 / 白名单均符合预期');
