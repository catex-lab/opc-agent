/**
 * verify:host-origin-guard — Host/Origin 回环校验 + opaque origin 写操作保护。
 *
 * 背景：dev 模式没有 OPC_LOCAL_TOKEN，浏览器恶意页可经 DNS 重绑定或 sandbox
 * iframe（opaque origin，浏览器发 `Origin: null`）驱动本地 /api。
 *
 * 正反探针（三段互相制约，缺一就是假绿）：
 *   [1] 真实服务端（dev，无 token）：
 *       + 合法 Host / 回环 Origin / file: 只读 / null 只读 → 200（防「全拒」假绿）
 *       - 重绑定 Host / 恶意 Origin → 403
 *       - null 或 file: 的写操作 → 403 forbidden opaque origin（核心修复）
 *       - null 写操作带伪造 token 头仍 403（防「只看 header 存在」的假检查）
 *   [2] 真实服务端（启用 token + OPC_ALLOWED_HOSTS）：
 *       + null 写操作带正确 token → 放行到业务层（打包版 Electron 兼容）
 *       - null 写操作带错误 token → 401（不是靠本中间件放行就算过）
 *       + 白名单 hostname 生效、非白名单仍 403
 *   [3] 变异探针：内置一份「旧逻辑」HTTP 服务（null 无条件放行），用同一判定
 *       函数跑必须判红 —— 证明本闸门真的能抓到缺口，而不是恒绿。
 *
 * 全离线：spawn 真 server/index.ts（两个独立端口 + 独立 OPC_DATA_DIR），
 * 结束前 kill 并等 exit + 端口关闭。
 * 运行：npm run verify:host-origin-guard
 */
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TSX = path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');
const SERVER = path.join(ROOT, 'server', 'index.ts');

let pass = 0;
const failures = [];
function ok(cond, name, detail = '') {
  if (cond) {
    pass++;
    console.log(`✓ ${name}`);
  } else {
    failures.push(`${name}${detail ? ` — ${detail}` : ''}`);
    console.log(`✗ ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

async function freePort() {
  const s = net.createServer();
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const port = s.address().port;
  await new Promise((r) => s.close(r));
  return port;
}

function request(port, { method = 'GET', url = '/api/health', headers = {}, body = '' } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: url, headers }, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body: data }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

async function startServer(envExtra, label) {
  const port = await freePort();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), `opc-hog-${label}-`));
  const child = spawn(process.execPath, [TSX, SERVER], {
    cwd: ROOT,
    env: { ...process.env, ...envExtra, PORT: String(port), OPC_DATA_DIR: dataDir },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
  child.stdout.on('data', () => {});
  for (let i = 0; i < 100; i++) {
    if (child.exitCode !== null) throw new Error(`${label} 服务端提前退出: ${stderr.slice(-400)}`);
    try {
      const r = await request(port);
      if (r.status === 200) return { port, child, dataDir };
    } catch {}
    await delay(200);
  }
  child.kill('SIGTERM');
  throw new Error(`${label} 服务端 20s 内未就绪: ${stderr.slice(-400)}`);
}

async function stopServer(inst) {
  if (!inst) return;
  const { child, port, dataDir } = inst;
  if (child.exitCode === null) {
    child.kill('SIGTERM');
    await Promise.race([once(child, 'exit'), delay(2000)]);
    if (child.exitCode === null) child.kill('SIGKILL');
    await Promise.race([once(child, 'exit'), delay(2000)]);
  }
  try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch {}
  let stillListening = false;
  try { await request(port); stillListening = true; } catch {}
  ok(!stillListening, `测试服务端 ${port} 已关闭`);
}

/** 判定函数：opaque origin 的写操作是否被本闸门期望拦下。 */
const isOpaqueWriteBlocked = (r) => r.status === 403 && r.body.includes('forbidden opaque origin');

const writeOpts = (origin, extra = {}) => ({
  method: 'POST',
  url: '/api/sessions',
  headers: { 'content-type': 'application/json', origin, ...extra },
  body: '{}',
});

let devInst, tokenInst, mutant;
try {
  // ── [1] dev 模式（无 token）：本中间件是唯一防线 ──────────────────────────
  devInst = await startServer({}, 'dev');
  const dp = devInst.port;

  ok((await request(dp)).status === 200, '[1-1] 默认回环 Host 正常（肯定对照，防全拒假绿）');
  ok((await request(dp, { headers: { host: 'evil.com' } })).status === 403
    && (await request(dp, { headers: { host: 'evil.com' } })).body.includes('forbidden host'),
  '[1-2] 重绑定 Host evil.com → 403 forbidden host');
  ok((await request(dp, { headers: { host: '127.0.0.1.evil.com' } })).status === 403,
    '[1-3] 伪装回环前缀的 Host → 403');
  {
    const r = await request(dp, { headers: { origin: 'http://evil.com' } });
    ok(r.status === 403 && r.body.includes('forbidden origin'), '[1-4] 恶意 Origin → 403 forbidden origin', r.body);
  }
  ok((await request(dp, { headers: { origin: 'null' } })).status === 200,
    '[1-5] Origin: null 的只读请求仍正常（防一刀切假绿）');
  ok((await request(dp, { headers: { origin: 'file://' } })).status === 200,
    '[1-6] Electron file: 的只读请求仍正常');
  {
    const r = await request(dp, writeOpts('null'));
    ok(isOpaqueWriteBlocked(r), '[1-7] Origin: null 写操作 → 403 forbidden opaque origin（核心缺口）', `${r.status} ${r.body}`);
  }
  {
    const r = await request(dp, writeOpts('null', { 'x-opc-token': 'forged-without-server-token' }));
    ok(isOpaqueWriteBlocked(r), '[1-8] dev 无 token 时，伪造 token 头也不能放行 null 写操作', `${r.status} ${r.body}`);
  }
  {
    const r = await request(dp, writeOpts('file://'));
    ok(isOpaqueWriteBlocked(r), '[1-9] file: 写操作同样拦下（与 null 对称）', `${r.status} ${r.body}`);
  }
  {
    const r = await request(dp, {
      method: 'POST',
      url: '/api/save-env-config',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ apiKey: 'x' }),
    });
    ok(r.status === 401, '[1-10] 无 token 时写路由 save-env-config → 401（fail-closed）', `${r.status} ${r.body}`);
  }
  {
    const r = await request(dp, {
      method: 'POST',
      url: '/api/agent-credentials',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    ok(r.status === 401, '[1-11] 无 token 时写路由 agent-credentials → 401（fail-closed）', `${r.status} ${r.body}`);
  }
  {
    // SDK 多账号会带 apiKey 落盘、login 还会起 PTY：与 agent-credentials 同一档。
    const r = await request(dp, {
      method: 'POST',
      url: '/api/sdk-accounts/claude',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    ok(r.status === 401, '[1-11b] 无 token 时写路由 sdk-accounts → 401（fail-closed）', `${r.status} ${r.body}`);
  }
  {
    // 远程中继管理写路由：改配置 / 权限 / 配对码 / 吊销等同远程指挥权，无 token 一律 401
    const rrWrites = [
      { method: 'POST', url: '/api/remote-relay/relays', body: '{"url":"wss://relay.example.com"}' },
      { method: 'PATCH', url: '/api/remote-relay/relays/rl_test1234', body: '{"enabled":true}' },
      { method: 'DELETE', url: '/api/remote-relay/relays/rl_test1234' },
      { method: 'POST', url: '/api/remote-relay/relays/rl_test1234/activate', body: '{}' },
      { method: 'PUT', url: '/api/remote-relay/pair-permissions', body: '{"read":true,"dispatch":false,"approve":false}' },
      { method: 'POST', url: '/api/remote-relay/pair-code', body: '{}' },
      { method: 'POST', url: '/api/remote-relay/clients/rc_test/revoke', body: '{}' },
    ];
    for (const [i, w] of rrWrites.entries()) {
      const r = await request(dp, {
        method: w.method,
        url: w.url,
        headers: { 'content-type': 'application/json' },
        body: w.body,
      });
      ok(r.status === 401, `[1-11c-${i}] 无 token 时中继写路由 ${w.method} ${w.url} → 401（fail-closed）`, `${r.status} ${r.body}`);
    }
    ok((await request(dp, { url: '/api/remote-relay/state' })).status === 200,
      '[1-11c-read] 无 token 时中继只读 GET /api/remote-relay/state 保持放行');
  }
  ok((await request(dp, { url: '/api/sessions' })).status === 200,
    '[1-12] 无 token 时只读 GET 仍放行（开发态可用性）');
  {
    // 回归护栏：其余写路由在无 token 的开发态/闸门里必须保持放行。
    // 全量写 fail-closed 会让 `npm run dev` 与 30+ 个既有 e2e 闸门整体 401。
    const r = await request(dp, {
      method: 'POST',
      url: '/api/chat',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    ok(r.status !== 401, '[1-13] 无 token 时非危险写路由仍放行（不破坏开发态与既有闸门）', `${r.status} ${r.body.slice(0, 80)}`);
  }
  {
    const r = await request(dp, { url: '/api/health' });
    ok(r.status === 200 && r.body.includes('"localApiAuth":"disabled"'),
      '[1-14] 无 token 降级状态在 /api/health 显式可见', `${r.status} ${r.body.slice(0, 120)}`);
  }

  // ── [2] 打包版形态：启用 token + 自定义白名单 ─────────────────────────────
  tokenInst = await startServer(
    { OPC_LOCAL_TOKEN: 'gate-test-token', OPC_ALLOWED_HOSTS: 'dev.example.com' },
    'token',
  );
  const tp = tokenInst.port;
  {
    const r = await request(tp, writeOpts('null', { 'x-opc-token': 'gate-test-token' }));
    ok(!isOpaqueWriteBlocked(r) && r.status !== 401,
      '[2-1] 带正确 token 的 null 写操作放行到业务层（打包版兼容）', `${r.status} ${r.body}`);
  }
  {
    const r = await request(tp, writeOpts('null', { 'x-opc-token': 'wrong-token' }));
    ok(r.status === 401, '[2-2] 错误 token 仍被 401 兜底（不是本中间件假放行）', `${r.status} ${r.body}`);
  }
  ok((await request(tp, { headers: { host: 'dev.example.com' } })).status === 200,
    '[2-3] OPC_ALLOWED_HOSTS 白名单生效');
  ok((await request(tp, { headers: { host: 'LAN-PC' } })).status === 403,
    '[2-4] 白名单外的 hostname 仍 403');

  // ── [2b] A228 远程审批豁免：外部 Host + 无 token 也能到业务层 ───────────────
  const RA = '/api/remote-approve/' + 'a'.repeat(32);
  for (const [label, port] of [['dev', dp], ['token', tp]]) {
    const r = await request(port, { url: RA, headers: { host: 'opc.tunnel.example.com' } });
    ok(r.status !== 403 && r.status !== 401,
      `[2b-1/${label}] 隧道 Host 打开审批链接到达业务层（非 401/403）`, `${r.status} ${r.body.slice(0, 80)}`);
  }
  {
    const r = await request(tp, { method: 'POST', url: RA, headers: { host: 'opc.tunnel.example.com' } });
    ok(r.status === 403, '[2b-2] 审批路径的 POST 不豁免 → 403', `${r.status}`);
  }
  {
    const r = await request(tp, { url: '/api/remote-approve/abc', headers: { host: 'opc.tunnel.example.com' } });
    ok(r.status === 403, '[2b-3] 非 32 位 hex token 不豁免 → 403', `${r.status}`);
  }
  {
    const r = await request(tp, { url: RA + '/../../sessions', headers: { host: 'opc.tunnel.example.com' } });
    ok(r.status === 403, '[2b-4] 借审批前缀穿越到其它路径不豁免 → 403', `${r.status}`);
  }
  {
    const r = await request(tp, { url: '/api/sessions', headers: { host: 'opc.tunnel.example.com' } });
    ok(r.status === 403, '[2b-5] 其它 API 用隧道 Host 仍 403（豁免只限审批）', `${r.status}`);
  }

  // ── [3] 变异探针：旧逻辑必须被本闸门判红 ──────────────────────────────────
  mutant = http.createServer((req, res) => {
    const host = (req.headers.host || '').toLowerCase().split(':')[0];
    const allowed = new Set(['127.0.0.1', 'localhost', '[::1]']);
    if (!allowed.has(host)) {
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end('{"error":"forbidden host"}');
      return;
    }
    const origin = req.headers.origin;
    // 旧逻辑的缺陷：null / file: 无条件跳过，写操作也不设防。
    if (origin && origin !== 'null' && !origin.startsWith('file:')) {
      let good = false;
      try { good = allowed.has(new URL(origin).hostname.toLowerCase()); } catch {}
      if (!good) {
        res.writeHead(403, { 'content-type': 'application/json' });
        res.end('{"error":"forbidden origin"}');
        return;
      }
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"status":"ok"}');
  });
  await new Promise((r) => mutant.listen(0, '127.0.0.1', r));
  const mp = mutant.address().port;
  const mutantRes = await request(mp, writeOpts('null'));
  ok(!isOpaqueWriteBlocked(mutantRes),
    '[3-1] 变异探针有效：旧逻辑的 null 写操作会被判红（返回 200 而非 403）',
    `${mutantRes.status} ${mutantRes.body}`);
} catch (err) {
  failures.push(`执行异常: ${err && err.stack ? err.stack : err}`);
} finally {
  if (mutant) await new Promise((r) => mutant.close(r));
  await stopServer(tokenInst);
  await stopServer(devInst);
}

const total = pass + failures.length;
console.log(`\n${pass}/${total} 通过`);
if (failures.length) {
  for (const f of failures) console.error(`✗ ${f}`);
  process.exit(1);
}
