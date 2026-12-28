/**
 * 模型通道第二期 · 沙箱真机验证（不碰用户真实配置 / 凭据）。
 *
 * 对每家写配置目标：
 *   1. 用各家 env 把配置根指到临时目录；
 *   2. 调真实写配置函数写入一条本地 mock 地址 + 假 Key 的通道；
 *   3. 回读断言只写变量名引用、没有明文 Key；
 *   4. **单独启动该 CLI 的只读命令**（不发起真实 LLM 请求），看它是否读到我们写的 provider/model；
 *   5. 删除通道，断言配置精确还原。
 *
 * 结果口径（如实，不冒充）：
 *   过   = CLI 只读输出里出现了我们写入的 provider / model，或明确报出我们写的变量名；
 *   部分 = 配置文件被写入且格式合法，但本机 CLI 没有可用的只读枚举命令 / CLI 未安装；
 *   不过 = CLI 明确解析失败、或写入 hemorrhage 了明文 Key / 删除无法还原。
 *
 * 运行：npx tsx scripts/verify-channel-writers-e2e.ts
 */
import './lib/temp-data-dir.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { initCredentialCrypto } from '../server/credential-crypto.js';
import {
  CHANNEL_WRITER_SPECS,
  applyChannelWrites,
  channelRefEnvName,
  removeChannelWrites,
  resolveWriterFile,
  type WriterSpec,
} from '../server/channel-writers.js';
import { __resetModelChannelCache } from '../server/model-channels.js';
import type { ChannelProtocol } from '../shared/model-channel.js';

const TEST_KEY_HEX = '0123456789abcdef'.repeat(4); // secret-scan:ignore 闸门固定夹具，不是真实密钥
const FAKE_KEY = 'sk-e2e-fake-key-1234567890'; // secret-scan:ignore 闸门固定夹具，不是真实 Key
const MOCK_BASE = 'http://127.0.0.1:9/v1'; // 本地不可达端口：即使 CLI 误发请求也不会出网
const PROBE_MODEL = 'opc-e2e-probe-model';
const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), 'opc-channel-e2e-'));

type Verdict = '过' | '部分' | '不过';
interface Row {
  agentId: string;
  verdict: Verdict;
  detail: string;
  command?: string;
  output?: string;
}

const CODEX_EXE =
  process.env.OPC_E2E_CODEX_EXE ||
  path.join(process.cwd(), 'node_modules', '@openai', 'codex-win32-x64', 'vendor',
    'x86_64-pc-windows-msvc', 'bin', 'codex.exe');

/** 只读命令候选：第一个有有效输出的用于判定，绝不发真实补全请求。 */
const COMMANDS: Record<string, Array<[string, string[]]>> = {
  // doctor 会触发被本机安全策略拦截的 sc.exe；debug 子命令是纯只读配置渲染。
  // 2026-12-28：Codex 通道配置只写 provider 表（不写顶层 model_provider），
  // 按会话启动参数同款口径带 `-c model_provider="opc-<id>" -m <模型>` 验证 CLI 能读。
  codex: [
    [CODEX_EXE, ['-c', 'model_provider="%PROVIDER%"', '-m', PROBE_MODEL, 'debug', 'prompt-input']],
    [CODEX_EXE, ['-c', 'model_provider="%PROVIDER%"', '-m', PROBE_MODEL, 'debug', 'models']],
  ],
  opencode: [['opencode', ['models']]],
  deveco: [['deveco', ['models']]],
  pi: [['pi', ['list']]],
  // 用只读的 provider list / doctor config，避免把 provider 名当命令行参数造成假阳性
  kimicli: [['kimi', ['provider', 'list']], ['kimi', ['doctor', 'config']]],
  hermes: [['hermes', ['model', '--help']]],
  'deepseek-harness': [],
  grok: [['grok', ['models']], ['grok', ['--help']]],
  antigravity: [['agy', ['models']], ['agy', ['--help']]],
  // qwen 1.0.0-preview.2 的 --list-models 只读枚举受管 providers 段（真机实测）
  qwen: [[path.join(os.homedir(), '.qwen', 'bin', 'qwen', 'qwen.exe'), ['--list-models']]],
};

function run(cmd: string, args: string[], env: NodeJS.ProcessEnv, timeoutMs = 15_000) {
  const r = spawnSync(cmd, args, {
    env,
    encoding: 'utf8',
    timeout: timeoutMs,
    windowsHide: true,
    shell: process.platform === 'win32' && !cmd.endsWith('.exe'),
    maxBuffer: 2 * 1024 * 1024,
  });
  return {
    code: r.status,
    error: r.error ? String(r.error) : '',
    out: `${r.stdout ?? ''}\n${r.stderr ?? ''}`.trim(),
  };
}

function channelFor(spec: WriterSpec, id: string) {
  const protocols: ChannelProtocol[] = spec.protocols.length > 0 ? [...spec.protocols] : ['chat'];
  return {
    id,
    name: `OPC E2E ${spec.agentId}`,
    protocols,
    baseUrl: MOCK_BASE,
    apiKey: FAKE_KEY,
    models: [PROBE_MODEL],
  };
}

function evidenceOf(text: string, spec: WriterSpec, id: string): boolean {
  const ref = channelRefEnvName(id);
  // 不把 PROBE_MODEL 算证据：脚本自己把它当命令行参数传给了 kimi，命中属于假阳性。
  return (
    text.includes(`opc-${id}`) ||
    text.includes(`OPC E2E ${spec.agentId}`) ||
    text.includes(ref)
  );
}

initCredentialCrypto({ key: TEST_KEY_HEX, backend: 'test' });
__resetModelChannelCache();
const rows: Row[] = [];

for (const spec of CHANNEL_WRITER_SPECS) {
  const root = path.join(SANDBOX, spec.agentId);
  fs.mkdirSync(root, { recursive: true });
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    [spec.homeEnv]: root,
    HOME: root,
    USERPROFILE: root,
    LOCALAPPDATA: path.join(root, 'AppData', 'Local'),
    APPDATA: path.join(root, 'AppData', 'Roaming'),
  };
  const id = `ch-e2e${spec.agentId.replace(/[^a-z]/g, '').slice(0, 6)}0001`;
  const channel = channelFor(spec, id);
  const ref = channelRefEnvName(id);
  env[ref] = FAKE_KEY;
  const file = resolveWriterFile(spec, env);
  const original = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  if (spec.agentId === 'antigravity') {
    rows.push({
      agentId: spec.agentId,
      verdict: '部分',
      detail: '通用三协议按设计恒置灰（只认 Gemini 格式）；不写配置也不伪造同步',
    });
    continue;
  }

  try {
    const results = applyChannelWrites(channel as never, [spec.agentId], env);
    if (results[0]?.status !== 'written') {
      rows.push({ agentId: spec.agentId, verdict: '不过', detail: `写入失败：${results[0]?.error ?? '无结果'}` });
      continue;
    }
    const written = fs.readFileSync(file, 'utf8');
    // qwen 与 minimax-code 是明文特例（两家 CLI 的 apiKey 都只认字面量，见 channel-writers 分支注释）；
    // 其余家写入文件里出现明文 Key 即判红。ref 通用检查保留（meta 里带 refEnvName）。
    const literalOk = spec.agentId === 'qwen' || spec.agentId === 'minimax-code';
    if ((!literalOk && written.includes(FAKE_KEY)) || !written.includes(ref)) {
      rows.push({ agentId: spec.agentId, verdict: '不过', detail: '明文 Key 落盘或变量名引用缺失' });
      continue;
    }

    // 先在没有 CLI 介入时做字节级还原验证（CLI 自己改写配置是另一回事）
    removeChannelWrites(id, [spec.agentId], env);
    const restoredBytes = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    if (original ? restoredBytes !== original : restoredBytes !== '') {
      rows.push({ agentId: spec.agentId, verdict: '不过', detail: '删除后未按备份精确还原（留下空壳或残留内容）' });
      continue;
    }
    // 重新写入，供 CLI 真机读取
    applyChannelWrites(channel as never, [spec.agentId], env);

    const candidates = COMMANDS[spec.agentId] ?? [];
    let hit: { command: string; out: string; code: number | null } | null = null;
    let anyOutput = '';
    for (const [cmd, rawArgs] of candidates) {
      if (cmd.endsWith('.exe') && !fs.existsSync(cmd)) continue;
      const args = rawArgs.map(a => a.split('%PROVIDER%').join(`opc-${id}`));
      const r = run(cmd, args, env);
      anyOutput = `${anyOutput}\n${r.out}`.trim();
      if (/not recognized|ENOENT|command not found/i.test(r.out)) continue;
      const candidate = { command: `${cmd} ${args.join(' ')}`, out: r.out, code: r.code };
      // 优先找有证据的输出；没有证据时保留第一个有效输出用于「部分」判定
      if (evidenceOf(r.out, spec, id)) { hit = candidate; break; }
      if (!hit && r.out.length > 0) hit = candidate;
    }

    let verdict: Verdict;
    let detail: string;
    if (hit && evidenceOf(hit.out, spec, id)) {
      verdict = '过';
      detail = 'CLI 只读输出出现我们写入的 provider / 通道名 / 变量名';
    } else if (
      hit &&
      /^\s*(error|failed to (load|parse)|configuration is invalid)\b/im.test(hit.out) &&
      !/failed to run prompt|connection refused|ECONNREFUSED/i.test(hit.out)
    ) {
      verdict = '不过';
      detail = 'CLI 读配置时明确报解析错误';
    } else if (spec.agentId === 'deepseek-harness') {
      verdict = '部分';
      detail = '配置框架与 YAML 格式已落地；本机未找到 dsh 可执行文件，无法真机枚举';
    } else {
      verdict = '部分';
      detail = hit
        ? 'CLI 能启动且未报配置解析错误，但没有可用的只读枚举输出证明读到该通道'
        : '本机没有可用的只读枚举命令 / CLI 未安装';
    }

    rows.push({
      agentId: spec.agentId,
      verdict,
      detail,
      command: hit?.command,
      output: hit?.out.slice(0, 320) || anyOutput.slice(0, 320),
    });

    // CLI 可能自己重写配置文件；此时只摘受管段，保留 CLI / 用户新增内容
    removeChannelWrites(id, [spec.agentId], env);
    const after = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    if (after.includes(ref) || after.includes(FAKE_KEY)) {
      const i = rows.findIndex(r => r.agentId === spec.agentId);
      rows[i] = { ...rows[i], verdict: '不过', detail: `${rows[i].detail}；删除后受管内容仍残留` };
    }
  } catch (err) {
    rows.push({ agentId: spec.agentId, verdict: '不过', detail: `异常：${(err as Error).message}` });
  }
}

console.log('\n模型通道 · 写配置沙箱真机验证');
console.log('='.repeat(88));
for (const r of rows) {
  console.log(`${r.agentId.padEnd(18)} ${r.verdict.padEnd(4)} ${r.detail}`);
  if (r.command) console.log(`  命令: ${r.command}`);
  if (r.output) console.log(`  输出: ${r.output.replace(/\n/g, ' | ')}`);
}
console.log('='.repeat(88));
const counts = rows.reduce<Record<string, number>>((acc, r) => {
  acc[r.verdict] = (acc[r.verdict] ?? 0) + 1;
  return acc;
}, {});
console.log(`汇总：过 ${counts['过'] ?? 0} / 部分 ${counts['部分'] ?? 0} / 不过 ${counts['不过'] ?? 0}`);
console.log(`沙箱目录：${SANDBOX}`);
process.exit((counts['不过'] ?? 0) > 0 ? 1 : 0);
