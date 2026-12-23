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
  renderManagedContent,
  renderWriterText,
  resolveWriterFile,
  stripWriterText,
  verifyWrittenText,
  writableTargets,
  writerSpecOf,
  writtenTargetsOf,
  type WriterSpec,
} from '../server/channel-writers.js';
import { beginMark, endMark, stripMarkedSection } from '../server/channel-writer-formats.js';
import { initCredentialCrypto } from '../server/credential-crypto.js';
import {
  __resetModelChannelCache,
  channelEnvFor,
  channelModelEntriesFor,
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
function sampleOriginal(format: string): string {
  if (format === 'toml') return 'model = "user-model"\n# keep my settings\n';
  if (format === 'json') return '{\n  "user": "keep"\n}\n';
  return '{\n  // user comment\n  "user": "keep",\n}\n';
}
function writeInitial(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, 'utf8');
}

// ════════════════════════════════════════════════════════════════
// [1] 九家规格与协议筛选
// ════════════════════════════════════════════════════════════════
{
  const ids = CHANNEL_WRITER_SPECS.map(s => s.agentId);
  eq(ids.length, 10, '规格：十家写配置目标');
  eq(
    ids,
    ['codex', 'opencode', 'deveco', 'pi', 'kimicli', 'hermes', 'deepseek-harness', 'grok', 'antigravity', 'qwen'],
    '规格：agentId 与分档表顺序一致'
  );
  for (const id of ids) ok(Boolean(channelTarget(id)), `规格：${id} 在 17 家分档表里存在`);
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
    ['workbuddy', 'opencode', 'deveco', 'hermes', 'deepseek-harness', 'pi', 'kimicli', 'qwen', 'grok'],
    '第二阶段：chat 通道开放写配置类 8 家，不含 Codex / Claude / Antigravity'
  );
  eq(
    channelEligibleAgents(['anthropic'], CURRENT_CHANNEL_PHASE),
    ['opencode', 'claude', 'hermes', 'deepseek-harness', 'pi', 'kimicli'],
    '第二阶段：anthropic 通道按各家协议筛选'
  );
  eq(
    channelEligibleAgents(['responses'], CURRENT_CHANNEL_PHASE),
    ['codex', 'grok'],
    '第二阶段：responses 通道只放 Codex 与 Grok'
  );
  eq(
    writableTargets({ protocols: ['chat'] }).map(s => s.agentId),
    ['opencode', 'deveco', 'pi', 'kimicli', 'hermes', 'deepseek-harness', 'grok', 'qwen'],
    '写配置目标：chat 协议下八家'
  );
  eq(writableTargets({ protocols: ['anthropic', 'chat'] }).length, 8, '写配置目标：多协议取并集不重复');
  ok(!writableTargets({ protocols: ['chat'] }).some(s => s.agentId === 'antigravity'), 'Antigravity：通用协议下不可写，不做假同步');

  eq(channelRefEnvName('ch-A1B2C3D4E5F6'), 'OPC_CHANNEL_KEY_A1B2C3D4E5F6', '引用变量名：小写 id 归一化为大写');
  eq(channelRefEnvName('ch-a!b@c#'), 'OPC_CHANNEL_KEY_ABC', '引用变量名：非法字符剔除后仍然稳定');
}

// ════════════════════════════════════════════════════════════════
// [2] 九家受管内容渲染：只写变量名引用，不含明文 Key
// ════════════════════════════════════════════════════════════════
{
  for (const spec of CHANNEL_WRITER_SPECS.filter(s => s.agentId !== 'antigravity' && s.agentId !== 'qwen')) {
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
      ok(rendered.tomlBody.includes(channel.baseUrl), `渲染 ${spec.agentId}：地址存在`);
      ok(rendered.tomlBody.includes('model-a'), `渲染 ${spec.agentId}：首个模型存在`);
    } else {
      const obj: Record<string, unknown> = {};
      rendered.patch!(obj);
      ok(JSON.stringify(obj).includes(channel.baseUrl), `渲染 ${spec.agentId}：地址存在`);
      if (spec.agentId === 'deveco') {
        ok(!JSON.stringify(obj).includes('__opcChannels'), '渲染 deveco：严格 schema 不放顶层元数据');
        ok(JSON.stringify(obj).includes(`opc-${channel.id}`), '渲染 deveco：靠受管键标识归属');
      } else {
        ok(JSON.stringify(obj).includes('__opcChannels'), `渲染 ${spec.agentId}：写了受管元数据`);
      }
    }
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
    const original = sampleOriginal(spec.format);
    const once = renderWriterText(spec, channel as never, original, env);
    const twice = renderWriterText(spec, channel as never, once, env);
    eq(twice, once, `幂等 ${spec.agentId}：同一通道写两次结果一致`);
    ok(once.includes('user'), `受管 ${spec.agentId}：用户原有内容保留`);
    // qwen 是唯一明文特例（apiKey 字面量），其余家文件里绝不出现明文 Key
    if (spec.agentId === 'qwen') {
      ok(once.includes(FAKE_KEY), `受管 qwen：明文特例生效（apiKey 字面量落盘）`);
    } else {
      ok(!once.includes(FAKE_KEY), `受管 ${spec.agentId}：文件里没有明文 Key`);
    }

    const check = verifyWrittenText(spec, channel as never, once);
    ok(check.ok, `回读 ${spec.agentId}：正常写入校验通过`, check.ok ? '' : check.error);

    // 反向探针：qwen 明文本就合法，改用「归属元数据被篡改」判红；
    // 其余家把变量名替换成明文 Key 必须判红。
    if (spec.agentId === 'qwen') {
      const tampered = once.replace(`"refEnvName": "${channelRefEnvName(channel.id)}"`, '"refEnvName": "OPC_CHANNEL_KEY_OTHER"');
      ok(!verifyWrittenText(spec, channel as never, tampered).ok, `反向探针 qwen：归属元数据被篡改被抓到`);
      const noMeta = once.replace(/,\s*"__opcChannels"[\s\S]*?\}/, '}');
      ok(!verifyWrittenText(spec, channel as never, noMeta).ok, `反向探针 qwen：归属元数据丢失被抓到`);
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

// ════════════════════════════════════════════════════════════════
// [4] 落盘执行：备份 / 回读 / 回滚 / 删除还原
// ════════════════════════════════════════════════════════════════
{
  initCredentialCrypto({ key: TEST_KEY_HEX, backend: 'test' });
  __resetModelChannelCache();
  __resetCredentialCache();
  for (const id of ['codex', 'opencode', 'pi', 'hermes', 'qwen']) {
    const spec = writerSpecOf(id)!;
    const env = sandboxEnv(spec, `apply-${id}`);
    const file = resolveWriterFile(spec, env);
    const original = sampleOriginal(spec.format);
    writeInitial(file, original);
    const channel = channelFor(spec);
    const results = applyChannelWrites(channel as never, [spec.agentId], env);
    eq(results.map(r => r.status), ['written'], `落盘 ${id}：写入成功`);
    const written = fs.readFileSync(file, 'utf8');
    if (id === 'qwen') {
      ok(written.includes(FAKE_KEY), `落盘 qwen：明文特例 apiKey 落盘`);
      ok(written.includes(`"opc-${channel.id}"`), `落盘 qwen：受管 provider 键落盘`);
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

  // 用户手改后删除：只摘受管段，保留用户改动
  fs.appendFileSync(file, '# my own change\n');
  eq(deleteChannel(ch.id), true, '删除：通道被删掉');
  const afterDelete = fs.readFileSync(file, 'utf8');
  ok(afterDelete.includes('# my own change'), '删除：用户手改内容保留');
  ok(!afterDelete.includes(ref), '删除：引用变量被精确摘除');
  ok(!afterDelete.includes(beginMark(ch.id)), '删除：OPC 标记段被摘除');
  eq(Boolean(writtenTargetsOf(ch.id)[spec.agentId]), false, '删除：同步记录清空');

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
    ok(qwritten.includes('"model": {') === false || qwritten.includes('qfmodel'), 'Qwen E2E：用户原有 settings 内容保留');
    ok(qwritten.includes(FAKE_KEY), 'Qwen E2E：明文特例 apiKey 落盘');
    ok(qwritten.includes(`"opc-${qch.id}"`), 'Qwen E2E：受管 provider 键落盘');
    const entries = channelModelEntriesFor('qwen').filter(m => m.id.includes(qch.id));
    eq(entries.map(m => m.id), [`opc-${qch.id}/model-a`, `opc-${qch.id}/model-b`], 'Qwen E2E：模型菜单下发完整引用（与 channelModelRefOf 逐字一致）');
    ok(entries.every(m => m.label === m.id.slice(m.id.indexOf('/') + 1)), 'Qwen E2E：label 保持裸模型名');
    eq(deleteChannel(qch.id), true, 'Qwen E2E：删除通道');
    const qafter = fs.readFileSync(qfile, 'utf8');
    ok(qafter.includes('qfmodel'), 'Qwen E2E：删除后用户 settings 保留');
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
