/**
 * Agent 子代理目录闸门（B6）。
 *
 * ## 口径
 *
 * [1] 的样本是 **2026-12-10 本机 qwen 1.0.0-preview 的实测原文**（A 级），
 * 期望值手写，不从被测函数派生 —— 同源期望会静默假绿。
 * [2] 用假 CLI 子进程真跑一次，读它记下的 argv 自证「发的是 agents list」。
 * [3] 静态契约：路由真注册、白名单前后端同源、shared 文件不碰 node:。
 *
 * ## 反向探针
 *
 *   · 把 ENTRY_RE 的前导空格要求去掉 ⇒ [1] 的分组标题被当条目，变红；
 *   · 把 `catalogUnreadable` 改成恒 false ⇒ [1] 变红；
 *   · 把 `listAgentSubagents` 的能力门去掉 ⇒ [2] 变红。
 *
 * 运行：npx tsx scripts/verify-agent-subagents.ts
 */
import { spawn } from 'node:child_process';
import { readChatRouteSources } from './lib/chat-source.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  SUBAGENT_CATALOG_AGENT_IDS,
  agentSupportsSubagentCatalog,
  catalogUnreadable,
  defsCollideWithCatalog,
  normalizeCustomSubagentDef,
  normalizeCustomSubagentDefs,
  parseAgentSubagentList,
  serializeAgentsFlag,
  subagentCatalogCommand,
  subagentNames,
  subagentPersona,
} from '../shared/agent-subagents.js';
import {
  listAgentSubagents,
  resolveDispatchTarget,
  resolveDispatchTargetChecked,
  SubagentCatalogError,
} from '../server/agent-subagents.js';
import { listCustomSubagents, saveCustomSubagents } from '../server/subagent-defs.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

let pass = 0;
const failures: string[] = [];
function ok(cond: boolean, label: string, detail = ''): void {
  if (cond) {
    pass += 1;
    console.log(`  ✓ ${label}`);
  } else {
    failures.push(label);
    console.error(`  ✗ ${label}${detail ? `\n      实际: ${detail}` : ''}`);
  }
}
function eq(actual: unknown, expected: unknown, label: string): void {
  ok(Object.is(actual, expected), label, `${JSON.stringify(actual)} vs ${JSON.stringify(expected)}`);
}
function stripComments(rel: string): string {
  return fs
    .readFileSync(path.join(ROOT, rel), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
}

/** 实测原文（qwen agents list，本机 1.0.0-preview）。 */
const SAMPLE = [
  '4 active agents',
  '',
  'Built-in:',
  '  Explore · Inherit',
  '  general-purpose · Inherit',
  '  Plan · Inherit',
  '  statusline-setup · Inherit',
].join('\n');

console.log('\n[1] 解析：只认实测形状，坏行计数不静默吞');
{
  const c = parseAgentSubagentList(SAMPLE);
  eq(c.reportedCount, 4, '1-1 Agent 报的总数被读出来');
  eq(c.entries.length, 4, '1-2 四条都解析到了');
  eq(c.entries[0].name, 'Explore', '1-3 第一条名字');
  eq(c.entries[0].source, 'Built-in', '1-4 分组标题归到 source');
  eq(c.entries[0].model, 'Inherit', '1-5 · 后面的模型标注');
  eq(c.dropped, 0, '1-6 干净样本没有丢弃行');
  eq(c.rawLines, 6, '1-7 非空行计数（自检解析器真读过）');
  eq(
    subagentNames(c).join(','),
    'Explore,general-purpose,Plan,statusline-setup',
    '1-8 名字顺序与实测一致'
  );
  eq(
    subagentNames(parseAgentSubagentList(SAMPLE.replace('· Inherit', '')))[0],
    'Explore',
    '1-9 没有 · 标注时也能读'
  );

  const bad = parseAgentSubagentList('2 active agents\n\nBuilt-in:\n  Explore · Inherit\n  ??? nonsense\n');
  eq(bad.dropped, 1, '1-10 坏行计数（不是静默跳过）');
  eq(bad.entries.length, 1, '1-11 好行照常出来');
  eq(catalogUnreadable(parseAgentSubagentList('random noise')), true, '1-12 全坏 ⇒ unreadable');
  eq(catalogUnreadable(parseAgentSubagentList('')), false, '1-13 空输出 ≠ 读不出来（可能是真没有）');
  eq(parseAgentSubagentList(null).entries.length, 0, '1-14 非字符串输入不抛');
  eq(catalogUnreadable(parseAgentSubagentList(123)), false, '1-15 非字符串不算「格式变了」');

  const crlf = parseAgentSubagentList(SAMPLE.replace(/\n/g, '\r\n'));
  eq(crlf.entries.length, 4, '1-16 CRLF 不影响解析（Windows 实测）');
}

console.log('\n[2] 真链路：假 CLI 进程上跑一遍');
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'subagents-stub-'));
  const argvLog = path.join(dir, 'argv.json');
  const script = path.join(dir, 'stub.cjs');
  fs.writeFileSync(
    script,
    [
      "const fs = require('node:fs');",
      `fs.writeFileSync(${JSON.stringify(argvLog)}, JSON.stringify(process.argv.slice(2)));`,
      `process.stdout.write(${JSON.stringify(SAMPLE)} + '\\n');`,
    ].join('\n'),
    'utf8'
  );
  const r = await listAgentSubagents('qwen', {
    spawnChild: args =>
      spawn(process.execPath, [script, ...args], { stdio: ['ignore', 'pipe', 'pipe'] }),
  });
  eq(r.entries.length, 4, '2-1 真跑一次拿到四条');
  eq(r.agentId, 'qwen', '2-2 agentId 原样带回');
  eq(r.command, 'qwen agents list', '2-3 可访问命令名（不泄露本机绝对路径）');
  const argv = JSON.parse(fs.readFileSync(argvLog, 'utf8')) as string[];
  eq(JSON.stringify(argv), JSON.stringify(['agents', 'list']), '2-4 发的确实是 agents list');

  // 白名单外的 Agent 一律不 spawn
  let code = '';
  try {
    await listAgentSubagents('kimicli', {
      spawnChild: () => {
        throw new Error('不该 spawn');
      },
    });
  } catch (err) {
    code = err instanceof SubagentCatalogError ? err.code : 'wrong-type';
  }
  eq(code, 'not-supported', '2-5 白名单外 ⇒ not-supported（连进程都不起）');

  // 非零退出码 ⇒ protocol（不能把错误输出当成空目录）
  const failScript = path.join(dir, 'fail.cjs');
  fs.writeFileSync(failScript, "process.stderr.write('boom'); process.exit(7);", 'utf8');
  let protocol = '';
  try {
    await listAgentSubagents('qwen', {
      spawnChild: () =>
        spawn(process.execPath, [failScript], { stdio: ['ignore', 'pipe', 'pipe'] }),
    });
  } catch (err) {
    protocol = err instanceof SubagentCatalogError ? err.code : 'wrong-type';
  }
  eq(protocol, 'protocol', '2-6 非零退出码 ⇒ protocol（不把失败说成「没有子代理」）');

  // 超时 ⇒ timeout（HTTP 请求不能永久挂着）
  const hangScript = path.join(dir, 'hang.cjs');
  fs.writeFileSync(hangScript, 'setTimeout(() => {}, 3000);', 'utf8');
  let timeout = '';
  try {
    await listAgentSubagents('qwen', {
      budgetMs: 200,
      spawnChild: () =>
        spawn(process.execPath, [hangScript], { stdio: ['ignore', 'pipe', 'pipe'] }),
    });
  } catch (err) {
    timeout = err instanceof SubagentCatalogError ? err.code : 'wrong-type';
  }
  eq(timeout, 'timeout', '2-7 超预算 ⇒ timeout（不无限挂着）');
}

console.log('\n[3] 静态契约');
{
  const shared = stripComments('shared/agent-subagents.ts');
  ok(!/from\s+['"]node:/.test(shared), '3-1 shared 文件不碰 node: 导入（浏览器要用）');
  eq(
    SUBAGENT_CATALOG_AGENT_IDS.join(','),
    'qwen',
    '3-2 白名单只收有 A 级证据的 qwen'
  );
  eq(agentSupportsSubagentCatalog('qwen'), true, '3-3 qwen 支持');
  eq(agentSupportsSubagentCatalog('hermes'), false, '3-4 ACP 的 hermes 不支持（不猜）');
  eq(subagentCatalogCommand('qwen'), 'qwen', '3-5 命令名与 id 同源');
  eq(subagentCatalogCommand('nope'), null, '3-6 白名单外没有命令名');

  const server = stripComments('server/agent-subagents.ts');
  ok(
    server.includes('agentSupportsSubagentCatalog') && server.includes('subagentCatalogCommand'),
    '3-7 服务端用 shared 白名单，不另写一份 id'
  );
  const route = stripComments('server/routes/agent-subagents.ts');
  ok(
    route.includes("get('/api/agents/:agentId/subagents'"),
    '3-8 目录路由真注册'
  );
  ok(
    route.includes("get('/api/agents/:agentId/subagents/defs'") &&
      route.includes("put('/api/agents/:agentId/subagents/defs'"),
    '3-8b 定义读写两条路由真注册'
  );
  // 这里读原文 + 锚行首：stripComments 的块注释正则会被 index.ts 里的
  // 长注释块吃到注册行（历史教训：正则别跨整块文本），锚行首还能排除 import 行。
  const index = fs.readFileSync(path.join(ROOT, 'server/index.ts'), 'utf8');
  ok(/\nregisterAgentSubagentRoutes\(app\);/.test(index), '3-9 路由真挂进服务端');
  const header = stripComments('src/components/ChatHeader.tsx');
  ok(
    header.includes('data-chat-subagents') && header.includes('agentSupportsSubagentCatalog'),
    '3-10 前端入口与服务端共用同一份白名单'
  );
}

console.log('\n[4] B7 定义校验与 --agents 序列化');
{
  const good = { name: 'my-reviewer', description: 'Reviews code', prompt: 'You review code' };
  eq(normalizeCustomSubagentDef(good).ok, true, '4-1 合法定义通过');
  eq(normalizeCustomSubagentDef({ ...good, name: '' }).ok, false, '4-2 空名字拒绝');
  eq(normalizeCustomSubagentDef({ ...good, name: 'Upper' }).ok, false, '4-3 大写开头拒绝（CLI 标识符）');
  eq(normalizeCustomSubagentDef({ ...good, name: 'has space' }).ok, false, '4-4 空格拒绝');
  eq(normalizeCustomSubagentDef({ ...good, description: '' }).ok, false, '4-5 空描述拒绝');
  eq(normalizeCustomSubagentDef({ ...good, prompt: '' }).ok, false, '4-6 空提示词拒绝');
  eq(normalizeCustomSubagentDef({ ...good, prompt: 'x'.repeat(8001) }).ok, false, '4-7 超长提示词拒绝');
  eq(normalizeCustomSubagentDef(null).ok, false, '4-8 非对象拒绝');

  const list = [good, { ...good, name: 'a-second', description: 'Second', prompt: 'Second prompt' }];
  eq(normalizeCustomSubagentDefs(list).ok, true, '4-9 非空清单通过');
  eq(normalizeCustomSubagentDefs([]).ok, true, '4-10 空清单合法（= 不发 flag）');
  eq(normalizeCustomSubagentDefs(null).ok, false, '4-11 非数组拒绝（与「没定义」分开）');
  eq(
    normalizeCustomSubagentDefs([good, { ...good }]).ok,
    false,
    '4-12 重名拒绝（JSON 键会静默覆盖）'
  );
  eq(
    normalizeCustomSubagentDefs(Array.from({ length: 13 }, (_, i) => ({ ...good, name: `n-${i}` }))).ok,
    false,
    '4-13 超上限拒绝'
  );

  // 手写期望值，不从被测函数派生（同源期望 = 假绿）
  const flag = serializeAgentsFlag(list);
  eq(
    flag,
    '{"a-second":{"description":"Second","prompt":"Second prompt"},"my-reviewer":{"description":"Reviews code","prompt":"You review code"}}',
    '4-14 序列化形状 = 实测 schema，且按名字排序'
  );
  eq(serializeAgentsFlag([]), '{}', '4-15 空清单序列化为空对象');
  eq(
    defsCollideWithCatalog([{ ...good, name: 'Explore' }], ['Explore', 'Plan']).join(','),
    'Explore',
    '4-16 与内置子代理重名被识别（覆盖原生定义）'
  );
  eq(defsCollideWithCatalog([good], ['Explore']).length, 0, '4-17 不重名时无碰撞');
}

console.log('\n[5] B7 真落盘：独立进程 + 独立 OPC_DATA_DIR，不碰真实 data/');
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'subagent-defs-'));
  const script = path.join(tmp, 'roundtrip.mjs');
  fs.writeFileSync(
    script,
    [
      // Windows 上 ESM 绝对路径必须是 file:// URL（B4 实测：C:\... 会被当成协议名）
      `import { saveCustomSubagents, listCustomSubagents } from ${JSON.stringify('file:///' + path.join(ROOT, 'server/subagent-defs.ts').replace(/\\/g, '/'))};`,
      `const defs = [{ name: 'probe-a', description: 'A', prompt: 'Do A' }];`,
      `const saved = saveCustomSubagents('qwen', defs);`,
      `const read = listCustomSubagents('qwen');`,
      `process.stdout.write(JSON.stringify({ saved: saved.ok, read }));`,
    ].join('\n'),
    'utf8'
  );
  const r = spawn(process.execPath, ['--import', 'tsx', script], {
    env: { ...process.env, OPC_DATA_DIR: tmp },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let out = '';
  let err = '';
  r.stdout.on('data', (b: Buffer) => (out += b.toString()));
  r.stderr.on('data', (b: Buffer) => (err += b.toString()));
  const code = await new Promise<number>(resolve => r.on('exit', c => resolve(c ?? -1)));
  let parsed: { saved?: boolean; read?: Array<{ name: string }> } = {};
  try {
    parsed = JSON.parse(out);
  } catch {
    /* 下面断言会报出来 */
  }
  eq(code, 0, '5-1 独立进程正常退出', err.slice(-300));
  eq(parsed.saved, true, '5-2 保存成功');
  eq(parsed.read?.[0]?.name, 'probe-a', '5-3 写后读回一致（真落盘，不是只改内存缓存）');
  const onDisk = path.join(tmp, 'subagent-defs.json');
  ok(fs.existsSync(onDisk), '5-4 定义真写进 subagent-defs.json');
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log('\n[6] B7 下发链静态契约');
{
  const defs = stripComments('server/agents/definitions.ts');
  ok(defs.includes("import { serializeAgentsFlag }"), '6-1 buildArgs 文件引入序列化函数');
  ok(defs.includes("args.push('--agents', serializeAgentsFlag(ctx.customSubagents))"), '6-2 qwen buildArgs 真下发 --agents');
  ok(/customSubagents:\s*true/.test(defs), '6-3 qwen CliSpec 声明原生能力（不是靠 agentId 硬编码）');
  ok(
    defs.indexOf("customSubagents: true") > defs.indexOf("id: 'qwen'") &&
      defs.includes('appendSystemPrompt: true'),
    '6-4 声明在 qwen 条目内（与 appendSystemPrompt 同源）'
  );
  const ctx = stripComments('server/engine/types.ts');
  ok(/customSubagents\?:.*CustomSubagentDef/.test(ctx), '6-5 OpenContext 带 customSubagents');
  const chat = readChatRouteSources().replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  ok(chat.includes('customSubagents: listCustomSubagents(agentId)'), '6-6 chat 按 agentId 填定义');
  const port = stripComments('server/engine/ports/cli.ts');
  ok(port.includes('customSubagents: ctx.customSubagents'), '6-7 CLI 端口把定义传给 buildArgs');
  const route = stripComments('server/routes/agent-subagents.ts');
  ok(
    route.includes("get('/api/agents/:agentId/subagents/defs'") &&
      route.includes("put('/api/agents/:agentId/subagents/defs'"),
    '6-8 定义的 GET/PUT 路由真注册'
  );
  ok(
    /defsCollideWithCatalog/.test(
      stripComments('src/components/AgentSubagentsPanel.tsx')
    ),
    '6-9 前端在保存前拦「与内置子代理重名」（覆盖原生定义）'
  );
}

console.log('\n[7] B8 派发入口：人设与目标解析');
{
  const custom = subagentPersona({
    name: 'reviewer',
    description: '审代码',
    prompt: '只挑 P0',
    source: 'custom',
  });
  ok(custom.includes('「reviewer」'), '7-1 人设点明身份（名字进提示）');
  ok(custom.includes('职责：审代码'), '7-2 职责描述进人设');
  ok(custom.includes('只挑 P0'), '7-3 自定义定义的提示词真进人设');
  ok(
    custom.includes('只完成用户交办的这一件事'),
    '7-4 人设收口（不许转派 / 不许扩散）'
  );
  const catalogPersona = subagentPersona({ name: 'Explore', source: 'catalog' });
  ok(!catalogPersona.includes('职责：'), '7-5 目录项没有描述时不编一段出来');
  ok(catalogPersona.includes('「Explore」'), '7-6 目录项仍点明身份');

  // 目标解析：白名单 / 名字形状 / 两条来源
  eq(resolveDispatchTarget('codex', { name: 'reviewer' }), null, '7-7 非白名单 Agent 一律拒绝');
  const checkedBad = await resolveDispatchTargetChecked('codex', { name: 'reviewer' });
  eq(checkedBad.ok, false, '7-7b 带校验的版本同样拒绝（且不 spawn 任何进程）');
  eq(resolveDispatchTarget('qwen', { name: '../etc' }), null, '7-8 路径样式的名字拒绝');
  eq(resolveDispatchTarget('qwen', { name: 'A B' }), null, '7-9 含空格的名字拒绝');
  eq(resolveDispatchTarget('qwen', null), null, '7-10 缺参数返回 null（调用方 400）');
  // 随机名保证不会撞上本机真定义（有真定义时会走 custom 分支，断言就不成立了）
  const probe = `probe-${Date.now().toString(36)}`;
  const t = resolveDispatchTarget('qwen', { name: probe, description: ' 扫目录 ' });
  eq(t?.source, 'catalog', '7-11 库里没有同名定义 → catalog 分支');
  eq(t?.description, '扫目录', '7-12 目录项描述去空白后带上');
  eq(t?.prompt, undefined, '7-13 目录项不伪造提示词');
  const longDesc = resolveDispatchTarget('qwen', { name: probe, description: 'x'.repeat(400) });
  eq(longDesc?.description?.length, 240, '7-14 前端回传的描述按 240 截断');

  // 静态契约：人设真进系统提示、归因真进事件与库
  const chat = readChatRouteSources().replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  ok(chat.includes('resolveDispatchTargetChecked(agentId, rawSubagent)'), '7-15 chat 解析派发目标');
  const srv = stripComments('server/agent-subagents.ts');
  ok(
    srv.includes('resolveDispatchTargetChecked') &&
      srv.includes('const catalog = await listAgentSubagents(agentId);'),
    '7-15b 目录项派发前真跑一次目录校验（不信任前端回传）'
  );
  ok(
    /catch[\s\S]{0,200}无法确认[\s\S]{0,200}放行/.test(srv) ||
      srv.includes('按无法确认放行'),
    '7-15c 校验起不来时按「无法确认」放行（环境故障 ≠ 输入错误）'
  );
  ok(
    /dispatchTarget \? subagentPersona\(dispatchTarget\) : ''/.test(chat),
    '7-16 人设拼进 systemAppend（不塞进用户这句话）'
  );
  ok(
    /e\.type === 'run_start'[\s\S]{0,200}subagent: \{ name: dispatchTarget\.name/.test(chat),
    '7-17 run_start 带上子代理归因'
  );
  ok(chat.includes('subagent_name: dispatchTarget?.name ?? null'), '7-18 归因落库（刷新后还在）');
  const db = stripComments('server/db.ts');
  ok(
    db.includes("ensureColumn('messages', 'subagent_name', 'subagent_name TEXT')"),
    '7-19 老库迁移补列'
  );
  const hook = stripComments('src/hooks/useChat.ts');
  ok(hook.includes('newChatOptions?.subagent ? { subagent: newChatOptions.subagent }'), '7-20 前端发 subagent 字段');
  ok(
    /data\.subagent && typeof data\.subagent\.name === 'string'/.test(hook),
    '7-21 流式期间读 run_start.subagent 打标'
  );
  const msgs = stripComments('src/components/ChatMessages.tsx');
  ok(msgs.includes('data-msg-subagent={message.subagentName}'), '7-22 气泡渲染子代理徽标');
  const panel = stripComments('src/components/AgentSubagentsPanel.tsx');
  ok(panel.includes('data-subagents-dispatch='), '7-23 面板有派发入口（目录项）');
  ok(panel.includes('data-subagents-dispatch-run'), '7-24 派发弹窗有提交按钮');
  ok(
    stripComments('src/App.tsx').includes('sendMessage(task, { subagent: target })'),
    '7-25 派发走正常一轮对话（不另开执行路径）'
  );
}

console.log(`\n[RESULT] ${pass} passed, ${failures.length} failed`);
if (failures.length) {
  console.log('失败项：');
  failures.forEach(f => console.log(`  - ${f}`));
  process.exit(1);
}
