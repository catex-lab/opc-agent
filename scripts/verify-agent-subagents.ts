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
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  SUBAGENT_CATALOG_AGENT_IDS,
  agentSupportsSubagentCatalog,
  catalogUnreadable,
  parseAgentSubagentList,
  subagentCatalogCommand,
  subagentNames,
} from '../shared/agent-subagents.js';
import { listAgentSubagents, SubagentCatalogError } from '../server/agent-subagents.js';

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
    '3-8 路由真注册'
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

console.log(`\n[RESULT] ${pass} passed, ${failures.length} failed`);
if (failures.length) {
  console.log('失败项：');
  failures.forEach(f => console.log(`  - ${f}`));
  process.exit(1);
}
