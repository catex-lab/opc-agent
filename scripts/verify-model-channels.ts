/**
 * 模型通道（API-KEY-CHANNEL-DESIGN-V2 第一期）离线闸门。
 *
 * 守八件事：
 *   1. 17 家分档表与定义表一致；协议筛选器（chat/anthropic/responses）与置灰原因正确；
 *   2. 输入校验：非法地址 / 控制字符 / 保留变量名必须明确拒绝，不静默纠正；
 *   3. Key 加密落盘：有密钥 → 信封且文件里没有明文 Key；无密钥 → 如实降级；
 *      旧明文 → 一次性迁移；已加密但解不开 → locked 且拒绝覆盖；
 *   4. 对外视图只有掩码；落库正文里的已存 Key 脱敏（db 输出侧）；
 *   5. **作用域即白名单**：未勾选的 Agent 进程里不出现 Key 与 base_url；
 *      工具 Key 同名宿主变量对未勾选 Agent 也要剔除；
 *   6. 前置断裂修复接线：凭据闸能看见应用内 Key、群聊 modelRoute 下发、
 *      Codex 启动参数注入、WorkBuddy endpoint 覆盖、sdk-accounts 加密；
 *   7. 模型清单（channelModelEntriesFor）与 savedBaseUrlFor 优先级；
 *   8. 界面与 i18n 锚点：设置分区顺序、组件无硬编码色值 / 无 24px 欠账、
 *      zh/en 键齐全且一致。
 *
 * 全离线：OPC_DATA_DIR 已指到临时目录，不碰真实 data/。
 * 运行：npx tsx scripts/verify-model-channels.ts
 */
import './lib/temp-data-dir.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { dataDirPath } from '../server/paths.js';
import {
  CHANNEL_AGENT_TARGETS,
  CHANNEL_PROTOCOLS,
  agentChannelEligibility,
  channelAppliesTo,
  channelEligibleAgents,
  channelTarget,
  effectiveScopeAgents,
  isChannelProtocol,
  protocolLabel,
  type ChannelProtocol,
} from '../shared/model-channel.js';
import { initCredentialCrypto, isEncryptedEnvelope } from '../server/credential-crypto.js';
import {
  __resetModelChannelCache,
  channelBaseUrlFor,
  channelEnvFor,
  channelModelEntriesFor,
  channelProvidesEnvName,
  channelStorageStatus,
  createChannel,
  createToolKey,
  deleteChannel,
  deleteToolKey,
  listModelChannels,
  normalizeChannelInput,
  normalizeToolKeyInput,
  rawChannelKeyOf,
  updateChannel,
  updateToolKey,
} from '../server/model-channels.js';
import {
  __resetCredentialCache,
  agentSdkEnv,
  agentSpawnEnv,
  clearCredential,
  credentialLookupEnv,
  credentialRefAvailable,
  getRawCredential,
  listCredentials,
  maskCredential,
  officialSdkEndpointFor,
  sanitizeChannelBaseUrlFromCredentials,
  saveCredential,
  savedBaseUrlFor,
  savedOfficialBaseUrlFor,
} from '../server/agent-credentials.js';
import { hasCredentialRef } from '../server/credential-ref.js';
import { codexBaseUrlConfigArgs, codexModelProviderConfigArgs } from '../server/codex-launch.js';
import { clearKnownSecrets, knownSecretCount, redactKnownSecrets } from '../server/secret-registry.js';
import { resolveSdkRuntime } from '../server/agents/sdkRuntime.js';
import { allAgentDefs, isRetiredAgentId } from '../server/agents/definitions.js';
import { createSdkAccount, sdkAccountsStorageStatus } from '../server/sdk-accounts.js';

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
    const message = (err as Error).message;
    if (!message.includes(needle)) {
      failures.push(`${label} —— 错误文案不含「${needle}」：${message}`);
    }
  }
}

const STORE_PATH = path.join(dataDirPath, 'model-channels.json');
const SDK_ACCOUNTS_PATH = path.join(dataDirPath, 'sdk-accounts.json');
const TEST_KEY_HEX = '0123456789abcdef'.repeat(4); // secret-scan:ignore 闸门固定夹具，不是真实密钥
const KEY_A = 'sk-channel-secret-A-1234567890'; // secret-scan:ignore 闸门固定夹具，不是真实 Key
const KEY_B = 'sk-channel-secret-B-9876543210'; // secret-scan:ignore 闸门固定夹具，不是真实 Key
const KEY_C = 'sk-claude-secret-C-1122334455'; // secret-scan:ignore 闸门固定夹具，不是真实 Key
const KEY_Q = 'sk-qwen-secret-Q-5566778899'; // secret-scan:ignore 闸门固定夹具，不是真实 Key
const KEY_X = 'sk-codex-secret-X-6677889900'; // secret-scan:ignore 闸门固定夹具，不是真实 Key
const KEY_G = 'sk-tool-gemini-1234567890'; // secret-scan:ignore 闸门固定夹具，不是真实 Key
const KEY_M = 'sk-tool-custom-9876543210'; // secret-scan:ignore 闸门固定夹具，不是真实 Key
const KEY_ALL = 'sk-all-scope-1234567890'; // secret-scan:ignore 闸门固定夹具，不是真实 Key
const KEY_SDK = 'sk-sdk-account-1234567890'; // secret-scan:ignore 闸门固定夹具，不是真实 Key

function resetAll() {
  __resetModelChannelCache();
  __resetCredentialCache();
  clearKnownSecrets();
}

function wipeStores() {
  for (const p of [STORE_PATH, `${STORE_PATH}.bak`, `${STORE_PATH}.tmp`, `${STORE_PATH}.enc.tmp`]) {
    try {
      fs.rmSync(p, { force: true });
    } catch {
      /* 忽略 */
    }
  }
  resetAll();
}

function chatChannel(overrides: Record<string, unknown> = {}) {
  return {
    name: '商汤通道',
    preset: 'sensenova',
    protocols: ['chat'],
    baseUrl: 'https://token.sensenova.cn/v1/',
    apiKey: KEY_A,
    models: ['sensenova-6.8-flash'],
    scope: { mode: 'selected', agents: ['workbuddy'] },
    ...overrides,
  };
}

// ══════════════════════════════════════════════════════════════════
// [1] 分档表契约：21 家、协议筛选、置灰原因
// ══════════════════════════════════════════════════════════════════
{
  const PHASE1 = ['workbuddy', 'codex', 'claude'];
  const PHASE2 = [
    'opencode', 'deveco', 'hermes', 'deepseek-harness', 'pi', 'antigravity', 'kimicli', 'grok', 'qwen',
    'copilot-cli', 'codebuddy-code', 'mimo-code', 'minimax-code',
  ];
  const PHASE0 = ['cursor', 'qoder', 'qoder-cn', 'zcode', 'devin-cli'];

  const ids = CHANNEL_AGENT_TARGETS.map(t => t.agentId);
  eq(ids.length, 21, '分档表：共 21 家');
  eq(new Set(ids).size, 21, '分档表：agentId 不重复');
  eq(
    ids,
    allAgentDefs().filter(d => !isRetiredAgentId(d.descriptor.id)).map(d => d.descriptor.id),
    '分档表：与定义表活跃 Agent 的顺序与集合一致'
  );

  for (const id of PHASE1) eq(channelTarget(id)?.phase, 1, `分档表：${id} 属第一期`);
  for (const id of PHASE2) eq(channelTarget(id)?.phase, 2, `分档表：${id} 属第二期（写配置）`);
  for (const id of PHASE0) eq(channelTarget(id)?.phase, 0, `分档表：${id} 属不能同步`);
  for (const id of PHASE1) ok(channelTarget(id)?.method !== 'write-file', `分档表：${id} 第一期不靠写配置`);
  for (const id of PHASE2) eq(channelTarget(id)?.method, 'write-file', `分档表：${id} 走写配置文件`);

  eq(channelEligibleAgents(['chat']), ['workbuddy'], '协议筛选：chat → WorkBuddy（Qwen Code 已转第二期写配置）');
  eq(channelEligibleAgents(['anthropic']), ['claude'], '协议筛选：anthropic → Claude Code');
  eq(channelEligibleAgents(['responses']), ['codex'], '协议筛选：responses → Codex');
  eq(
    channelEligibleAgents(['chat', 'anthropic']),
    ['workbuddy', 'claude'],
    '协议筛选：多协议取并集且按分档表顺序'
  );
  eq(channelEligibleAgents(['chat', 'anthropic', 'responses']), ['workbuddy', 'codex', 'claude'], '协议筛选：三种全选只放出 3 家');

  // 反向：不匹配必须置灰且写明原因，而不是悄悄可勾
  {
    const codex = channelTarget('codex')!;
    const e = agentChannelEligibility(codex, ['chat']);
    eq(e.selectable, false, '协议不匹配：Chat Completions 通道进不了新版 Codex');
    eq(e.reason, 'protocol-mismatch', '协议不匹配：原因码是 protocol-mismatch');

    const claude = channelTarget('claude')!;
    eq(agentChannelEligibility(claude, ['chat']).reason, 'protocol-mismatch', '协议不匹配：chat 通道进不了 Claude Code');
    eq(agentChannelEligibility(claude, ['anthropic']).selectable, true, '协议匹配：anthropic 可勾 Claude Code');
    eq(agentChannelEligibility(claude, ['anthropic']).scope, 'opc-only', '范围标注：Claude 仅 OPC 内');

    const wb = channelTarget('workbuddy')!;
    eq(agentChannelEligibility(wb, ['chat']).selectable, true, '协议匹配：chat 可勾 WorkBuddy');
    eq(agentChannelEligibility(wb, ['chat']).scope, 'opc-only', '范围标注：WorkBuddy 仅 OPC 内');
    eq(wb.note, 'unverified-env', '标注：WorkBuddy env 路官方口径未核实');

    const antigravity = channelTarget('antigravity')!;
    eq(agentChannelEligibility(antigravity, ['chat', 'anthropic', 'responses']).reason, 'gemini-only', 'Antigravity：只认 Gemini 格式');
    eq(agentChannelEligibility(antigravity, ['chat']).selectable, false, 'Antigravity：任何通用协议都不可勾');

    for (const id of ['opencode', 'deveco', 'hermes', 'deepseek-harness', 'pi', 'kimicli', 'grok', 'qwen', 'copilot-cli', 'codebuddy-code', 'mimo-code']) {
      eq(agentChannelEligibility(channelTarget(id)!, ['chat']).reason, 'write-file-phase2', `写配置类：${id} 第一期置灰写明第二期`);
    }
    eq(agentChannelEligibility(channelTarget('minimax-code')!, ['anthropic']).reason, 'write-file-phase2', '写配置类：minimax-code 对 anthropic 第一期置灰写明第二期');
    eq(agentChannelEligibility(channelTarget('minimax-code')!, ['chat'], 2).reason, 'protocol-mismatch', '协议筛选：minimax-code 只认 anthropic，chat 通道第二期报 protocol-mismatch');
    eq(agentChannelEligibility(channelTarget('minimax-code')!, ['anthropic'], 2).selectable, true, '协议匹配：anthropic 通道在第二期可勾 MiniMax Code');
    eq(agentChannelEligibility(channelTarget('copilot-cli')!, ['responses'], 2).selectable, true, '协议匹配：responses 通道在第二期可勾 Copilot CLI');
    eq(agentChannelEligibility(channelTarget('codebuddy-code')!, ['responses'], 2).reason, 'protocol-mismatch', '协议筛选：codebuddy-code 只认 chat，responses 通道第二期报 protocol-mismatch');
    eq(agentChannelEligibility(channelTarget('cursor')!, ['chat']).reason, 'no-byok', '不支持类：Cursor CLI 无 BYOK');
    eq(agentChannelEligibility(channelTarget('qoder')!, ['chat']).reason, 'own-wizard', '不支持类：Qoder 走自家向导');
    eq(agentChannelEligibility(channelTarget('qoder-cn')!, ['chat']).reason, 'own-wizard', '不支持类：Qoder CN 走自家向导');
    eq(agentChannelEligibility(channelTarget('zcode')!, ['chat']).reason, 'no-channel', '不支持类：ZCode 无通道');
    eq(agentChannelEligibility(channelTarget('devin-cli')!, ['chat']).reason, 'managed-models', '不支持类：Devin CLI 托管模型');
  }

  eq(protocolLabel('chat'), 'Chat Completions', '协议标签：chat');
  eq(protocolLabel('anthropic'), 'Anthropic', '协议标签：anthropic');
  eq(protocolLabel('responses'), 'Responses', '协议标签：responses');
  eq(CHANNEL_PROTOCOLS, ['chat', 'anthropic', 'responses'], '协议常量：三项且顺序固定');
  ok(isChannelProtocol('chat') && !isChannelProtocol('gemini'), '协议校验：非法协议被拒');

  // 作用域：selected 与可勾集合取交集；all 只放当前协议可勾的
  eq(
    effectiveScopeAgents(['chat'], { mode: 'selected', agents: ['workbuddy', 'qwen', 'claude', 'grok'] }),
    ['workbuddy'],
    '作用域：selected 只保留协议可勾的（多勾的 qwen/claude/grok 被滤掉）'
  );
  eq(
    effectiveScopeAgents(['chat'], { mode: 'all' }),
    ['workbuddy'],
    '作用域：all 第一期只放 WorkBuddy，不放写配置类'
  );
  eq(effectiveScopeAgents(['anthropic'], { mode: 'all' }), ['claude'], '作用域：all + anthropic 只放 Claude');
  eq(effectiveScopeAgents(['chat'], { mode: 'selected', agents: [] }), [], '作用域：默认空选 = 谁都不给');
  eq(
    channelAppliesTo({ protocols: ['chat'], scope: { mode: 'selected', agents: ['workbuddy'] } }, 'qwen'),
    false,
    '作用域：同协议未勾选的 Qwen 不生效'
  );
}

// ══════════════════════════════════════════════════════════════════
// [2] 输入校验
// ══════════════════════════════════════════════════════════════════
{
  const good = normalizeChannelInput(chatChannel());
  ok(good.ok, '校验：合法通道通过');
  if (good.ok) {
    eq(good.value.baseUrl, 'https://token.sensenova.cn/v1', '校验：地址尾斜杠归一化');
    eq(good.value.protocols, ['chat'], '校验：协议数组保留');
  }
  const multi = normalizeChannelInput(chatChannel({ protocols: ['responses', 'chat', 'chat'] }));
  ok(multi.ok && JSON.stringify(multi.value.protocols) === JSON.stringify(['chat', 'responses']), '校验：协议去重并按契约顺序排列');

  const bad: Array<[string, unknown, string]> = [
    ['空名称', chatChannel({ name: '  ' }), '名称不合法'],
    ['协议为空', chatChannel({ protocols: [] }), '协议至少选一个'],
    ['非法协议', chatChannel({ protocols: ['gemini'] }), '协议至少选一个'],
    ['地址为空', chatChannel({ baseUrl: '' }), '缺少接口地址'],
    ['地址非法', chatChannel({ baseUrl: 'not-a-url' }), '接口地址'],
    ['地址带引号（命令行注入面）', chatChannel({ baseUrl: 'https://x.example.com/v1" ; rm -rf /' }), '接口地址'],
    ['Key 含控制字符', chatChannel({ apiKey: 'sk-abc\nINJECT=1' }), 'API Key 不合法'], // secret-scan:ignore 闸门固定夹具，不是真实 Key
    ['模型不是数组', chatChannel({ models: 'm' }), '模型列表必须是数组'],
    ['模型名过长', chatChannel({ models: ['m'.repeat(201)] }), '模型名不合法'],
    ['模型超过 100 个', chatChannel({ models: Array.from({ length: 101 }, (_, i) => `m-${i}`) }), '模型数量过多'],
  ];
  for (const [label, input, needle] of bad) {
    const r = normalizeChannelInput(input);
    ok(!r.ok, `校验：${label}被拒`);
    if (!r.ok) ok(r.error.includes(needle), `校验：${label}错误文案含「${needle}」`, r.error);
  }

  const tkGood = normalizeToolKeyInput({
    name: 'Gemini 生图', envName: 'GEMINI_API_KEY', apiKey: KEY_G,
    scope: { mode: 'selected', agents: ['qwen'] },
  });
  ok(tkGood.ok, '校验：合法工具 Key 通过');

  const tkBad: Array<[string, unknown, string]> = [
    ['变量名以数字开头', { name: 'x', envName: '1BAD' }, '变量名不合法'],
    ['变量名含连字符', { name: 'x', envName: 'BAD-NAME' }, '变量名不合法'],
    ['保留变量名 PATH', { name: 'x', envName: 'PATH' }, '为本应用保留'],
    ['保留变量名 OPC_LOCAL_TOKEN', { name: 'x', envName: 'OPC_LOCAL_TOKEN' }, '为本应用保留'],
    ['OPC_ 前缀', { name: 'x', envName: 'OPC_ANYTHING' }, '为本应用保留'],
    ['空名称', { name: '', envName: 'FOO_KEY' }, '名称不合法'],
  ];
  for (const [label, input, needle] of tkBad) {
    const r = normalizeToolKeyInput(input);
    ok(!r.ok, `工具 Key 校验：${label}被拒`);
    if (!r.ok) ok(r.error.includes(needle), `工具 Key 校验：${label}错误文案含「${needle}」`, r.error);
  }
}

// ══════════════════════════════════════════════════════════════════
// [3] 加密落盘 / 降级 / 迁移 / locked
// ══════════════════════════════════════════════════════════════════
{
  initCredentialCrypto({ key: TEST_KEY_HEX, backend: 'test' });
  wipeStores();

  const created = createChannel(chatChannel());
  ok(fs.existsSync(STORE_PATH), '落盘：通道文件已写入临时 data 目录');
  const disk = fs.readFileSync(STORE_PATH, 'utf8');
  ok(!disk.includes(KEY_A), '落盘：文件里没有明文 Key');
  ok(isEncryptedEnvelope(JSON.parse(disk)), '落盘：有密钥时写的是加密信封');
  eq(channelStorageStatus().mode, 'encrypted', '落盘：存储状态如实标注 encrypted');
  eq(created.maskedKey, maskCredential(KEY_A), '视图：掩码走全应用唯一口径');
  ok(!JSON.stringify(created).includes(KEY_A), '视图：响应里不出现明文 Key');
  ok(!JSON.stringify(listModelChannels()).includes(KEY_A), '视图：列表里不出现明文 Key');
  eq(rawChannelKeyOf(created.id), KEY_A, '服务端内部：探测用的明文出口能取到 Key');
  eq(created.effectiveAgents, ['workbuddy'], '视图：生效 Agent 只含勾选的 WorkBuddy');

  // 编辑：留空 Key 保持原 Key；给新 Key 才替换
  const kept = updateChannel(created.id, chatChannel({ apiKey: '', name: '改名后' }));
  eq(kept?.name, '改名后', '编辑：名称可改');
  eq(rawChannelKeyOf(created.id), KEY_A, '编辑：留空 Key 保持原 Key（不清空）');
  updateChannel(created.id, chatChannel({ apiKey: KEY_B }));
  eq(rawChannelKeyOf(created.id), KEY_B, '编辑：填了新 Key 就替换');
  eq(updateChannel('ch-not-exist', chatChannel()) , null, '编辑：不存在的 id 返回 null');

  // 同步状态逐家给出：勾选的 WorkBuddy 是 synced，其余未勾选不出现
  const list = listModelChannels();
  const sync = list.channels[0].sync;
  eq(sync.map(s => s.agentId), ['workbuddy'], '同步状态：只列生效/被勾选的 Agent');
  eq(sync[0].status, 'synced', '同步状态：WorkBuddy 为 synced');
  eq(sync[0].via, 'inject', '同步状态：via 为 inject');
  eq(sync[0].note, 'unverified-env', '同步状态：带官方口径未核实标注');
  ok(JSON.stringify(sync[0].env) === JSON.stringify(['CODEBUDDY_API_KEY', 'CODEBUDDY_BASE_URL']), '同步状态：列出注入变量名（只有名字）');

  // 被勾选但协议不匹配的：如实写 unsupported + 原因，不假装成功
  const mixed = createChannel(chatChannel({
    name: '多协议通道', protocols: ['chat'], scope: { mode: 'selected', agents: ['workbuddy', 'claude'] },
  }));
  const mixedSync = listModelChannels().channels.find(c => c.id === mixed.id)!.sync;
  eq(mixedSync.length, 2, '同步状态：被勾选但不可同步的也列出来');
  const claudeEntry = mixedSync.find(s => s.agentId === 'claude')!;
  eq(claudeEntry.status, 'unsupported', '同步状态：协议不匹配的 Claude 标 unsupported');
  eq(claudeEntry.reason, 'protocol-mismatch', '同步状态：原因码 protocol-mismatch');
  eq(mixed.effectiveAgents, ['workbuddy'], '生效 Agent 不含被滤掉的 Claude');

  // 降级：拿不到主密钥时如实写明文，不假装加密
  initCredentialCrypto({ reason: 'test-no-key' });
  wipeStores();
  const degraded = createChannel(chatChannel());
  eq(channelStorageStatus().mode, 'plaintext-degraded', '降级：无密钥时如实标注 plaintext-degraded');
  ok(fs.readFileSync(STORE_PATH, 'utf8').includes(KEY_A), '降级：明文文件里确实有 Key（不伪造加密）');
  ok(degraded.hasKey, '降级：功能仍可用');

  // 迁移：下次有密钥时读旧明文 → 加密覆盖且保留数据
  initCredentialCrypto({ key: TEST_KEY_HEX, backend: 'test' });
  __resetModelChannelCache();
  const migrated = listModelChannels();
  eq(migrated.storage.mode, 'encrypted', '迁移：读到明文后迁移为加密态');
  eq(migrated.channels.length, 1, '迁移：数据没有丢');
  const migratedDisk = fs.readFileSync(STORE_PATH, 'utf8');
  ok(isEncryptedEnvelope(JSON.parse(migratedDisk)), '迁移：磁盘已变成加密信封');
  ok(!migratedDisk.includes(KEY_A), '迁移：迁移后磁盘没有明文 Key');
  ok(!fs.existsSync(`${STORE_PATH}.bak`), '迁移：成功后清掉 .bak');

  // locked：已加密但当前解不开 → 读不到也拒绝覆盖
  initCredentialCrypto({ reason: 'test-no-key' });
  __resetModelChannelCache();
  const locked = listModelChannels();
  eq(locked.storage.mode, 'locked', 'locked：解不开时如实标注 locked');
  eq(locked.channels.length, 0, 'locked：不把密文当空数据返回半截');
  throwsWithError(() => createChannel(chatChannel()), '拒绝覆盖', 'locked：拒绝写入以免覆盖丢数据');

  initCredentialCrypto({ key: TEST_KEY_HEX, backend: 'test' });
  __resetModelChannelCache();
  eq(listModelChannels().channels.length, 1, '恢复密钥后：通道原样可读');
}

// ══════════════════════════════════════════════════════════════════
// [4] 输出侧脱敏（登记表 + 落库正文）
// ══════════════════════════════════════════════════════════════════
{
  initCredentialCrypto({ key: TEST_KEY_HEX, backend: 'test' });
  wipeStores();
  const ch = createChannel(chatChannel({ apiKey: KEY_A }));
  ok(knownSecretCount() >= 1, '脱敏：通道 Key 已登记进已知密钥表');
  const text = `模型返回：你的 key 是 ${KEY_A}，请收好`;
  const redacted = redactKnownSecrets(text);
  ok(!redacted.includes(KEY_A), '脱敏：正文里的明文 Key 被替换');
  ok(redacted.includes(maskCredential(KEY_A)), '脱敏：替换成同一口径掩码');
  eq(redactKnownSecrets('普通正文没有密钥'), '普通正文没有密钥', '脱敏：无密钥正文原样返回（不误伤）');

  // 落库：createMessage / updateMessage / createMessages 三处都脱敏
  const db = await import('../server/db.js');
  const now = new Date().toISOString();
  db.createSession({
    id: 's-channel-redact', title: 'redact', model: 'm', agent_id: null, sdk_session_id: null,
    kind: 'direct', agent_ids: null, orchestration: null, cwd: null,
    reasoning_effort: null, scenario_id: null, system_prompt: null,
    permission_mode: null, pinned: 0,
    created_at: now, updated_at: now,
  } as never);
  const msg = db.createMessage({
    id: 'm-redact-1', session_id: 's-channel-redact', role: 'assistant',
    content: `工具输出里带了 ${KEY_A}`, model: null, author_agent_id: null,
    created_at: now, tool_calls: `{"key":"${KEY_A}"}`, blocks: `[{"text":"${KEY_A}"}]`,
  } as never);
  ok(!msg.content.includes(KEY_A), '落库：createMessage 正文已脱敏');
  ok(!String(msg.tool_calls).includes(KEY_A), '落库：createMessage tool_calls 已脱敏');
  ok(!String(msg.blocks).includes(KEY_A), '落库：createMessage blocks 已脱敏');
  const stored = db.getMessage('m-redact-1')!;
  ok(!stored.content.includes(KEY_A) && stored.content.includes(maskCredential(KEY_A)), '落库：读回的正文是掩码');
  db.updateMessage('m-redact-1', { content: `补一句 ${KEY_A}` });
  ok(!db.getMessage('m-redact-1')!.content.includes(KEY_A), '落库：updateMessage 正文已脱敏');
  db.createMessages([{
    id: 'm-redact-2', session_id: 's-channel-redact', role: 'assistant',
    content: `批量里也有 ${KEY_A}`, model: null, author_agent_id: null, created_at: now,
  } as never]);
  ok(!db.getMessage('m-redact-2')!.content.includes(KEY_A), '落库：createMessages 批量也脱敏');

  // 反向探针：脱敏登记表清空后同一文本不会被替换（证明上面不是恒绿）
  clearKnownSecrets();
  ok(redactKnownSecrets(text).includes(KEY_A), '反向探针：清空登记表后同一文本不再被替换');
  deleteChannel(ch.id);
}

// ══════════════════════════════════════════════════════════════════
// [5] 作用域即白名单（注入到进程 env）
// ══════════════════════════════════════════════════════════════════
{
  initCredentialCrypto({ key: TEST_KEY_HEX, backend: 'test' });
  wipeStores();

  // 宿主里故意放同名变量，验证「未勾选 Agent 也拿不到宿主同名变量」
  process.env.CODEBUDDY_API_KEY = 'host-codebuddy-1234567890';
  process.env.ANTHROPIC_API_KEY = 'host-anthropic-1234567890';
  process.env.ANTHROPIC_AUTH_TOKEN = 'host-anthropic-token-1234567890';
  process.env.OPENAI_API_KEY = 'host-openai-1234567890';
  process.env.MY_TOOL_KEY = 'host-tool-leak-1234567890';

  const wbCh = createChannel(chatChannel({
    name: 'WorkBuddy 通道', apiKey: KEY_A, baseUrl: 'https://wb-channel.example.com/v1',
    models: ['wb-model-1'], scope: { mode: 'selected', agents: ['workbuddy'] },
  }));

  eq(channelEnvFor('workbuddy'), {
    CODEBUDDY_API_KEY: KEY_A,
    CODEBUDDY_BASE_URL: 'https://wb-channel.example.com/v1',
  }, '注入：勾选的 WorkBuddy 拿到 Key + base_url');
  eq(channelEnvFor('qwen'), {}, '白名单：同协议但未勾选的 Qwen 拿不到通道变量');
  eq(channelEnvFor('claude'), {}, '白名单：协议不匹配的 Claude 拿不到');
  eq(channelEnvFor('grok'), {}, '白名单：不支持类的 Grok 拿不到');
  eq(channelBaseUrlFor('workbuddy'), 'https://wb-channel.example.com/v1', '注入：通道 base_url 可查');
  eq(channelBaseUrlFor('qwen'), '', '白名单：未勾选者查不到 base_url');

  const wbEnv = agentSpawnEnv('workbuddy');
  eq(wbEnv.CODEBUDDY_API_KEY, KEY_A, '子进程 env：WorkBuddy 拿到通道 Key（覆盖宿主同名）');
  eq(wbEnv.CODEBUDDY_BASE_URL, 'https://wb-channel.example.com/v1', '子进程 env：WorkBuddy 拿到通道 base_url');
  ok(agentSpawnEnv('qwen').CODEBUDDY_API_KEY === undefined, '子进程 env：未勾选的 Qwen 里不出现 CODEBUDDY_API_KEY（连宿主同名也剔除）');
  ok(agentSpawnEnv('claude').CODEBUDDY_API_KEY === undefined, '子进程 env：Claude 里不出现 CODEBUDDY_API_KEY');
  ok(agentSpawnEnv('claude').CODEBUDDY_BASE_URL === undefined, '子进程 env：Claude 里不出现 CODEBUDDY_BASE_URL');
  ok(agentSdkEnv('qwen').CODEBUDDY_API_KEY === undefined, 'SDK 覆盖层：未勾选的 Qwen 也被抹掉 CODEBUDDY_API_KEY');
  ok(agentSdkEnv('workbuddy').CODEBUDDY_API_KEY === KEY_A, 'SDK 覆盖层：WorkBuddy 拿到通道 Key');

  // Qwen Code 已转第二期写配置（~/.qwen/settings.json 受管 providers 段）：
  // 原第一期 OPENAI_* 三件套注入契约实测不成立（该构建忽略 OPENAI_* env），
  // 现在通道对 Qwen 不注入任何变量，写文件路另走授权确认（见写配置闸门）。
  const qwenCh = createChannel(chatChannel({
    name: 'Qwen 通道', apiKey: KEY_Q, baseUrl: 'https://qwen-channel.example.com/v1',
    models: ['qwen-max', 'qwen-plus'], scope: { mode: 'selected', agents: ['qwen'] },
  }));
  eq(channelEnvFor('qwen'), {}, '写配置转档：Qwen Code 不再拿 OPENAI_* 注入三件套');
  eq(agentSpawnEnv('qwen').OPENAI_MODEL, undefined, '子进程 env：Qwen 不再拿 OPENAI_MODEL');
  ok(agentSpawnEnv('claude').OPENAI_API_KEY === undefined, '子进程 env：Claude 里不出现 OPENAI_API_KEY（宿主同名被剔除）');
  ok(agentSpawnEnv('codex').OPENAI_API_KEY !== KEY_Q, '白名单：未勾选的 Codex 不会拿到 Qwen 通道的 Key');
  eq(agentSpawnEnv('codex').OPENAI_API_KEY, 'host-openai-1234567890', '透传：Codex 仍能读到自己宿主声明的 OPENAI_API_KEY（不误伤）');

  // Claude Code（anthropic 通道）
  const claudeCh = createChannel(chatChannel({
    name: 'Claude 通道', protocols: ['anthropic'], apiKey: KEY_C,
    baseUrl: 'https://claude-channel.example.com', models: ['claude-sonnet-4-5'],
    scope: { mode: 'selected', agents: ['claude'] },
  }));
  eq(channelEnvFor('claude'), {
    ANTHROPIC_API_KEY: KEY_C,
    ANTHROPIC_AUTH_TOKEN: KEY_C,
    ANTHROPIC_BASE_URL: 'https://claude-channel.example.com',
  }, '注入：Claude Code 拿到 Key / AUTH_TOKEN / base_url');
  const claudeEnv = agentSpawnEnv('claude');
  eq(claudeEnv.ANTHROPIC_API_KEY, KEY_C, '子进程 env：Claude 拿到通道 Key（覆盖宿主同名）');
  eq(claudeEnv.ANTHROPIC_BASE_URL, 'https://claude-channel.example.com', '子进程 env：Claude 拿到通道 base_url');
  ok(agentSpawnEnv('grok').ANTHROPIC_API_KEY === undefined, '子进程 env：Grok 里不出现 ANTHROPIC_API_KEY');
  ok(agentSpawnEnv('grok').ANTHROPIC_BASE_URL === undefined, '子进程 env：Grok 里不出现 ANTHROPIC_BASE_URL');

  // Codex（responses 通道 → 启动参数注入，不走 OPENAI_BASE_URL）
  const codexCh = createChannel(chatChannel({
    name: 'Codex 通道', protocols: ['responses'], apiKey: KEY_X,
    baseUrl: 'https://codex-channel.example.com/v1', models: ['gpt-5-codex'],
    scope: { mode: 'selected', agents: ['codex'] },
  }));
  eq(channelEnvFor('codex'), {
    OPENAI_API_KEY: KEY_X,
    OPENAI_BASE_URL: 'https://codex-channel.example.com/v1',
  }, '注入：Codex 拿到 Key 与 base_url 变量');
  eq(agentSpawnEnv('codex').OPENAI_API_KEY, KEY_X, '子进程 env：Codex 拿到通道 Key');
  eq(savedBaseUrlFor('codex'), 'https://codex-channel.example.com/v1', 'savedBaseUrlFor：Codex 通道地址优先');
  eq(
    codexBaseUrlConfigArgs(savedBaseUrlFor('codex')),
    ['-c', 'openai_base_url="https://codex-channel.example.com/v1"'],
    'Codex 地址注入：生成 -c openai_base_url 启动参数'
  );

  // 工具 Key：作用域内注入同名环境变量，未勾选者连宿主同名都拿不到
  const tk = createToolKey({
    name: 'Gemini 生图', envName: 'GEMINI_API_KEY', apiKey: KEY_G,
    scope: { mode: 'selected', agents: ['qwen'] },
  });
  const tkCustom = createToolKey({
    name: '自定义工具', envName: 'MY_TOOL_KEY', apiKey: KEY_M,
    scope: { mode: 'selected', agents: ['qwen'] },
  });
  eq(channelEnvFor('qwen').GEMINI_API_KEY, KEY_G, '工具 Key：勾选的 Qwen 拿到 GEMINI_API_KEY');
  ok(channelEnvFor('workbuddy').GEMINI_API_KEY === undefined, '工具 Key：未勾选的 WorkBuddy 拿不到 GEMINI_API_KEY');
  eq(agentSpawnEnv('qwen').GEMINI_API_KEY, KEY_G, '子进程 env：Qwen 拿到工具 Key');
  ok(agentSpawnEnv('claude').GEMINI_API_KEY === undefined, '子进程 env：Claude 里不出现工具 Key（宿主同名被剔除）');
  eq(agentSpawnEnv('qwen').MY_TOOL_KEY, KEY_M, '工具 Key：动态变量名在勾选的 Qwen 里生效');
  ok(agentSpawnEnv('claude').MY_TOOL_KEY === undefined, '工具 Key：动态变量名对未勾选的 Claude 也被剔除（宿主同名不漏）');
  ok(agentSpawnEnv('workbuddy').MY_TOOL_KEY === undefined, '工具 Key：动态变量名对未勾选的 WorkBuddy 也被剔除');

  throwsWithError(() => createToolKey({
    name: '重复', envName: 'GEMINI_API_KEY', apiKey: 'sk-dup-1234567890',
    scope: { mode: 'selected', agents: [] },
  }), '已被另一条工具 Key 占用', '工具 Key：同名变量名不许重复');
  const tkUpdated = updateToolKey(tk.id, {
    name: 'Gemini 生图（改）', envName: 'GEMINI_API_KEY', apiKey: '',
    scope: { mode: 'selected', agents: ['qwen'] },
  });
  eq(tkUpdated?.name, 'Gemini 生图（改）', '工具 Key：可改名');
  eq(channelEnvFor('qwen').GEMINI_API_KEY, KEY_G, '工具 Key：留空 Key 保持原值');
  eq(deleteToolKey(tkCustom.id), true, '工具 Key：可删除');
  ok(channelEnvFor('qwen').MY_TOOL_KEY === undefined, '工具 Key：删除后不再注入');
  eq(deleteToolKey(tkCustom.id), false, '工具 Key：重复删除幂等');

  // scope=all：只对协议可勾的 Agent 生效，写配置/不支持类仍不生效
  const allCh = createChannel(chatChannel({
    name: '全员 chat 通道', apiKey: KEY_ALL,
    baseUrl: 'https://all-channel.example.com/v1', models: ['all-model'],
    scope: { mode: 'all' },
  }));
  // 第二期写配置已开放：scope=all 的「生效 Agent」按当前阶段（2）计算，
  // 注入仍只给原来的两家（见下面 channelEnvFor 断言），写文件路另走授权确认。
  eq(
    allCh.effectiveAgents,
    [
      'workbuddy', 'opencode', 'deveco', 'hermes', 'deepseek-harness', 'pi', 'kimicli', 'qwen', 'grok',
      'copilot-cli', 'codebuddy-code', 'mimo-code',
    ],
    '作用域 all：当前阶段放出所有协议匹配的 Agent（含写配置类；minimax-code 只认 anthropic 故不在 chat 里）'
  );
  eq(channelEnvFor('workbuddy').CODEBUDDY_API_KEY, KEY_ALL, '作用域 all：WorkBuddy 生效（后保存的通道优先）');
  ok(channelEnvFor('qwen').OPENAI_API_KEY === undefined, '作用域 all：Qwen 转写配置后不再注入 OPENAI_*');
  ok(Object.keys(channelEnvFor('opencode')).length === 0, '作用域 all：写配置类 OpenCode 不注入 env');
  ok(channelEnvFor('claude').OPENAI_API_KEY === undefined, '作用域 all：协议不匹配的 Claude 不会拿到这条 chat 通道');

  // 模型清单：注入类按作用域下发；写配置类必须真实写过配置才下发（防假控件）
  eq(channelModelEntriesFor('opencode'), [], '模型清单：写配置类未写不下发');
  eq(channelModelEntriesFor('qwen'), [], '模型清单：Qwen 未写配置不下发（转档后同样走写配置门槛）');

  // 凭据闸：应用内通道 / 工具 Key 都算「有凭据」
  ok(channelProvidesEnvName('GEMINI_API_KEY'), '凭据闸：工具 Key 变量名可查');
  ok(channelProvidesEnvName('CODEBUDDY_API_KEY'), '凭据闸：通道 Key 变量名可查');
  ok(!channelProvidesEnvName('NEVER_SET_KEY'), '凭据闸：没配过的变量名返回 false');
  ok(hasCredentialRef('GEMINI_API_KEY'), '凭据闸：hasCredentialRef 能看见工具 Key（不再只看 process.env）');
  ok(hasCredentialRef('ANTHROPIC_API_KEY'), '凭据闸：hasCredentialRef 能看见通道 Key');
  ok(!hasCredentialRef('UNSET_CHANNEL_REF'), '凭据闸：没配过的引用仍为 false');
  ok(!hasCredentialRef('bad name'), '凭据闸：非法引用名直接 false');
  ok(credentialRefAvailable('CODEBUDDY_API_KEY'), '凭据闸：credentialRefAvailable 同步可见');

  deleteChannel(wbCh.id);
  deleteChannel(qwenCh.id);
  deleteChannel(claudeCh.id);
  deleteChannel(codexCh.id);
  deleteChannel(allCh.id);
  deleteToolKey(tk.id);
  delete process.env.CODEBUDDY_API_KEY;
  delete process.env.ANTHROPIC_API_KEY;
  delete process.env.ANTHROPIC_AUTH_TOKEN;
  delete process.env.OPENAI_API_KEY;
  delete process.env.MY_TOOL_KEY;
  ok(listModelChannels().channels.length === 0, '删除：通道清空');
}

// ══════════════════════════════════════════════════════════════════
// [6] 前置断裂修复：凭据闸 / 群聊路由 / WorkBuddy 地址 / SDK 多账号
// ══════════════════════════════════════════════════════════════════
{
  initCredentialCrypto({ key: TEST_KEY_HEX, backend: 'test' });
  wipeStores();
  delete process.env.CODEBUDDY_API_KEY;

  // ① 凭据闸查得到「设置页存的 Key」（不写 process.env）
  ok(!hasCredentialRef('CODEBUDDY_API_KEY'), '凭据闸：清空后先是 false（前置条件）');
  saveCredential('workbuddy', { key: 'wb-saved-key-1234567890' });
  ok(!process.env.CODEBUDDY_API_KEY, '前置断裂①：保存凭据后仍不写进 process.env');
  ok(hasCredentialRef('CODEBUDDY_API_KEY'), '前置断裂①：凭据闸查得到设置页保存的 Key');
  eq(credentialLookupEnv('workbuddy').CODEBUDDY_API_KEY, 'wb-saved-key-1234567890', '只读视图：能读到已存 Key');
  clearCredential('workbuddy');
  ok(!hasCredentialRef('CODEBUDDY_API_KEY'), '凭据闸：清除后回到 false');

  // ④ WorkBuddy 地址注入：savedBaseUrlFor 通道优先，其次登录配置 baseUrl
  saveCredential('workbuddy', { key: 'wb-saved-key-1234567890', baseUrl: 'https://wb-saved.example.com/' });
  eq(savedBaseUrlFor('workbuddy'), 'https://wb-saved.example.com/', 'WorkBuddy 地址：登录配置里存的 baseUrl 被读出来');
  const wbCh = createChannel(chatChannel({
    name: 'WorkBuddy 通道', apiKey: KEY_A, baseUrl: 'https://wb-channel.example.com/v1',
    models: ['wb-model'], scope: { mode: 'selected', agents: ['workbuddy'] },
  }));
  eq(savedBaseUrlFor('workbuddy'), 'https://wb-channel.example.com/v1', 'WorkBuddy 地址：模型通道地址优先于登录配置');
  // 12-29 真机根因：登录配置里误存通道地址时，官方登录/自带模型绝不能把它当 endpoint 传给 SDK
  eq(savedOfficialBaseUrlFor('workbuddy'), 'https://wb-saved.example.com/', '官方登录地址：非通道 baseUrl 保留');
  eq(officialSdkEndpointFor('workbuddy', 'wb-model'), 'https://wb-channel.example.com/v1', '通道模型：SDK endpoint 用通道地址');
  eq(officialSdkEndpointFor('workbuddy', 'hy4flash-free'), 'https://wb-saved.example.com/', '自带模型：SDK endpoint 回落官方登录地址');
  saveCredential('workbuddy', { key: 'wb-saved-key-1234567890', baseUrl: 'https://wb-channel.example.com/v1' });
  ok(savedOfficialBaseUrlFor('workbuddy') === '', '误存通道地址被官方登录地址拒绝（反向探针）');
  ok(officialSdkEndpointFor('workbuddy', 'hy4flash-free') === '', '自带模型不会把误存通道地址注入 SDK endpoint');
  ok(sanitizeChannelBaseUrlFromCredentials('workbuddy'), '启动自愈清掉登录配置里误存的通道 baseUrl');
  eq(getRawCredential('workbuddy').baseUrl, '', '自愈后 baseUrl 为空');
  eq(getRawCredential('workbuddy').key, 'wb-saved-key-1234567890', '自愈保留用户 API Key');
  saveCredential('workbuddy', { key: 'wb-saved-key-1234567890', baseUrl: 'https://wb-saved.example.com/' });
  const runtime = resolveSdkRuntime(
    { environment: 'internal', endpoint: 'https://www.workbuddy.cn', configDir: '~/.workbuddy' },
    { endpointOverride: savedBaseUrlFor('workbuddy') }
  );
  eq(runtime.endpoint, 'https://wb-channel.example.com/v1', '前置断裂④：resolveSdkRuntime 的 endpoint 被运行期覆盖');
  const plain = resolveSdkRuntime({ environment: 'internal', endpoint: 'https://www.workbuddy.cn' });
  eq(plain.endpoint, 'https://www.workbuddy.cn', '反向探针：不传覆盖时仍用定义表静态 endpoint');
  clearCredential('workbuddy');
  deleteChannel(wbCh.id);

  // ③ Codex 地址注入纯函数边界
  eq(codexBaseUrlConfigArgs(''), [], 'Codex 参数：空地址不发参数');
  eq(codexBaseUrlConfigArgs('   '), [], 'Codex 参数：空白地址不发参数');
  eq(codexBaseUrlConfigArgs('ftp://x.example.com'), [], 'Codex 参数：非 http(s) 不发参数');
  eq(codexBaseUrlConfigArgs('https://x.example.com/v1" ; echo pwn'), [], 'Codex 参数：含引号/空格拒绝注入');
  eq(codexBaseUrlConfigArgs('https://x.example.com/v1\nopenai_api_key=leak'), [], 'Codex 参数：含换行拒绝注入');
  eq(codexBaseUrlConfigArgs('https://x.example.com/v1///'), ['-c', 'openai_base_url="https://x.example.com/v1"'], 'Codex 参数：尾斜杠归一化');
  // ③b Codex provider 注入（通道配置只写 provider 表，provider 由启动参数按本轮模型指定）
  eq(codexModelProviderConfigArgs('opc-ch-abc123'), ['-c', 'model_provider="opc-ch-abc123"'], 'Codex provider 参数：生成 -c model_provider');
  eq(codexModelProviderConfigArgs(''), [], 'Codex provider 参数：空值不发参数');
  eq(codexModelProviderConfigArgs('   '), [], 'Codex provider 参数：空白不发参数');
  eq(codexModelProviderConfigArgs('opc-ch-x"; echo pwn'), [], 'Codex provider 参数：含引号/空格拒绝注入');
  eq(codexModelProviderConfigArgs('opc-ch-x\nmodel=leak'), [], 'Codex provider 参数：含换行拒绝注入');

  // SDK 多账号存储也加密（sdk-accounts.json 不再明文）
  const acc = createSdkAccount('codex', {
    label: '通道测试', mode: 'apikey', apiKey: KEY_SDK, baseUrl: 'https://sdk-gw.example.com',
  });
  ok(fs.existsSync(SDK_ACCOUNTS_PATH), 'SDK 多账号：文件已写入');
  const sdkDisk = fs.readFileSync(SDK_ACCOUNTS_PATH, 'utf8');
  ok(isEncryptedEnvelope(JSON.parse(sdkDisk)), 'SDK 多账号：有密钥时写加密信封');
  ok(!sdkDisk.includes(KEY_SDK), 'SDK 多账号：磁盘没有明文 Key');
  eq(sdkAccountsStorageStatus().encrypted, true, 'SDK 多账号：状态标注 encrypted');
  ok(!JSON.stringify(acc).includes(KEY_SDK), 'SDK 多账号：返回视图不含明文');
}

// ══════════════════════════════════════════════════════════════════
// [7] 静态接线（防「模块写好没人挂」）
// ══════════════════════════════════════════════════════════════════
{
  const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
  const indexSrc = read('server/index.ts');
  const routeSrc = read('server/routes/model-channels.ts');
  const turnSrc = read('server/turn-runner.ts');
  const sdkAdapterSrc = read('server/agents/adapters/sdk.ts');
  const sdkPortSrc = read('server/engine/ports/sdk.ts');
  const loginFlowSrc = read('server/agents/loginFlow.ts');
  const codexAppSrc = read('server/engine/ports/codex-appserver.ts');
  const codexSdkSrc = read('server/agents/adapters/codex-sdk.ts');
  const dbSrc = read('server/db.ts');
  const sdkAccountsSrc = read('server/sdk-accounts.ts');
  const customAgentsSrc = read('server/routes/custom-agents.ts');

  ok(indexSrc.includes('registerModelChannelRoutes(app)'), '接线：index.ts 注册了模型通道路由');
  for (const sig of [
    "app.get('/api/model-channels'",
    "app.post('/api/model-channels'",
    "app.put('/api/model-channels/:id'",
    "app.delete('/api/model-channels/:id'",
    "app.post('/api/model-channels/test'",
    "app.post('/api/model-channels/models'",
    "app.post('/api/model-channels/tool-keys'",
    "app.put('/api/model-channels/tool-keys/:id'",
    "app.delete('/api/model-channels/tool-keys/:id'",
  ]) {
    ok(routeSrc.includes(sig), `接线：路由 ${sig} 存在`);
  }
  ok(routeSrc.includes('rawChannelKeyOf') && routeSrc.includes('listModelChannels'), '接线：路由走存储层视图，不自己拼掩码/落盘');
  // 响应体里不许出现 apiKey 字段（路由内部探测拿明文不算响应）
  const responseSegments = routeSrc.split('res.json(').slice(1);
  ok(responseSegments.length > 0 && responseSegments.every(seg => !seg.slice(0, 260).includes('apiKey')),
    '安全：任何 res.json 响应体都不含 apiKey 字段');
  ok(routeSrc.includes('maskedKey') || routeSrc.includes('listModelChannels'), '安全：对外只回掩码视图');

  // ② 群聊 modelRoute 下发
  ok(
    turnSrc.includes('modelRoute: parseModelRouteValue(resolvedModel)'),
    '前置断裂②：群聊 turn-runner 的 open 里带上 modelRoute'
  );
  ok(turnSrc.includes("from '../shared/model-route.js'"), '前置断裂②：turn-runner 引入了 parseModelRouteValue');

  // ④ WorkBuddy endpoint 覆盖四处调用点（会话按本轮模型，登录流只认官方地址）
  for (const [label, src, anchor] of [
    ['server/index.ts', indexSrc, 'endpointOverride: savedOfficialBaseUrlFor('],
    ['adapters/sdk.ts', sdkAdapterSrc, 'endpointOverride: officialSdkEndpointFor('],
    ['engine/ports/sdk.ts', sdkPortSrc, 'endpointOverride: officialSdkEndpointFor('],
    ['agents/loginFlow.ts', loginFlowSrc, 'endpointOverride: savedOfficialBaseUrlFor('],
  ] as const) {
    ok(src.includes(anchor), `前置断裂④：${label} 传 endpointOverride（${anchor}）`);
  }
  ok(sdkAdapterSrc.includes('private get runtime()') && sdkAdapterSrc.includes('resolveSdkRuntime('),
    '前置断裂④：SdkAdapter 每次取 runtime 都重解析（编辑通道后立即生效）');

  // ③ Codex 两条路
  ok(codexAppSrc.includes('codexBaseUrlConfigArgs(savedBaseUrlFor('), '前置断裂③：Codex app-server 用 -c 参数注入地址');
  ok(codexAppSrc.includes("'app-server', ...configArgs"), '前置断裂③：启动参数排在 app-server 之后');
  ok(codexAppSrc.includes('codexModelProviderConfigArgs('), '前置断裂③：Codex app-server 按本轮模型注入 model_provider');
  ok(codexAppSrc.includes('channelProviderKeyForModel('), '前置断裂③：Codex app-server 的 provider 判据来自通道模型归属');
  ok(codexSdkSrc.includes('savedBaseUrlFor(') && codexSdkSrc.includes('baseUrl'), '前置断裂③：Codex SDK 路传 baseUrl');
  ok(codexSdkSrc.includes('channelProviderKeyForModel(') && codexSdkSrc.includes('model_provider: providerKey'),
    '前置断裂③：Codex SDK 路按本轮模型注入 model_provider（config 覆盖）');
  ok(codexSdkSrc.includes('env: childEnv'), '安全：Codex SDK 路传净化后的 env（不裸继承 process.env）');

  // 输出侧脱敏接线
  ok(dbSrc.includes('redactKnownSecrets(') && dbSrc.includes('function redactMessageInput'), '安全：db 落库前统一脱敏');
  ok(sdkAccountsSrc.includes('encryptStoreText(') && sdkAccountsSrc.includes('migratePlaintextStore'),
    '安全：sdk-accounts 加密落盘并支持明文迁移');

  // 模型菜单合并通道模型
  ok(customAgentsSrc.includes('channelModelEntriesFor('), '接线：/api/agents/:agentId/models 合并通道模型');

  // 界面与 i18n
  const settingsSrc = read('src/components/SettingsPage.tsx');
  const sectionLib = read('scripts/lib/settings-sections.mjs');
  const compSrc = read('src/components/ModelChannelSettings.tsx');
  const zhSrc = read('src/i18n/zh.ts');
  const enSrc = read('src/i18n/en.ts');

  // 方案 B（2026-12-23）：login/channel/models 三分区合并为「模型与连接」，
  // 通道渲染条件与清单跳转入口改为 connectionTab 分段态，契约清单随之合并。
  const iLogin = settingsSrc.indexOf("key: 'login'");
  const iChannel = settingsSrc.indexOf("key: 'channel'");
  const iModels = settingsSrc.indexOf("key: 'models'");
  ok(iLogin > 0 && iChannel > iLogin && iModels > iChannel, '界面：设置分段「API 通道」排在官方登录与模型目录之间');
  ok(settingsSrc.includes("{connectionTab === 'channel' && <ModelChannelSettings />}"), '界面：「API 通道」分段真的被渲染');
  ok(settingsSrc.includes("setConnectionTab('channel')"), '界面：模型目录分段有跳转到通道的入口');
  ok(sectionLib.includes("{ key: 'connection', label: '模型与连接' }") && !sectionLib.includes("{ key: 'channel', label: '模型通道' }"), '契约：settings-sections 期望清单已合并为 connection');
  ok(zhSrc.includes("'settings.section.channel': '模型通道'"), 'i18n：中文分区名');
  ok(enSrc.includes("'settings.section.channel': 'Model channels'"), 'i18n：英文分区名');

  // 组件用到的每个 settings.channel.* 键在 zh/en 都必须存在，且两份键集合一致
  const used = [...new Set([...compSrc.matchAll(/'settings\.channel\.[a-zA-Z0-9_.-]+'/g)].map(m => m[0].slice(1, -1)))];
  ok(used.length >= 40, 'i18n：组件引用了一批通道文案键', String(used.length));
  for (const k of used) {
    ok(zhSrc.includes(`'${k}'`), `i18n：zh.ts 含 ${k}`);
    ok(enSrc.includes(`'${k}'`), `i18n：en.ts 含 ${k}`);
  }
  for (const r of ['protocol-mismatch', 'gemini-only', 'write-file-phase2', 'no-byok', 'own-wizard', 'no-channel', 'managed-models']) {
    ok(zhSrc.includes(`'settings.channel.reason.${r}'`), `i18n：原因码 ${r} 有中文文案`);
    ok(enSrc.includes(`'settings.channel.reason.${r}'`), `i18n：原因码 ${r} 有英文文案`);
  }
  const extractChannelKeys = (s: string) =>
    [...new Set([...s.matchAll(/'(settings\.channel\.[a-zA-Z0-9_.-]+)'\s*:/g)].map(m => m[1]))].sort();
  eq(extractChannelKeys(zhSrc), extractChannelKeys(enSrc), 'i18n：zh/en 的 settings.channel.* 键集合一致');

  // 设计令牌纪律：不写死色值、不加 24px 欠账、协议/方法标签有界面
  ok(!/#[0-9a-fA-F]{3,8}\b/.test(compSrc), '令牌：ModelChannelSettings 不写死十六进制色值');
  ok(!/rgba?\(/.test(compSrc), '令牌：ModelChannelSettings 不写死 rgb/rgba 色值');
  ok(!/size="small"/.test(compSrc), '令牌：ModelChannelSettings 不引入 24px 按钮欠账');
  ok(!/text-\[[0-9.]+px\]/.test(compSrc), '令牌：ModelChannelSettings 不造任意字号档');
  ok(compSrc.includes('data-channel-sync-agent') && compSrc.includes('data-sync-status'), '界面：逐家同步状态有稳定锚点');
  ok(compSrc.includes('data-channel-reason') && compSrc.includes('data-disabled'), '界面：不能同步的 Agent 置灰并写原因');
  ok(compSrc.includes('data-tool-keys'), '界面：工具 Key 独立分区');
  const cssSrc = read('src/index.css');
  ok(cssSrc.includes('.tc-channel-badge') && cssSrc.includes('.tc-channel-agent') && cssSrc.includes('.tc-channel-warn'),
    '令牌：新增 .tc-channel-* 样式走既有令牌');
  ok(/\.tc-channel-badge--ok[\s\S]{0,400}var\(--td-success-color\)/.test(cssSrc), '令牌：成功徽标用语义令牌而非写死色值');
}

console.log(`模型通道断言：${checks - failures.length}/${checks} 通过`);
if (failures.length) {
  console.log('\n✗ 失败项：');
  for (const failure of failures) console.log(`  · ${failure}`);
  process.exit(1);
}
console.log('✓ 分档 / 校验 / 加密 / 白名单 / 前置断裂接线 / 界面契约均符合预期');
