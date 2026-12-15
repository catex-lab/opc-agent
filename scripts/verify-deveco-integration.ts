/**
 * DevEco Code 接入闸门（2026-12-13）。
 *
 * ## 为什么需要这一条
 *
 * DevEco Code（`@deveco/deveco-code`，华为）**不是**又一个独立协议的 Agent：
 * 它基于开源 OpenCode 扩展，`deveco run --format json` 的 NDJSON 与
 * `opencode run --format json` 逐字同构，所以映射器是**复用**的
 * （`createOpenCodeMapper`，opencode 与 deveco 引用同一个函数）。
 *
 * 复用带来一类特有的静默故障：谁哪天在 opencode 条目里又把 mapper 内联回去、
 * 或者给 deveco 单独复制一份，两边就开始各自漂移 —— 界面上不报错，只是某天
 * 正文不显示了。这类「不报错的错」只能靠**引用相等**（不是行为相似）来钉。
 *
 * 第二个要钉的是**清单诚实**：事件能力按「能力上限」标。
 *   · 2026-12-13 实测某模型加 `--thinking` 后仍是 `reasoning:0`、无 reasoning 行；
 *   · 2026-12-15 真跑 `deveco/GLM-5.3` 实测**会发 reasoning 事件**（3 个 thinking 块），
 *     且有 tool_use 事件（仅 completed）。
 * 所以 `eventCapabilities` 必须含 `thinking` / `tool` / `usage` / `cost` ——
 * 既不能声明从没出现过的事件，也不能在实测已经有的时候继续写成「永远没有」。
 *
 * ## 五段
 *
 *   [1] 静态契约：id/name/vendor/kind/family/region/能力/argv/模型清单/authFiles
 *   [2] mapper 复用：**引用相等** + 实测三行喂进去的产出
 *   [3] 事件契约：2026-12-13 真跑抓到的 JSONL 原样作夹具（不是照文档编的）
 *   [4] 图标与安装登记：官方 PNG 在位 + AGENT_LOGOS/INSTALL_INFO 两条都登记
 *   [5] 反向探针（**真退版本**）：把 mapper 的 `case 'text'` 改成 return null，
 *       起子进程重跑本闸门，断言 [2][3] 精确变红并打印「探针有效」，再恢复成绿
 *
 * 运行：npx tsx scripts/verify-deveco-integration.ts
 *      加 `--no-probe` 跳过 [5]（子进程用，避免递归）
 */
import './lib/temp-data-dir.js';

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SELF = path.join('scripts', 'verify-deveco-integration.ts');
const WITH_PROBE = !process.argv.includes('--no-probe');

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
 * 采集：2026-12-13 19:26，本机 `@deveco/deveco-code@0.3.1-stable`（已登录华为账号）
 *   deveco run --format json --dir <临时目录> "只回复OK"
 * 输出恰好三行，原样粘贴（只把 timestamp / part.id / messageID 这类每次不同的
 * 标识保留成实测值，字段名与嵌套层级一个字没改）。
 *
 * 同一次会话用 `--session ses_d90d…` 再跑一次，sessionID 不变、messageID 变新，
 * 证明 `extractResumeToken` 取的 `o.sessionID` 与 `--session` 是同一个 ID 空间。
 * ══════════════════════════════════════════════════════════════════════ */
const FIXTURE_SESSION_ID = 'ses_d90d7bd32ffeFIj2MO5vIm4bOK';
const FIXTURE_RAW = [
  '{"type":"step_start","timestamp":1797161248446,"sessionID":"ses_d90d7bd32ffeFIj2MO5vIm4bOK","part":{"id":"prt_26f2866b80010skxVog8ZE2Dfa","messageID":"msg_26f285867001NUWGvvta7L28fK","sessionID":"ses_d90d7bd32ffeFIj2MO5vIm4bOK","type":"step-start"}}',
  '{"type":"text","timestamp":1797161248709,"sessionID":"ses_d90d7bd32ffeFIj2MO5vIm4bOK","part":{"id":"prt_26f2866d700108x6EHkSOH7KoU","messageID":"msg_26f285867001NUWGvvta7L28fK","sessionID":"ses_d90d7bd32ffeFIj2MO5vIm4bOK","type":"text","text":"OK","time":{"start":1797161248471,"end":1797161248661}}}',
  '{"type":"step_finish","timestamp":1797161248709,"sessionID":"ses_d90d7bd32ffeFIj2MO5vIm4bOK","part":{"id":"prt_26f28679e001Y0nPaHgdKgAIQI","reason":"stop","messageID":"msg_26f285867001NUWGvvta7L28fK","sessionID":"ses_d90d7bd32ffeFIj2MO5vIm4bOK","type":"step-finish","tokens":{"total":17762,"input":1,"output":3,"reasoning":0,"cache":{"write":0,"read":17758}},"cost":0}}',
].map(line => JSON.parse(line) as Record<string, any>);

const { AGENT_DEFS, INSTALL_HOSTS, createOpenCodeMapper, findDef, agentAcceptsModel } =
  await import('../server/agents/definitions.js');

const deveco = findDef('deveco');
const opencode = findDef('opencode');

/* ═════════════════ [1] 静态契约 ═════════════════ */
section('[1] 静态契约：descriptor / argv / 模型清单');
ok(Boolean(deveco), '1-1 findDef 找得到 deveco');
if (deveco) {
  const d = deveco.descriptor;
  eq(
    AGENT_DEFS.filter(x => x.descriptor.id === 'deveco').length,
    1,
    '1-2 定义表里有且仅有一条 id=deveco'
  );
  eq(d.name, 'DevEco Code', '1-3 官方产品名');
  eq(d.vendor, 'Huawei', '1-4 厂商是华为');
  eq(d.kind, 'cli', '1-5 走 CLI 通道（不接 ACP）');
  eq(d.family, 'deveco', '1-6 family 独立（2026-12-13 拍板，不并入 opencode）');
  eq(d.familyName, 'DevEco Code', '1-7 familyName 与产品名一致');
  eq(d.surface, 'cli', '1-8 surface 是 CLI');
  eq(d.region, 'cn', '1-9 region=cn（华为账号 + 国内免费通道）');
  eq(d.regionName, '中国区', '1-10 区域官方叫法');
  eq(d.authScope, 'account', '1-11 authScope 按契约写 account');
  eq(d.authScopeName, '华为账号', '1-12 账号体系官方叫法');
  eq([...(d.capabilities ?? [])].sort(), ['chat', 'code', 'tools'], '1-13 业务能力三条');
  eq(
    [...(d.eventCapabilities ?? [])].sort(),
    ['cost', 'thinking', 'tool', 'usage'],
    '1-14 事件能力含 thinking/tool/usage/cost（与 opencode 同协议同 mapper）'
  );
  ok(
    (d.eventCapabilities as string[] | undefined ?? []).includes('thinking'),
    '1-15 **含 thinking**（2026-12-15 真跑 deveco/GLM-5.3 实测发 reasoning，3 个 thinking 块）'
  );
  ok(
    (d.eventCapabilities as string[] | undefined ?? []).includes('tool'),
    '1-15b 含 tool（实测有 tool_use 事件，仅 completed，同毫秒 patch+close）'
  );
  eq(d.icon, 'deveco', '1-16 icon 键与 id 同名（AGENT_LOGOS 靠它取图）');
  eq(d.command, 'deveco', '1-17 探测命令名');

  const cli = deveco.cli;
  ok(Boolean(cli), '1-18 有 cli 规格');
  if (cli) {
    eq(cli.bin, 'deveco', '1-19 bin=deveco');
    eq(cli.parse, 'jsonl', '1-20 parse=jsonl（NDJSON）');
    ok((cli.logDir ?? '').includes('deveco'), '1-21 logDir 指向 deveco 自己的日志目录', cli.logDir);

    const base = {
      sessionId: 'probe',
      prompt: 'PROBE',
      cwd: ROOT,
      permissionMode: 'bypassPermissions' as const,
    };
    eq(
      cli.buildArgs('PROBE', base),
      ['run', '--format', 'json', '--thinking', 'PROBE'],
      '1-22 基线 argv 含 run --format json --thinking'
    );
    eq(
      cli.buildArgs('PROBE', { ...base, resumeToken: 'ses_probe' }),
      ['run', '--format', 'json', '--thinking', '--session', 'ses_probe', 'PROBE'],
      '1-23 续接走 --session（与 opencode 同一个 ID 空间）'
    );
    eq(
      cli.buildArgs('PROBE', { ...base, model: 'deveco/GLM-5.3' }),
      ['run', '--format', 'json', '--thinking', '-m', 'deveco/GLM-5.3', 'PROBE'],
      '1-24 选模型走 -m'
    );
    eq(
      cli.buildArgs('PROBE', { ...base, reasoningEffort: 'high' }),
      ['run', '--format', 'json', '--thinking', '--variant', 'high', 'PROBE'],
      '1-25 思考档位走 --variant（不是 --reasoning-effort）'
    );
    eq(cli.extractResumeToken?.({ sessionID: FIXTURE_SESSION_ID }), FIXTURE_SESSION_ID,
      '1-26 extractResumeToken 读 o.sessionID');
    eq(cli.extractResumeToken?.({ sessionID: 42 }), null, '1-27 非字符串 sessionID 返回 null');
    eq(cli.extractResumeToken?.({}), null, '1-28 没有 sessionID 返回 null');
  }

  eq(deveco.models, ['deveco/GLM-5.3', 'deveco/DeepSeek-V4.1-Flash-1017'],
    '1-29 只列实测过的两个免费通道模型');
  eq(deveco.defaultModel, 'deveco/GLM-5.3', '1-30 默认模型在清单里');
  eq(deveco.authFiles, ['.config/deveco/token.enc', '.local/share/deveco/auth.json'],
    '1-31 凭据文件按实测位置登记');
  eq(deveco.updateSource, { kind: 'npm', pkg: '@deveco/deveco-code' },
    '1-32 更新源是 npm 包');
  eq(deveco.login?.command, 'deveco', '1-33 登录引导的命令');
  eq(deveco.login?.args, ['auth', 'login'], '1-34 登录引导的参数（deveco auth login）');
  ok(agentAcceptsModel('deveco'), '1-35 认 -m ⇒ 界面可以给模型选择（不是假控件）');
  eq(deveco.probeBudgetMs, 15000,
    '1-36 版本探测预算 15s（.cmd→node→JS 三层冷启动，默认 3s 会误标未知）');
}

/* ═════════════════ [2] mapper 复用 ═════════════════ */
section('[2] mapper 复用：引用相等，不是「行为相似」');
ok(typeof createOpenCodeMapper === 'function', '2-1 createOpenCodeMapper 是导出的函数');
/* 引用相等必须用 `===` 直接比：`JSON.stringify(fn)` 两侧都是 undefined，
   走 eq() 会把「两个不同的函数」判成相等 —— 那是标准的假绿。 */
ok(
  deveco?.cli?.createMapper === createOpenCodeMapper,
  '2-2 deveco 引用的是同一个 mapper 工厂（引用相等，不是行为相似）'
);
ok(
  opencode?.cli?.createMapper === createOpenCodeMapper,
  '2-3 opencode 也引用它（没留第二份内联）'
);

{
  // 源码层再钉一次「只有一份实现」：剥注释后 `case 'tool_use'` 只许出现一次，
  // 且 `createMapper:` 的两处都是引用而非箭头函数。
  const src = stripComments(read('server/agents/definitions.ts'));
  ok(src.length > 0, '2-4a definitions.ts 可读（否则下面全是假绿）');
  const toolUseCases = (src.match(/case 'tool_use':/g) ?? []).length;
  eq(toolUseCases, 1, '2-4 剥注释后 case tool_use 只有一份（复用，不是复制）');
  // 只认「opencode 那种内联箭头 mapper」：`() => (obj) => …`。
  // 别的 Agent 用 `() => createXxxMapper()` 是正常写法，不能一并判红。
  const inlineMappers = (src.match(/createMapper:\s*\(\)\s*=>\s*\(obj\)\s*=>/g) ?? []).length;
  eq(inlineMappers, 0, '2-5 没有残留的内联 createMapper: () => (obj) => 写法');
  const reused = (src.match(/createMapper:\s*createOpenCodeMapper/g) ?? []).length;
  eq(reused, 2, '2-6 源码里恰好两处引用 createOpenCodeMapper（opencode + deveco）');
}

if (deveco?.cli?.createMapper) {
  const mapper = deveco.cli.createMapper();
  eq(mapper(FIXTURE_RAW[0]), null, '2-7 step_start 行 → null（不产生界面事件）');
  eq(mapper(FIXTURE_RAW[1]), { type: 'text', content: 'OK' }, '2-8 实测 text 行 → 正文 OK');
  eq(
    mapper(FIXTURE_RAW[2]),
    { type: 'usage', tokens: 4, cost: 0 },
    '2-9 实测 step_finish 行 → usage{tokens:4,cost:0}'
  );
  // mapper 的 reasoning 能力已在 2026-12-15 真跑中实际走到（deveco/GLM-5.3），
  // 清单也已声明 thinking —— 能力与声明两边对齐。
  eq(
    mapper({ type: 'reasoning', part: { text: '想一下' } }),
    { type: 'thinking', content: '想一下' },
    '2-10 reasoning 行映射成 thinking（GLM-5.3 实测会发，清单已声明）'
  );
}

/* ═════════════════ [3] 事件契约（实测夹具） ═════════════════ */
section('[3] 事件契约：实测 JSONL 夹具（2026-12-13 真跑）');
eq(FIXTURE_RAW.length, 3, '3-1 夹具恰好三行（step_start / text / step_finish）');
eq(
  FIXTURE_RAW.map(x => x.type),
  ['step_start', 'text', 'step_finish'],
  '3-2 事件序列与实测一致'
);
ok(
  FIXTURE_RAW.every(x => x.sessionID === FIXTURE_SESSION_ID),
  '3-3 每行都带同一个 sessionID（续接 token 的来源）'
);
ok(
  FIXTURE_RAW.every(x => !('reasoning' in (x.part ?? {}) && x.type === 'reasoning')),
  '3-4 2026-12-13 夹具里没有 reasoning 行（那份夹具用的模型没发；GLM-5.3 会发）'
);
{
  const mapper = deveco?.cli?.createMapper?.();
  ok(typeof mapper === 'function', '3-4a 能从 deveco 取到 mapper（否则下面几条没意义）');
  const produced: any[] = [];
  if (typeof mapper === 'function') {
    for (const line of FIXTURE_RAW) {
      const out = mapper(line);
      if (Array.isArray(out)) produced.push(...out);
      else if (out) produced.push(out);
    }
  }
  eq(produced.map(e => e.type), ['text', 'usage'], '3-5 整条流只产出 text + usage 两种事件');
  eq(produced[0]?.content, 'OK', '3-6 正文内容与实测一致');
  const finish = FIXTURE_RAW[2].part.tokens;
  eq(
    produced[1]?.tokens,
    finish.input + finish.output + finish.reasoning,
    '3-7 tokens = input+output+reasoning（1+3+0=4）'
  );
  eq(produced[1]?.cost, 0, '3-8 cost=0 原样透传（免费通道也有费用事件）');
}

/* ═════════════════ [4] 图标与安装登记 ═════════════════ */
section('[4] 图标与安装登记');
{
  const logoRel = 'src/assets/agent-logos/deveco.png';
  const logoPath = path.join(ROOT, logoRel);
  ok(fs.existsSync(logoPath), '4-1 官方 PNG 资源在位', logoRel);
  if (fs.existsSync(logoPath)) {
    const buf = fs.readFileSync(logoPath);
    ok(buf.length > 10_000, '4-2 资源不是空壳', `${buf.length} B`);
    ok(
      buf[0] === 0x89 && buf.subarray(1, 4).toString('latin1') === 'PNG',
      '4-3 真的是 PNG（扩展名不许骗人）'
    );
    const w = buf.readUInt32BE(16);
    const h = buf.readUInt32BE(20);
    ok(w >= 128 && h >= 128, '4-4 分辨率够头像用（≥128px）', `${w}×${h}`);
  }

  const logosSrc = stripComments(read('src/agentLogos.ts'));
  ok(logosSrc.length > 0, '4-5a agentLogos.ts 可读');
  ok(/deveco\.png/.test(logosSrc), '4-5 引入了 deveco.png（不是只有文件没接线）');
  const entry = logosSrc.match(/deveco:\s*\{[\s\S]*?\n {2}\}/);
  ok(Boolean(entry), '4-6 AGENT_LOGOS 里有 deveco 条目');
  if (entry) {
    const e = entry[0];
    ok(/tile:\s*'none'/.test(e), "4-7 tile:'none'（图标自带圆角底，不叠浅色底衬）");
    ok(/fit:\s*'cover'/.test(e), "4-8 fit:'cover'（铺满裁圆）");
    ok(/hex:\s*'#[0-9A-Fa-f]{6}'/.test(e), '4-9 hex 是合法色值');
    ok(/source:\s*'[^']*(huawei|gitcode)/i.test(e),
      '4-10 source 写的是官方出处（华为官网 / 官方仓库），不是随手一张图');
  }
  eq(deveco?.descriptor.icon, 'deveco', '4-11 descriptor.icon 指向已登记的 key');
  {
    // 静态解析 AGENT_LOGOS 的 key 集合：icon 写了但没登记 = 静默退回首字母兜底。
    const keys = new Set(
      [...logosSrc.matchAll(/^ {2}'?([a-z0-9-]+)'?: \{/gm)].map(m => m[1] as string)
    );
    ok(keys.size > 0, '4-12a 能解析出 AGENT_LOGOS 的 key 集合');
    ok(
      Boolean(deveco?.descriptor.icon) && keys.has(deveco!.descriptor.icon as string),
      '4-12 descriptor.icon 在 AGENT_LOGOS 里真的有对应条目',
      [...keys].join(',')
    );
  }

  const install = deveco?.descriptor.install;
  ok(Boolean(install), '4-13 descriptor.install 已由 INSTALL_INFO 合并进来');
  if (install) {
    eq(install.method, 'npm', '4-14 安装方式是 npm');
    eq(install.pkg, '@deveco/deveco-code', '4-15 官方包名');
    ok((install.command ?? '').includes('@deveco/deveco-code'),
      '4-16 命令里出现包名（改包名时漏改命令会在这里红）');
    eq(install.requires, 'node', '4-17 前置条件是 node');
    const host = install.url ? new URL(install.url).host : '';
    eq(host, 'gitcode.com', '4-18 链接指向官方仓库（华为 OpenHarmony SIG 的 GitCode）');
    ok((INSTALL_HOSTS as readonly string[]).includes(host),
      '4-19 主机在 INSTALL_HOSTS 白名单里');
    eq(install.checkedAt, '2026-12-13', '4-20 核实日期可追溯');
  }
}

/* ═════════════════ [4b] npm 垫片：无扩展名 node 入口 ═════════════════
 * 打包预览实测（2026-12-13 22:4x）：deveco 在列表里能显示官方 logo，但状态是
 * 「需要修复 · 无法解析该命令的启动垫片」，版本未上报。根因不是 deveco 定义，
 * 而是 probe.ts 的两支垫片正则都要求扩展名：deveco 的 npm 垫片指向
 * `node_modules\@deveco\deveco-code\bin\deveco`（无后缀的 node 脚本）。
 *
 * 这里用**夹具**复现那条垫片的形态，不依赖本机装没装 deveco。
 * 期望值全部手写，不从被测模块派生（§34）。
 * ═══════════════════════════════════════════════════════════════════ */
section('[4b] 无扩展名 npm 入口：能解析，且不许放宽成「随便认」');
{
  const { resolveLaunchTarget, isUnresolvedShim } =
    await import('../server/agents/probe.js');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'opc-deveco-shim-'));
  try {
    const entryAbs = path.join(
      tmp, 'node_modules', '@deveco', 'deveco-code', 'bin', 'deveco'
    );
    fs.mkdirSync(path.dirname(entryAbs), { recursive: true });
    fs.writeFileSync(entryAbs, '#!/usr/bin/env node\nconsole.log("fixture");\n');

    // 逐字照抄 deveco.cmd 的关键行：%dp0% 引用 + 无扩展名 bin
    const shimLines = [
      '@ECHO off', 'GOTO start', ':find_dp0', 'SET dp0=%~dp0', 'EXIT /b',
      ':start', 'SETLOCAL', 'CALL :find_dp0',
      'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@deveco\\deveco-code\\bin\\deveco" %*',
      '',
    ];
    const shimAbs = path.join(tmp, 'deveco.cmd');
    fs.writeFileSync(shimAbs, shimLines.join('\r\n'));

    const target = resolveLaunchTarget(shimAbs);
    ok(!isUnresolvedShim(target, shimAbs),
      '4b-1 无扩展名 node 入口不再被判「无法解析垫片」');
    ok(target.command !== shimAbs,
      '4b-2 启动目标不是 .cmd 本身（直接 spawn .cmd 会 EINVAL）');
    eq(target.prefixArgs, [entryAbs],
      '4b-3 入口正是垫片指向的那个无扩展名文件');
    ok(/\bnode(\.exe)?$/i.test(path.basename(target.command)),
      '4b-4 用 node 当解释器（不是 Electron 主程序裸跑）', target.command);
    ok(!target.env || target.env.ELECTRON_RUN_AS_NODE === '1',
      '4b-5 若解释器只能落到 Electron，必须声明 node 模式');

    // 负对照：同样无扩展名，但不是 node 脚本 —— 不许被顺手当成入口
    const notNodeAbs = path.join(path.dirname(entryAbs), 'notnode');
    fs.writeFileSync(notNodeAbs, '#!/bin/sh\necho hi\n');
    const badShimAbs = path.join(tmp, 'bad.cmd');
    fs.writeFileSync(badShimAbs, shimLines.join('\r\n').replace(/bin\\deveco/g, 'bin\\notnode'));
    const badTarget = resolveLaunchTarget(badShimAbs);
    ok(isUnresolvedShim(badTarget, badShimAbs),
      '4b-6 负对照：无扩展名但非 node 脚本仍判不可解析（shebang 判据没被放宽）');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/* ═════════════════ [5] 反向探针（真退版本） ═════════════════ */
if (!WITH_PROBE) {
  console.log('\n— [5] 反向探针：已按 --no-probe 跳过（子进程调用）');
} else {
  section('[5] 反向探针：把 mapper 的 case text 改成 return null，必须变红');
  const target = path.join(ROOT, 'server', 'agents', 'definitions.ts');
  const backup = fs.readFileSync(target, 'utf8');
  const ANCHOR = [
    "      case 'text': {",
    '        const t = o.part?.text;',
    "        return typeof t === 'string' && t ? { type: 'text', content: t } : null;",
    '      }',
  ].join('\n');
  const MUTANT = ["      case 'text': {", '        return null;', '      }'].join('\n');
  const hits = backup.split(ANCHOR).length - 1;
  ok(hits === 1, '5-0 变异锚点在源码里唯一（否则探针改错地方）', `命中 ${hits} 处`);

  const runGate = () =>
    spawnSync('npx', ['tsx', SELF, '--no-probe'], {
      cwd: ROOT,
      shell: true,
      encoding: 'utf8',
      timeout: 240_000,
      env: { ...process.env, NODE_OPTIONS: '' },
    });

  if (hits !== 1) {
    ok(false, '5-1 跳过变异（锚点不唯一，探针无效）');
  } else {
    let red: ReturnType<typeof runGate> | null = null;
    try {
      fs.writeFileSync(target, backup.replace(ANCHOR, MUTANT), 'utf8');
      red = runGate();
    } finally {
      fs.writeFileSync(target, backup, 'utf8');
    }
    const redOut = `${red?.stdout ?? ''}${red?.stderr ?? ''}`;
    ok(red !== null && red.status !== 0, '5-1 变异后闸门退出码非 0',
      `status=${String(red?.status)}`);
    // 精确到「哪几条红了」：正文映射那两条必须红，否则探针打偏了
    ok(/✗ 2-8 实测 text 行 → 正文 OK/.test(redOut),
      '5-2 [2] 的 text 映射断言变红（探针打中的是复用路径）');
    ok(/✗ 3-5 整条流只产出 text \+ usage 两种事件/.test(redOut) ||
       /✗ 3-6 正文内容与实测一致/.test(redOut),
      '5-3 [3] 的夹具断言也变红（实测夹具真的在验行为）');
    if (red?.status !== 0 && /✗ 2-8/.test(redOut)) {
      console.log('  ✓ 探针有效：真退版本后 [2][3] 按预期变红');
      total++;
    }

    const green = runGate();
    ok(green.status === 0, '5-4 恢复后闸门重新全绿', `status=${String(green.status)}`);
    ok(/全绿/.test(`${green.stdout ?? ''}`), '5-5 恢复后打印全绿');
    ok(
      fs.readFileSync(target, 'utf8') === backup,
      '5-6 源码已逐字恢复（探针不留痕迹）'
    );
  }
}

/* ═════════════════ 收尾 ═════════════════ */
if (failures.length) {
  console.error(`\n[deveco-integration] ✗ ${failures.length}/${total} 失败`);
  for (const f of failures) console.error('  - ' + f);
  process.exit(1);
}
console.log(`\n[deveco-integration] ✓ ${total}/${total} 全绿`);
