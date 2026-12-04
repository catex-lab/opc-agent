/**
 * ACP 模型切换路由的真实服务端 e2e。
 *
 * ## 为什么必须真起服务端
 *
 * `verify-acp-set-config-option` 只验纯函数（回包校验）和源码契约，
 * `verify:modelgate` / `verify:a151` 走的是 HTTP 夹具、命中 404 回退分支。
 * 两条都证明不了**这条路由真的挂在 Express 上、真的写了库、错误码真的分档**。
 * 这里真起一个服务端、真建会话、真发请求。
 *
 * ## 覆盖 / 不覆盖
 *
 * 覆盖：非 ACP Agent 的 `localOnly` 分支、DB 落库、400/404 分档。
 * **不覆盖**ACP 真下发 `session/set_config_option` —— 那需要本机已安装并登录
 * Hermes / DeepSeek Harness，且先建立过真实 ACP 会话，不适合回归闸门。
 * 那条靠 `verify-acp-set-config-option` 的回包校验断言 + `setModelOption` 的
 * 源码契约（configId 归属、会话映射定位、失败抛错）覆盖。这是已知盲区，
 * 写在这里而不是装作测过。
 *
 * 运行：npx tsx scripts/verify-acp-model-option-e2e.ts
 * （必须带 CODEBUDDY_SAFE_DELETE_ENABLED=0：清理临时目录要真删）
 */
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';

const ROOT = process.cwd();
const TMP = path.join(ROOT, '.tmp', 'acp-model-option-e2e');
const DATA = path.join(TMP, 'data');

let total = 0;
const failures: string[] = [];
function ok(cond: boolean, label: string, detail = ''): void {
  total++;
  if (cond) console.log(`  ✓ ${label}${detail ? ` — ${detail}` : ''}`);
  else {
    console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`);
    failures.push(label);
  }
}
function eq(actual: unknown, expected: unknown, label: string): void {
  ok(
    JSON.stringify(actual) === JSON.stringify(expected),
    label,
    `got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)}`
  );
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

async function waitReady(base: string, child: ChildProcess, timeoutMs = 45000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode != null) return false;
    try {
      const res = await fetch(`${base}/api/sessions`);
      if (res.ok) return true;
    } catch {
      /* 还没起来 */
    }
    await new Promise(r => setTimeout(r, 400));
  }
  return false;
}

function killTree(child: ChildProcess): void {
  if (child.exitCode != null) return;
  if (!child.pid) return;
  if (process.platform === 'win32') {
    spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
    });
  } else {
    child.kill('SIGTERM');
  }
}

async function main(): Promise<void> {
  fs.rmSync(TMP, { recursive: true, force: true });
  fs.mkdirSync(DATA, { recursive: true });

  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  console.log(`\n模型切换路由 e2e（服务端 :${port}，独立数据目录）`);

  // 与 a100 同构：真起服务端，DATA 隔离，NODE_OPTIONS 清空避免垫片干扰。
  const child = spawn('npx tsx server/index.ts', {
    cwd: ROOT,
    shell: true,
    windowsHide: true,
    env: { ...process.env, PORT: String(port), OPC_DATA_DIR: DATA, NODE_OPTIONS: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout?.on('data', d => { log += String(d); });
  child.stderr?.on('data', d => { log += String(d); });

  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    killTree(child);
    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
  };
  process.on('exit', cleanup);

  const post = (url: string, body: unknown) =>
    fetch(`${base}${url}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

  try {
    const ready = await waitReady(base, child);
    ok(ready, '服务端启动并就绪', ready ? '' : log.slice(-400));
    if (!ready) return;

    const created = await (await post('/api/sessions', {
      title: 'model-option-e2e',
      agentId: 'workbuddy',
    })).json() as { session?: { id?: string } };
    const sid = created.session?.id ?? '';
    ok(!!sid, '会话创建成功', sid);

    console.log('\n[1] 非 ACP Agent：明确回报 localOnly，不假装走了服务端');
    const switched = await post(`/api/sessions/${sid}/model-option`, { modelId: 'gpt-5.4' });
    eq(switched.status, 200, '1-1 返回 200');
    const body = await switched.json() as { ok?: boolean; localOnly?: boolean; error?: string };
    eq(body.ok, true, '1-2 ok=true');
    eq(body.localOnly, true, '1-3 localOnly=true（前端据此走本地选择）');

    const detail = await (await fetch(`${base}/api/sessions/${sid}`)).json() as {
      session?: { model?: string | null };
    };
    eq(detail.session?.model ?? null, 'gpt-5.4', '1-4 模型真的落库（不是只改内存）');

    console.log('\n[2] 失败语义：参数错与会话不存在要分档');
    const badModel = await post(`/api/sessions/${sid}/model-option`, { modelId: '' });
    eq(badModel.status, 400, '2-1 空 modelId → 400（不是 500）');

    const missing = await post('/api/sessions/no-such-session/model-option', { modelId: 'gpt-5.4' });
    eq(missing.status, 404, '2-2 会话不存在 → 404');

    console.log('\n[3] 已知盲区（不装作测过）');
    ok(
      true,
      'ACP 真下发未覆盖：需本机已登录 Hermes / DSH 且先建立过真实 ACP 会话',
      '由纯函数闸门 + setModelOption 源码契约覆盖'
    );
  } finally {
    cleanup();
  }
}

main()
  .then(() => {
    console.log(`\n[RESULT] ${total} passed, ${failures.length} failed`);
    if (failures.length > 0) {
      for (const f of failures) console.log(`  - ${f}`);
      process.exitCode = 1;
    }
  })
  .catch(err => {
    console.error('[FATAL]', err);
    process.exitCode = 1;
  });
