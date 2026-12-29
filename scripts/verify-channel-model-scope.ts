/**
 * 模型通道「按本轮模型注入 + 可读展示」离线闸门（2026-12-28）。
 *
 * 守三件事：
 *   1. `shared/model-ref.ts` 解码所有通道引用编码（opc-<id>/…、grok 连字符、
 *      custom-local:、m:…:u、JSON 数组、裸名），`channelOwnsModel` 对跨通道引用严格判否；
 *   2. 服务端注入按模型生效：claude / workbuddy / codex / codebuddy-code 选**通道模型**
 *      时拿到通道 Key/baseURL，选**自带模型**时不注入通道变量、baseUrl 回落登录配置；
 *      model 未传（探测/登录）保持旧 Agent 粒度语义；工具 Key 与写文件引用变量不受影响；
 *   3. 源码接线与前端展示口径（消息头/模型按钮不再回退成原始引用）+ 反向探针。
 *
 * 全离线：第一个 import 把 OPC_DATA_DIR 指到临时目录，不碰真实 data/。
 * 运行：npx tsx scripts/verify-channel-model-scope.ts
 */
import './lib/temp-data-dir.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { initCredentialCrypto } from '../server/credential-crypto.js';
import {
  channelBaseUrlFor,
  channelEnvFor,
  channelProviderKeyForModel,
  createChannel,
  createToolKey,
  deleteChannel,
} from '../server/model-channels.js';
import {
  __resetCredentialCache,
  agentSdkEnv,
  agentSpawnEnv,
  clearCredential,
  officialSdkEndpointFor,
  saveCredential,
  savedBaseUrlFor,
} from '../server/agent-credentials.js';
import { __resetModelChannelCache } from '../server/model-channels.js';
import { clearKnownSecrets } from '../server/secret-registry.js';
import {
  channelNameFromSource,
  channelOwnsModel,
  parseModelRef,
} from '../shared/model-ref.js';
import { describeModelForDisplay } from '../src/utils/modelDisplay.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const failures: string[] = [];
let checks = 0;

function ok(cond: boolean, label: string, detail?: string) {
  checks++;
  if (cond) console.log(`  ✓ ${label}`);
  else {
    console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`);
    failures.push(detail ? `${label} —— ${detail}` : label);
  }
}
function eq(actual: unknown, expected: unknown, label: string) {
  ok(JSON.stringify(actual) === JSON.stringify(expected), label, `实际 ${JSON.stringify(actual)}，期望 ${JSON.stringify(expected)}`);
}

function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');
}
function read(rel: string): string {
  return stripComments(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
}

const CID = 'ch-a1b2c3d4e5f6';
const OTHER_CID = 'ch-00001111aaaa';

// ── [1] 纯解码与归属判定 ──────────────────────────────────────────────
console.log('\n[1] 模型引用解码与归属判定');
{
  const slash = parseModelRef(`opc-${CID}/sensenova-6.9-flash`);
  eq([slash.model, slash.channelId, slash.isChannelRef], ['sensenova-6.9-flash', CID, true], '1-1 provider/model 受管引用解出裸名与通道 id');

  const grok = parseModelRef(`opc-${CID}-sensenova-6.8-flash-lite`);
  eq([grok.model, grok.channelId, grok.isChannelRef], ['sensenova-6.8-flash-lite', CID, true], '1-2 grok 连字符引用解出裸名与通道 id');

  const cb = parseModelRef('custom-local:sensenova-6.8-flash-lite');
  eq([cb.model, cb.channelId, cb.isChannelRef], ['sensenova-6.8-flash-lite', undefined, true], '1-3 custom-local 引用解出裸名（无内嵌通道 id）');

  const mm = parseModelRef(`m:opc-${CID}:sensenova-6.8-flash-lite:u`);
  eq([mm.model, mm.channelId, mm.isChannelRef], ['sensenova-6.8-flash-lite', CID, true], '1-4 minimax m:…:u 引用解出裸名与通道 id');

  const json = parseModelRef(`["opc-${CID}","sensenova-6.9-flash"]`);
  eq([json.model, json.channelId, json.isChannelRef], ['sensenova-6.9-flash', CID, true], '1-5 早期 JSON 数组引用解出裸名与通道 id');

  const other = parseModelRef('["sensenova","deepseek-v4.1-flash"]');
  eq([other.model, other.channelId, other.isChannelRef], ['deepseek-v4.1-flash', undefined, false], '1-6 非通道 JSON 数组只取模型段、不判成通道');

  eq(parseModelRef('sensenova-6.9-flash').model, 'sensenova-6.9-flash', '1-7 裸模型名原样保留');
  const deveco = parseModelRef('deveco/DeepSeek-V4.1-Flash-1017');
  eq([deveco.model, deveco.provider, deveco.isChannelRef], ['DeepSeek-V4.1-Flash-1017', 'deveco', false], '1-8 普通 provider/model 解出模型段，不冒充通道');

  const ch = { id: CID, models: ['sensenova-6.9-flash', 'sensenova-6.8-flash-lite'] };
  ok(channelOwnsModel(ch, 'sensenova-6.9-flash'), '1-9 通道拥有裸模型名');
  ok(channelOwnsModel(ch, `opc-${CID}/sensenova-6.9-flash`), '1-10 通道拥有自己的完整引用');
  ok(!channelOwnsModel(ch, `opc-${OTHER_CID}/sensenova-6.9-flash`), '1-11 拒绝「别的通道的同模型引用」');
  ok(!channelOwnsModel(ch, `opc-${CID}-glm-5.3`), '1-12 拒绝「前缀是通道但模型不在清单」');
  eq(parseModelRef('').model, '', '1-13 空值解码为空（不崩、不伪造模型名）');

  eq(channelNameFromSource('模型通道 · 商汤'), '商汤', '1-14 从 source 解析通道名');
  eq(channelNameFromSource('本机 CLI 配置'), undefined, '1-15 非通道来源不冒充通道名');
}

// ── [2] 展示格式化（裸模型名 + 通道徽标信息） ───────────────────────────
console.log('\n[2] 消息头部模型展示格式化');
{
  const catalog = [{ modelId: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5' }] as never;
  const cfg = [
    {
      id: `opc-${CID}/sensenova-6.9-flash`,
      label: 'sensenova-6.9-flash',
      source: '模型通道 · 商汤',
      agentIds: ['opencode'],
    },
  ];
  const d1 = describeModelForDisplay(`opc-${CID}/sensenova-6.9-flash`, catalog, cfg);
  eq([d1.label, d1.isChannel, d1.channelName], ['sensenova-6.9-flash', true, '商汤'], '2-1 命中 configured 通道条目：label 裸名 + 通道名');
  ok(!d1.label.includes(CID), '2-2 展示 label 不含通道 id（修掉「logo 后一串乱码」）');

  const d2 = describeModelForDisplay(`opc-${CID}-glm-5.3`, catalog, []);
  eq([d2.label, d2.isChannel, d2.channelName], ['glm-5.3', true, undefined], '2-3 通道已删除/清单未刷新：仍能结构解码成裸名');

  const d3 = describeModelForDisplay(`m:opc-${CID}:sensenova-6.8-flash-lite:u`, catalog, []);
  eq([d3.label, d3.isChannel], ['sensenova-6.8-flash-lite', true], '2-4 minimax 引用无 configured 时也显示裸名');

  const d4 = describeModelForDisplay('["opc-' + CID + '","kimi-k3"]', catalog, []);
  eq([d4.label, d4.isChannel], ['kimi-k3', true], '2-5 历史 JSON 数组引用显示裸模型名');

  const d5 = describeModelForDisplay('custom-local:sensenova-6.9-flash', catalog, []);
  eq([d5.label, d5.isChannel], ['sensenova-6.9-flash', true], '2-6 codebuddy custom-local 引用显示裸模型名');

  const d6 = describeModelForDisplay('claude-sonnet-4-5', catalog, cfg);
  eq([d6.label, d6.isChannel], ['Sonnet 4.5', false], '2-7 目录自带模型沿用旧展示且不挂通道标记');

  // 反向探针：旧实现（find 不到就原样回退再换连字符）在这些输入下确实产生乱码
  const oldFmt = (raw: string) => (catalog as Array<{ modelId: string; name: string }>).find(m => m.modelId === raw)?.name || raw.replace(/-/g, ' ');
  ok(oldFmt(`opc-${CID}/sensenova-6.9-flash`).includes('opc ch'), '★ 2-8 反向探针：旧口径在通道引用上真的出现 opc-ch 乱码（本闸门非恒绿）');
}

// ── [3] 服务端按模型注入 ──────────────────────────────────────────────
console.log('\n[3] 通道注入按本轮模型判定');
const TEST_KEY_HEX = '0123456789abcdef'.repeat(4); // secret-scan:ignore 闸门固定夹具
const KEY_CH = 'sk-channel-scope-key-1234567890'; // secret-scan:ignore 闸门固定夹具
const KEY_LOGIN = 'sk-login-credential-key-0987654321'; // secret-scan:ignore 闸门固定夹具

async function main() {
  initCredentialCrypto({ key: TEST_KEY_HEX, backend: 'test' });
  __resetModelChannelCache();
  __resetCredentialCache();
  clearKnownSecrets();

  // 登录凭据（自带模型时应回落到它）
  saveCredential('claude', { key: KEY_LOGIN, baseUrl: 'https://login-claude.example.com' });
  saveCredential('workbuddy', { key: KEY_LOGIN, baseUrl: 'https://login-wb.example.com/v1' });
  // codex 不在应用内凭据编辑器支持列表（它走 config.toml / 环境变量），只测「不再拿通道地址」

  const chClaude = createChannel({
    name: 'Claude 通道', protocols: ['anthropic'], baseUrl: 'https://ch-claude.example.com/v1',
    apiKey: KEY_CH, models: ['sensenova-6.9-flash'], scope: { mode: 'selected', agents: ['claude'] },
  });
  const chWb = createChannel({
    name: 'WB 通道', protocols: ['chat'], baseUrl: 'https://ch-wb.example.com/v1',
    apiKey: KEY_CH, models: ['sensenova-6.9-flash'], scope: { mode: 'selected', agents: ['workbuddy'] },
  });
  const chCodex = createChannel({
    name: 'Codex 通道', protocols: ['responses'], baseUrl: 'https://ch-codex.example.com/v1',
    apiKey: KEY_CH, models: ['gpt-5-codex'], scope: { mode: 'selected', agents: ['codex'] },
  });

  // 3A Claude
  eq(channelEnvFor('claude', 'sensenova-6.9-flash'), {
    ANTHROPIC_API_KEY: KEY_CH,
    ANTHROPIC_AUTH_TOKEN: KEY_CH,
    ANTHROPIC_BASE_URL: 'https://ch-claude.example.com/v1',
  }, '3-1 Claude 选通道模型：注入通道 Key + base_url');
  eq(agentSpawnEnv('claude', {}, 'sensenova-6.9-flash').ANTHROPIC_BASE_URL, 'https://ch-claude.example.com/v1', '3-2 Claude 通道模型：子进程 env 真拿到通道地址');

  eq(channelEnvFor('claude', 'claude-sonnet-4-5'), {}, '3-3 Claude 选自带模型：不注入任何通道变量');
  const claudeBuiltin = agentSpawnEnv('claude', {}, 'claude-sonnet-4-5');
  eq(claudeBuiltin.ANTHROPIC_API_KEY, KEY_LOGIN, '3-4 Claude 自带模型：子进程 Key 回落登录 Key');
  eq(claudeBuiltin.ANTHROPIC_BASE_URL, 'https://login-claude.example.com', '3-5 Claude 自带模型：子进程地址回落登录 baseUrl');

  // 3B WorkBuddy
  eq(channelEnvFor('workbuddy', 'sensenova-6.9-flash').CODEBUDDY_API_KEY, KEY_CH, '3-6 WorkBuddy 通道模型：注入通道 Key');
  eq(channelBaseUrlFor('workbuddy', 'sensenova-6.9-flash'), 'https://ch-wb.example.com/v1', '3-7 WorkBuddy 通道模型：通道地址生效');
  eq(channelEnvFor('workbuddy', 'hy4flash-free'), {}, '3-8 WorkBuddy 选自带免费模型：不注入通道变量');
  const wbBuiltinEnv = agentSdkEnv('workbuddy', {}, 'hy4flash-free');
  eq(wbBuiltinEnv.CODEBUDDY_API_KEY, KEY_LOGIN, '3-9 WorkBuddy 自带模型：SDK env Key 回落登录 Key');
  eq(savedBaseUrlFor('workbuddy', 'sensenova-6.9-flash'), 'https://ch-wb.example.com/v1', '3-10 WorkBuddy 通道模型 savedBaseUrlFor 用通道');
  eq(savedBaseUrlFor('workbuddy', 'hy4flash-free'), 'https://login-wb.example.com/v1', '3-11 WorkBuddy 自带模型 savedBaseUrlFor 回落登录地址');
  eq(officialSdkEndpointFor('workbuddy', 'sensenova-6.9-flash'), 'https://ch-wb.example.com/v1', '3-11a 官方 SDK endpoint：通道模型用通道地址');
  eq(officialSdkEndpointFor('workbuddy', 'hy4flash-free'), 'https://login-wb.example.com/v1', '3-11b 官方 SDK endpoint：自带模型用登录地址');
  saveCredential('workbuddy', { key: KEY_LOGIN, baseUrl: 'https://ch-wb.example.com/v1' });
  ok(officialSdkEndpointFor('workbuddy', 'hy4flash-free') === '', '3-11c 登录配置误存通道地址时自带模型不注入通道端点');

  // 3C Codex
  eq(channelEnvFor('codex', 'gpt-5-codex').OPENAI_API_KEY, KEY_CH, '3-12 Codex 通道模型：注入通道 Key');
  eq(savedBaseUrlFor('codex', 'gpt-5-codex'), 'https://ch-codex.example.com/v1', '3-13 Codex 通道模型：savedBaseUrlFor 通道');
  ok(savedBaseUrlFor('codex', 'gpt-5.2') !== 'https://ch-codex.example.com/v1', '3-14 Codex 自带模型：savedBaseUrlFor 不再返回通道地址');
  eq(channelEnvFor('codex', 'gpt-5.2').OPENAI_API_KEY, undefined, '3-15 Codex 自带模型：不注入通道 Key');
  eq(channelProviderKeyForModel('codex', 'gpt-5.2'), null, '3-16 Codex 自带模型：不指定受管 model_provider');

  // 3D CodeBuddy Code（写配置 + 运行时 env 混合路）：真写配置到临时目录（homeEnv 重定向）
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'opc-cb-home-'));
  const prevCbDir = process.env.CODEBUDDY_CONFIG_DIR;
  process.env.CODEBUDDY_CONFIG_DIR = tmpHome;
  try {
    createChannel(
      {
        name: 'CB 通道', protocols: ['chat'], baseUrl: 'https://ch-cb.example.com/v1',
        apiKey: KEY_CH, models: ['sensenova-6.8-flash-lite'],
        scope: { mode: 'selected', agents: ['codebuddy-code'] },
      },
      { authorizeWriteFiles: true, writeTargets: ['codebuddy-code'] }
    );
    ok(fs.existsSync(path.join(tmpHome, 'models.json')), '3-16b CodeBuddy 通道配置真写进临时目录');
    const cbChannelEnv = channelEnvFor('codebuddy-code', 'custom-local:sensenova-6.8-flash-lite');
    eq(cbChannelEnv.CODEBUDDY_API_KEY, KEY_CH, '3-17 CodeBuddy 通道模型（custom-local）：注入通道 Key');
    eq(cbChannelEnv.CODEBUDDY_BASE_URL, 'https://ch-cb.example.com/v1', '3-18 CodeBuddy 通道模型：注入通道地址');
    const cbBuiltinEnv = channelEnvFor('codebuddy-code', 'kimi-k3');
    eq(cbBuiltinEnv.CODEBUDDY_API_KEY, undefined, '3-19 CodeBuddy 自带模型：不注入通道 Key');
    eq(cbBuiltinEnv.CODEBUDDY_BASE_URL, undefined, '3-20 CodeBuddy 自带模型：不注入通道地址');
    ok(Object.keys(cbBuiltinEnv).every(k => !k.startsWith('CODEBUDDY_')), '3-21 CodeBuddy 自带模型：通道环境变量完全干净');
  } finally {
    if (prevCbDir === undefined) delete process.env.CODEBUDDY_CONFIG_DIR; else process.env.CODEBUDDY_CONFIG_DIR = prevCbDir;
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }

  // 工具 Key 不受 model 过滤影响
  createToolKey({ name: '工具', envName: 'MY_TOOL_KEY', apiKey: KEY_CH, scope: { mode: 'selected', agents: ['workbuddy'] } });
  eq(channelEnvFor('workbuddy', 'hy4flash-free').MY_TOOL_KEY, KEY_CH, '3-22 工具 Key 在选自带模型时仍正常注入');

  // 未传 model（探测 / 登录等）保持旧行为
  eq(channelEnvFor('claude', undefined).ANTHROPIC_API_KEY, KEY_CH, '3-23 未传 model：保持旧 Agent 粒度语义（探测/登录不受影响）');
  eq(channelEnvFor('claude').ANTHROPIC_BASE_URL, 'https://ch-claude.example.com/v1', '3-24 不传参 channelEnvFor：旧语义不变');

  // 清理
  for (const id of [chClaude.id, chWb.id, chCodex.id]) deleteChannel(id);
  for (const a of ['claude', 'workbuddy', 'codex', 'codebuddy-code']) clearCredential(a);

  // ── [4] 源码接线断言 + 反向探针 ───────────────────────────────────────
  console.log('\n[4] 端口/适配器接线与前端展示源码锚点');
  const cliPort = read('server/engine/ports/cli.ts');
  ok(/channelEnvFor\(port\.agentId,\s*ctx\.model\)/.test(cliPort), '4-1 claude --settings 覆盖按 ctx.model 取通道 env');
  ok(/childEnv\(port\.agentId,\s*ctx\.model\)/.test(cliPort), '4-2 CliPort 子进程 env 传 ctx.model');
  ok(!/channelEnvFor\(port\.agentId\)\s*\}/.test(cliPort), '4-3 反向探针：claude --settings 不再存在不带模型的 channelEnvFor');

  const sdkPort = read('server/engine/ports/sdk.ts');
  ok(/officialSdkEndpointFor\(this\.agentId,\s*ctx\.model\)/.test(sdkPort), '4-4 WorkbuddySdkPort endpointOverride 按 ctx.model 且拒绝误存通道地址');
  ok(/agentSdkEnv\(this\.agentId,\s*\{\s*\.\.\.runtime\.env,\s*\.\.\.accountEnv\s*\},\s*ctx\.model\)/.test(sdkPort), '4-5 WorkbuddySdkPort SDK env 按 ctx.model');

  const codexPort = read('server/engine/ports/codex-appserver.ts');
  ok(/savedBaseUrlFor\(this\.agentId,\s*model\)/.test(codexPort) && /agentSpawnEnv\(this\.agentId,\s*accountEnv,\s*model\)/.test(codexPort), '4-6 Codex app-server 启动参数/env 按本轮 model');
  ok(/this\.spawnViaBinary\(channelProviderKeyForModel\(this\.agentId,\s*ctx\.model\),\s*ctx\.model\)/.test(codexPort), '4-7 Codex app-server open 把 ctx.model 传进 spawn');

  const acpPort = read('server/engine/ports/acp.ts');
  ok(/this\.spawnViaDefinition\(cwd,\s*ctx\.model\)/.test(acpPort) && /acpSpawnSpec\(this\.def,\s*model\)/.test(acpPort), '4-8 AcpPort（含 codebuddy-code）按 ctx.model 生成子进程 env');
  const acpAdapter = read('server/agents/adapters/acp.ts');
  ok(/agentSpawnEnv\(def\.descriptor\.id,\s*\{[\s\S]{0,160}\},\s*model\)/.test(acpAdapter), '4-9 acpSpawnSpec 把 model 交给 agentSpawnEnv');

  const chatMessages = read('src/components/ChatMessages.tsx');
  ok(/data-msg-model-channel=\{view\.isChannel \? '1' : '0'\}/.test(chatMessages) && /data-msg-channel-tag/.test(chatMessages), '4-10 消息头部渲染解码后的模型名与通道标记');
  ok(!/formatModelName/.test(chatMessages), '4-11 旧的「原样回退 modelId」formatModelName 已移除');
  const composerFooter = read('src/components/composer/ComposerFooter.tsx');
  ok(/parseModelRef\(selectedModel\)\.model/.test(composerFooter), '4-12 输入区模型按钮未命中清单时用解码裸名兜底');
  const chatPage = read('src/pages/ChatPage.tsx');
  const cmIdx = chatPage.indexOf('<ChatMessages');
  ok(cmIdx > 0 && chatPage.slice(cmIdx, cmIdx + 400).includes('configuredModels={configuredModels}'), '4-13 ChatPage 把 configuredModels 传给消息列表');

  const zh = fs.readFileSync(path.join(ROOT, 'src/i18n/zh.ts'), 'utf8');
  const en = fs.readFileSync(path.join(ROOT, 'src/i18n/en.ts'), 'utf8');
  ok(/'chat\.msg\.channelTag'/.test(zh) && /'chat\.msg\.channelTag'/.test(en), '4-14 zh/en 通道徽标文案键齐全');

  console.log(`\n汇总：${checks - failures.length}/${checks} 通过`);
  if (failures.length) {
    console.error('失败明细：\n' + failures.join('\n'));
    process.exit(1);
  }
  console.log('PASS verify:channel-model-scope');
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
