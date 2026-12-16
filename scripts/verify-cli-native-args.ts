/**
 * B2：CLI 原生参数契约闸门（L1 纯函数层）。
 *
 * 期望值**手写**自 2026-12-10 本机 `--help` / `help` 原文，不从被测定义表派生
 * （§34：同源期望值 = 静默假绿）。每条 flag 只认 A 级证据：
 *
 *   qodercli / qoderclicn --help : --append-system-prompt, --reasoning-effort
 *   pi --help                    : --append-system-prompt, --thinking <level>
 *   qwen --help                  : --append-system-prompt, --reasoning-effort, --mcp-config
 *   grok help                    : --rules（追加到系统提示）, --reasoning-effort
 *                                  --include-partial-messages 只作用于 streaming-messages-json
 *   opencode run --help          : --variant（provider 思考档位）, --thinking 是 boolean
 *   zcode                        : 本机未安装，没有 A 级证据 → 不接任何新 flag
 *
 * 覆盖：声明与 argv 一致 / 人设走原生追加 / 档位落点正确 / 不加无效参数 /
 * qoder 国际版与 CN 版同构 / v2 CliPort 真的把 systemAppend 传进 buildArgs。
 *
 * 运行：npx tsx scripts/verify-cli-native-args.ts
 */

import './lib/temp-data-dir.js';
import fs from 'node:fs';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

const { findDef } = await import('../server/agents/definitions.js');
const { CliPort } = await import('../server/engine/ports/cli.js');
const { safeAgentId } = await import('../server/extensions/distribute.js');
const { targetOf } = await import('../server/extensions/targets.js');

const failures: string[] = [];
let total = 0;
function ok(cond: boolean, label: string, detail?: unknown): void {
  total += 1;
  const d = detail === undefined ? '' : ` — ${String(detail)}`;
  console.log(`  ${cond ? '✓' : '✗'} ${label}${d}`);
  if (!cond) failures.push(label);
}
const valueAfter = (args: string[], flag: string): string | null => {
  const i = args.indexOf(flag);
  if (i >= 0) return args[i + 1] ?? null;
  /* `--flag=value` 等号形式：值以 `-` 开头时唯一可用的写法（grok --rules 实测）。 */
  const eq = args.find(a => a.startsWith(`${flag}=`));
  return eq ? eq.slice(flag.length + 1) : null;
};
const flagPresent = (args: string[], flag: string): boolean =>
  args.includes(flag) || args.some(a => a.startsWith(`${flag}=`));

interface Evidence {
  id: string;
  appendFlag: string | null;
  effortFlag: string | null;
  /** 该 CLI 明确没有的东西，出现在 argv 里就是缺陷 */
  forbidden: string[];
}
const PROMPT = 'OPC_B2_PROBE';
const PERSONA = 'OPC_B2_PERSONA';
const EVIDENCE: Evidence[] = [
  { id: 'qoder', appendFlag: '--append-system-prompt', effortFlag: '--reasoning-effort', forbidden: [] },
  { id: 'qoder-cn', appendFlag: '--append-system-prompt', effortFlag: '--reasoning-effort', forbidden: [] },
  { id: 'pi', appendFlag: '--append-system-prompt', effortFlag: '--thinking', forbidden: [] },
  { id: 'qwen', appendFlag: '--append-system-prompt', effortFlag: '--reasoning-effort', forbidden: [] },
  { id: 'grok', appendFlag: '--rules', effortFlag: '--reasoning-effort', forbidden: ['--include-partial-messages', '--system-prompt-override'] },
  { id: 'opencode', appendFlag: null, effortFlag: '--variant', forbidden: ['--reasoning-effort', '--effort'] },
  /* agy（Antigravity）：2026-12-10 本机 1.1.20 `agy --help` 原文
     `--effort  Reasoning effort for the current CLI session (low|medium|high|xhigh|max)`。
     旧定义只认三档，xhigh / max 被静默吞掉 —— 这条就是为了钉住五档。 */
  { id: 'antigravity', appendFlag: null, effortFlag: '--effort', forbidden: ['--reasoning-effort', '--append-system-prompt', '--variant', '--rules'] },
  { id: 'zcode', appendFlag: null, effortFlag: null, forbidden: ['--append-system-prompt', '--rules', '--variant', '--reasoning-effort'] },
];

console.log('\n[1] 手写 A 级证据表 vs 定义表（声明层）');
for (const e of EVIDENCE) {
  const def = findDef(e.id);
  ok(!!def?.cli, `${e.id} 有 cli 规格`);
  if (!def?.cli) continue;
  /* `appendSystemPrompt?: boolean` 缺省是 undefined，语义 = 「不承诺」。
     所以只能和 `=== true` 比：严格比 `undefined === false` 会把没写声明的
     条目误判成红（本闸门第一版就是这样，65/67）。 */
  ok(
    (def.cli.appendSystemPrompt === true) === !!e.appendFlag,
    `${e.id} appendSystemPrompt 声明与 help 一致`,
    `声明=${String(def.cli.appendSystemPrompt)} 期望=${String(!!e.appendFlag)}`
  );
}

console.log('\n[2] 人设/昵称走原生追加（有证据的才加）');
for (const e of EVIDENCE) {
  const def = findDef(e.id)!;
  const withPersona = def.cli!.buildArgs(PROMPT, { systemPrompt: PERSONA } as never);
  const without = def.cli!.buildArgs(PROMPT, {} as never);
  if (e.appendFlag) {
    ok(valueAfter(withPersona, e.appendFlag) === PERSONA, `${e.id} ${e.appendFlag} 带人设原文`, JSON.stringify(withPersona));
    ok(!flagPresent(without, e.appendFlag), `${e.id} 没有人设时不加空 flag`);
    ok(withPersona.includes(PROMPT), `${e.id} 位置参数 prompt 仍在`);
  } else {
    ok(!flagPresent(withPersona, '--append-system-prompt') && !flagPresent(withPersona, '--rules'), `${e.id} 不谎称有系统提示参数`);
  }
  if (e.appendFlag) {
    const carriers = withPersona.filter(x => x === PERSONA || x.endsWith(`=${PERSONA}`));
    ok(carriers.length === 1, `${e.id} 人设只出现在原生参数位，不重复塞进 prompt`);
  }
}

console.log('\n[2b] 以 `-` 开头的人设值：必须走等号形式（clap 会把它当 flag）');
{
  /* 人设由 withUserIdentity 追加，以 `---` 分隔线开头。grok 1.0.70 实测：
     `--rules '---\n用户信息…'`（空格形式）被 clap 判成 unexpected argument、
     退出码 2；`--rules=---\n…`（等号形式）正常。 */
  const grokPersona = '---\n用户信息：测试';
  const args = findDef('grok')!.cli!.buildArgs(PROMPT, { systemPrompt: grokPersona } as never);
  ok(valueAfter(args, '--rules') === grokPersona, 'grok 以 --- 开头的人设仍能带出原文');
  ok(!args.includes(grokPersona), 'grok 不把 --- 开头的值作为独立 argv token');
}

console.log('\n[3] 档位落点正确，不传不存在的参数');
for (const e of EVIDENCE) {
  const def = findDef(e.id)!;
  const rich = def.cli!.buildArgs(PROMPT, { reasoningEffort: 'xhigh' } as never);
  const bare = def.cli!.buildArgs(PROMPT, {} as never);
  if (e.effortFlag) {
    ok(valueAfter(rich, e.effortFlag) === 'xhigh', `${e.id} 档位走 ${e.effortFlag}`, JSON.stringify(rich));
    ok(!bare.includes(e.effortFlag), `${e.id} 未选档时不加 ${e.effortFlag}`);
  }
  for (const bad of e.forbidden) {
    ok(!rich.includes(bad) && !bare.includes(bad), `${e.id} 不传 ${bad}`);
  }
}
// pi 的 --thinking 有 7 档白名单；传错值 pi 会静默按默认跑，等于设了没设。
const piDef = findDef('pi')!;
const piBad = piDef.cli!.buildArgs(PROMPT, { reasoningEffort: 'not-a-level' } as never);
ok(!piBad.includes('--thinking'), 'pi 非法档位不落 argv（静默失效比报错更糟）');
// opencode 的 --thinking 是 boolean，后面不能跟着档位值。
const opencodeDef = findDef('opencode')!;
const opencodeRich = opencodeDef.cli!.buildArgs(PROMPT, { reasoningEffort: 'xhigh' } as never);
ok(opencodeRich.includes('--thinking'), 'opencode --thinking 仍是 boolean 开关');
ok(valueAfter(opencodeRich, '--thinking') !== 'xhigh', 'opencode 档位走 --variant 而不是塞给 --thinking');
// grok 用的 streaming-json 是 ACP session update 行；partial deltas 只在另一种格式生效。
const grokDef = findDef('grok')!;
const grokArgs = grokDef.cli!.buildArgs(PROMPT, {} as never);
ok(valueAfter(grokArgs, '--output-format') === 'streaming-json', 'grok 保持 ACP 原生 streaming-json');

console.log('\n[4] qoder 国际版 / CN 版：同一份 argv 模板');
const intlArgs = findDef('qoder')!.cli!.buildArgs(PROMPT, { systemPrompt: PERSONA, reasoningEffort: 'high' } as never);
const cnArgs = findDef('qoder-cn')!.cli!.buildArgs(PROMPT, { systemPrompt: PERSONA, reasoningEffort: 'high' } as never);
const normalize = (a: string[]) => a.map(x => x.replace(/mcp-kb-[a-z0-9-]+\.json/i, 'mcp-kb-<id>.json').replace(/mcp-[a-z0-9-]+\.json/i, 'mcp-<id>.json'));
ok(JSON.stringify(normalize(intlArgs)) === JSON.stringify(normalize(cnArgs)), '两版 argv 同构（归一化 per-agent 配置文件名）', JSON.stringify(cnArgs));

console.log('\n[5] qwen MCP：flag 有 A 级证据，接线与声明必须都在');
const defsSource = fs.readFileSync(new URL('../server/agents/definitions.ts', import.meta.url), 'utf8');
const mcpWiring = defsSource.split(/\r?\n/).filter(line => /^\s*args\.push\(\.\.\.mcpArgsFor\('qwen'\)\);\s*$/.test(line));
ok(mcpWiring.length === 1, 'qwen buildArgs 恰好一处接 mcpArgsFor', `命中 ${mcpWiring.length}`);
ok(safeAgentId('qwen') === 'qwen', 'qwen 在 MCP 分发白名单里');
ok(targetOf('qwen')?.mcpMode === 'flag', 'qwen 的 MCP 通道单独声明为 flag（技能仍 unsupported）');

console.log('\n[6] v2 CliPort：systemAppend 真的进 buildArgs');
{
  const seen: string[] = [];
  const fakeDef = {
    descriptor: { id: 'fake-b2', name: 'Fake', kind: 'cli', command: 'fake' },
    cli: {
      bin: 'fake',
      parse: 'jsonl',
      appendSystemPrompt: true,
      buildArgs: (_p: string, ctx: { systemPrompt?: string }) => {
        seen.push(String(ctx.systemPrompt ?? ''));
        return ['--prompt', 'hi'];
      },
    },
  } as never;
  const port = new CliPort(fakeDef, {
    binPath: 'fake-bin',
    spawnChild: () => {
      const cp = new EventEmitter() as never as {
        stdout: PassThrough;
        stderr: PassThrough;
        killed: boolean;
        exitCode: number | null;
        kill: () => boolean;
        emit: (e: string, ...a: unknown[]) => boolean;
      };
      cp.stdout = new PassThrough();
      cp.stderr = new PassThrough();
      cp.killed = false;
      cp.exitCode = null;
      cp.kill = () => true;
      queueMicrotask(() => {
        cp.stdout.end();
        cp.emit('close', 0);
      });
      return cp as never;
    },
  });
  ok(port.capabilities().appendSystemPrompt === true, '有声明的 CLI 端口才报 appendSystemPrompt=true');
  const session = await port.open({ sessionId: 's-b2', systemAppend: PERSONA } as never);
  for await (const _ of session.send([{ type: 'text', text: 'hi' }] as never, new AbortController().signal)) {
    // 事件内容不是本闸门关注点，只要跑到 spawn 就能看到 argv
  }
  ok(seen[0] === PERSONA, 'OpenContext.systemAppend 传给 buildArgs', JSON.stringify(seen));
  const noSpec = new CliPort({
    descriptor: { id: 'fake-no-append', name: 'Fake', kind: 'cli', command: 'fake' },
    cli: { bin: 'fake', parse: 'jsonl', buildArgs: (p: string) => [p] },
  } as never);
  ok(noSpec.capabilities().appendSystemPrompt === false, '没声明的 CLI 端口不谎报能力');
}

console.log('\n[7] agy 权限档位：--mode 只认两个值，bypass 走显式的危险开关');
{
  /* `agy --help`：`--mode  Set the agent execution mode for this session
     (accept-edits, auto, plan)` —— 三个取值，但 `auto` 的语义 help 没写，
     本机也没有可对照的行为证据，所以不接（见 definitions.ts 的注释）。
     这里钉的是「接了什么、没接什么」，不是「help 里有什么」。 */
  const agy = findDef('antigravity')!.cli!;
  const argOf = (mode: string) => agy.buildArgs(PROMPT, { permissionMode: mode } as never);
  ok(valueAfter(argOf('plan'), '--mode') === 'plan', 'agy plan → --mode plan', JSON.stringify(argOf('plan')));
  ok(
    valueAfter(argOf('acceptEdits'), '--mode') === 'accept-edits',
    'agy acceptEdits → --mode accept-edits',
    JSON.stringify(argOf('acceptEdits'))
  );
  const bypass = argOf('bypassPermissions');
  ok(bypass.includes('--dangerously-skip-permissions'), 'agy bypassPermissions → --dangerously-skip-permissions');
  ok(!bypass.includes('--mode'), 'agy bypass 不混用 --mode（两个开关不叠加）');
  const dflt = argOf('default');
  ok(!dflt.includes('--mode') && !dflt.includes('--dangerously-skip-permissions'), 'agy default 不传权限参数（用它的 request-review 默认）');
  const allModes = ['default', 'acceptEdits', 'plan', 'bypassPermissions'].map(argOf);
  ok(!allModes.some(a => valueAfter(a, '--mode') === 'auto'), 'agy 不擅自使用语义未核实的 --mode auto');
}

console.log(`\n${total - failures.length}/${total} 通过`);
if (failures.length > 0) {
  console.error(`\n失败：\n - ${failures.join('\n - ')}`);
  process.exit(1);
}
