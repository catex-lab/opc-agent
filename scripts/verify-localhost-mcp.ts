/**
 * C6：localhost MCP 出口闸门（2026-11-30）。
 *
 * ## 守的是什么
 *
 * 外部 agent（本机 Claude Code 等）能把任务委派给 OPC，但：
 *   1. 出口默认关，设置页显式打开才生效；
 *   2. 只认 harness token，无 token / 错 token 一律 401；
 *   3. 只监听回环地址，不新开公网端口、不引入 OAuth；
 *   4. 工具真走现有 /api/sessions + /api/chat，不是另一套自研编排。
 *
 * ## 假绿陷阱
 *
 *   - 只测纯函数不测真服务端：路由没挂 / token 守卫没接也会绿。
 *   - 只测 tools/list 不测 tools/call：委派路径只是摆设。
 *   - 关掉开关后仍可调用：默认安全承诺落空。
 *
 * 运行：npx tsx scripts/verify-localhost-mcp.ts
 */
import './lib/temp-data-dir.js';

import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel: string) => {
  const p = path.join(ROOT, rel);
  return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '';
};
const stripComments = (s: string) =>
  s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

const failures: string[] = [];
let total = 0;
function ok(cond: boolean, label: string, detail?: unknown) {
  total++;
  const d = detail === undefined ? '' : ` —— ${String(detail)}`;
  if (!cond) {
    failures.push(label + d);
    console.log(`  ✗ ${label}${d}`);
  } else console.log(`  ✓ ${label}`);
}
function eq(actual: unknown, expected: unknown, label: string) {
  total++;
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) {
    failures.push(`${label}（实际 ${a}，期望 ${e}）`);
    console.log(`  ✗ ${label}\n      实际: ${a}\n      期望: ${e}`);
  } else console.log(`  ✓ ${label}`);
}

let rpc: any = null;
try {
  rpc = await import('../shared/mcp-exit.js');
  ok(true, '0-0 MCP 出口模块可加载');
} catch (error) {
  ok(false, '0-0 MCP 出口模块可加载', (error as Error)?.message);
}

// ============= [1] 纯 RPC 契约 =============
console.log('\n[1] 纯 RPC：工具面、开关、参数校验');
if (rpc) {
  const { handleMcpExitRpc, MCP_EXIT_TOOLS } = rpc;
  const call = async (method: string, params?: unknown, enabled = true) =>
    handleMcpExitRpc(
      { jsonrpc: '2.0', id: 7, method, params },
      {
        enabled,
        delegate: async (name: string, args: Record<string, unknown>) => ({
          text: JSON.stringify({ name, args }),
        }),
      }
    ) as any;

  const listed = await call('tools/list');
  const names = (listed?.result?.tools ?? []).map((t: any) => t.name);
  ok(names.includes('delegate_task') && names.includes('opc_thread_send'),
    '1-1 工具面含 delegate_task 与 opc_thread_send', names.join(','));
  ok((listed?.result?.tools ?? []).every((t: any) => t.inputSchema?.type === 'object'),
    '1-2 每个工具都声明 object 入参 schema');
  eq((await call('initialize', { protocolVersion: '2025-03-26' }))?.result?.protocolVersion,
    '2025-03-26', '1-3 initialize 回显协议版本');

  const delegated = await call('tools/call', { name: 'delegate_task', arguments: { agentId: 'a1', message: 'hi' } });
  ok(/\/api\/chat|a1/.test(delegated?.result?.content?.[0]?.text ?? ''),
    '1-4 delegate_task 真调用注入的委派出口', delegated?.result?.content?.[0]?.text);
  ok(delegated?.result?.isError !== true, '1-5 正常委派不标 isError');

  const disabled = await call('tools/call', { name: 'delegate_task', arguments: { agentId: 'a1', message: 'hi' } }, false);
  ok(Boolean(disabled?.error), '1-6 开关关闭时 tools/call 回 JSON-RPC error', disabled?.error);

  const missingSession = await call('tools/call', { name: 'opc_thread_send', arguments: { message: 'hi' } });
  ok(missingSession?.result?.isError === true, '1-7 opc_thread_send 缺 sessionId 明确报错，不新建会话');

  const unknownTool = await call('tools/call', { name: 'not_a_tool', arguments: {} });
  ok(unknownTool?.result?.isError === true, '1-8 未知工具回 isError，不静默成功');
  ok(Boolean((await call('no/such/method'))?.error), '1-9 未知方法回 -32601');
} else {
  ok(false, '1-0 模块可用（防止整段跳过假绿）');
}

// ============= [2] 静态接线：回环 + token + 偏好 =============
console.log('\n[2] 静态接线：回环监听 / token 守卫 / 偏好开关');
{
  const index = stripComments(read('server/index.ts'));
  ok(/OPC_HOST.*\|\|.*['"]127\.0\.0\.1['"]/.test(index), '2-1 服务端默认只监听 127.0.0.1');
  const route = stripComments(read('server/routes/mcp-exit.ts'));
  ok(route.length > 0 && /OPC_TOKEN_HEADER/.test(route), '2-2 MCP 路由复用 harness token 头');
  ok(!/0\.0\.0\.0/.test(route), '2-3 MCP 出口不写死公网监听地址');
  const protocol = stripComments(read('shared/harness-protocol.ts'));
  ok(/OPC_TOKEN_HEADER\s*=\s*['"]x-opc-token['"]/.test(protocol), '2-4 token 头常量与 harness 一致');
  const srvPrefs = stripComments(read('server/preferences.ts'));
  const frontPrefs = stripComments(read('src/prefs.ts'));
  ok(/mcpExitEnabled\??:\s*boolean/.test(srvPrefs) && /mcpExitEnabled\??:\s*boolean/.test(frontPrefs),
    '2-5 偏好双份类型齐全');
  const settings = stripComments(read('src/components/SettingsPage.tsx'));
  ok(/data-mcp-exit-setting/.test(settings) && /data-mcp-exit-switch/.test(settings),
    '2-6 设置页有可断言的出口开关锚点');
  ok(/'settings\.mcpExit\.label'/.test(read('src/i18n/zh.ts')) &&
     /'settings\.mcpExit\.label'/.test(read('src/i18n/en.ts')),
    '2-7 中英文案键齐全');
}

// ============= [3] 真服务端：鉴权 / 开关 / 工具面 / 委派路径 =============
console.log('\n[3] 真服务端：无 token 拒绝、开关关闭拒绝、工具真走聊天路由');
async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const address = srv.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      srv.close(() => resolve(port));
    });
  });
}
function killTree(child: ReturnType<typeof spawn> | undefined) {
  if (!child || child.exitCode != null) return;
  const pid = child.pid;
  if (!pid) return;
  if (process.platform === 'win32') {
    spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  } else child.kill('SIGTERM');
}
{
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const token = 'mcp-exit-gate-' + Math.random().toString(16).slice(2);
  const child = spawn('npx tsx server/index.ts', {
    cwd: ROOT,
    shell: true,
    windowsHide: true,
    env: { ...process.env, PORT: String(port), NODE_OPTIONS: '', OPC_LOCAL_TOKEN: token },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout?.on('data', d => (log += String(d)));
  child.stderr?.on('data', d => (log += String(d)));
  let ready = false;
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline && !ready) {
    if (child.exitCode != null) break;
    try {
      const r = await fetch(base + '/api/health');
      if (r.ok) ready = true;
    } catch {
      await new Promise(r => setTimeout(r, 400));
    }
  }
  ok(ready, '3-0 服务端就绪', ready ? undefined : log.slice(-500));
  if (ready) {
    const rpcPost = (body: unknown, gotToken?: string) =>
      fetch(base + '/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(gotToken ? { 'x-opc-token': gotToken } : {}),
        },
        body: JSON.stringify(body),
      });

    const init = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } };
    eq((await rpcPost(init)).status, 401, '3-1 无 token 被拒');
    eq((await rpcPost(init, 'wrong-token')).status, 401, '3-2 错 token 被拒');
    const authOk = await rpcPost(init, token);
    eq(authOk.status, 200, '3-3 正确 token 可握手');
    eq((await authOk.json() as any)?.result?.serverInfo?.name, 'opc-exit', '3-4 握手声明的是 OPC 出口');

    const listed = await rpcPost({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, token);
    const tools = ((await listed.json()) as any)?.result?.tools ?? [];
    ok(tools.some((t: any) => t.name === 'delegate_task') &&
       tools.some((t: any) => t.name === 'opc_thread_send'), '3-5 真路由暴露两个工具');

    const callPayload = (name: string, args: Record<string, unknown>) => ({
      jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name, arguments: args },
    });
    const beforeEnable = await rpcPost(callPayload('delegate_task', { agentId: 'a1', message: 'hi' }), token);
    ok(Boolean(((await beforeEnable.json()) as any)?.error), '3-6 开关默认关闭时真拒绝委派');

    const prefRes = await fetch(base + '/api/preferences', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'x-opc-token': token },
      body: JSON.stringify({ mcpExitEnabled: true }),
    });
    eq(prefRes.status, 200, '3-7 设置页偏好可落盘');
    const afterEnable = await rpcPost(
      callPayload('delegate_task', { agentId: '__missing__', message: 'hi' }), token
    );
    const payload = (await afterEnable.json()) as any;
    ok(payload?.result?.isError === true, '3-8 不存在的 Agent 由聊天路由真实拒绝（不是假成功）');
    ok(/未知的 Agent|agent/i.test(payload?.result?.content?.[0]?.text ?? ''),
      '3-9 失败原因如实回给外部 agent', payload?.result?.content?.[0]?.text);
  }
  killTree(child);
}

if (failures.length) {
  console.error(`\n[localhost-mcp] ✗ ${failures.length}/${total} 失败`);
  for (const f of failures) console.error('  - ' + f);
  process.exit(1);
}
console.log(`\n[localhost-mcp] ✓ ${total}/${total} 全绿`);
