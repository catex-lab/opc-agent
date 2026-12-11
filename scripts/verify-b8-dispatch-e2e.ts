/**
 * 一次性验证（不是闸门）：派发入口的 400 守卫与落库列。
 *
 * 为什么单独跑而不是挂链：它要起真服务端（约 5–10s），而这一批的闸门是离线的；
 * 把真服务端塞进去会让 `verify:agent-subagents` 从「纯函数 + 静态契约」变成混合体。
 * 需要更强证据时手工跑：`npx tsx scripts/verify-b8-dispatch-e2e.ts`。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'opc-b8-'));
const DATA = path.join(TMP, 'data');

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

function freePort(): Promise<number> {
  return new Promise(resolve => {
    import('node:net').then(({ createServer }) => {
      const s = createServer();
      s.listen(0, '127.0.0.1', () => {
        const addr = s.address();
        const port = typeof addr === 'object' && addr ? addr.port : 0;
        s.close(() => resolve(port));
      });
    });
  });
}

function killTree(child: ChildProcess) {
  if (child.exitCode != null) return;
  const pid = child.pid;
  if (!pid) return;
  if (process.platform === 'win32') {
    spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  } else {
    child.kill('SIGTERM');
  }
}

async function main() {
  fs.mkdirSync(DATA, { recursive: true });
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const root = path.resolve(process.cwd());

  const child = spawn('npx tsx server/index.ts', {
    cwd: root,
    shell: true,
    windowsHide: true,
    env: { ...process.env, PORT: String(port), OPC_DATA_DIR: DATA, NODE_OPTIONS: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout?.on('data', d => (log += String(d)));
  child.stderr?.on('data', d => (log += String(d)));

  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    killTree(child);
    try {
      fs.rmSync(TMP, { recursive: true, force: true });
    } catch {
      /* Windows 上连接可能没释放 */
    }
  };
  process.on('exit', cleanup);

  const deadline = Date.now() + 40_000;
  let ready = false;
  while (Date.now() < deadline) {
    if (child.exitCode != null) break;
    try {
      const r = await fetch(`${base}/api/sessions`);
      if (r.ok) {
        ready = true;
        break;
      }
    } catch {
      /* 还没起来 */
    }
    await new Promise(r => setTimeout(r, 400));
  }
  ok(ready, '服务端启动并就绪（独立 OPC_DATA_DIR，不碰真实 data/）', log.slice(-400));
  if (!ready) {
    console.log(`\n[RESULT] ${pass} passed, ${failures.length + 1} failed`);
    process.exit(1);
  }

  const post = async (body: unknown) => {
    const r = await fetch(`${base}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const text = await r.text();
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* SSE 或空体 */
    }
    return { status: r.status, json, text: text.slice(0, 200) };
  };

  // 1) 非白名单 Agent 带 subagent → 400（且不是 SSE）
  const a = await post({ sessionId: 'nope', message: 'hi', agentId: 'workbuddy', subagent: { name: 'reviewer' } });
  ok(a.status === 400, '1 非白名单 Agent 派发被 400 拒绝', `${a.status} ${a.text}`);
  ok(/子代理/.test(a.json?.error ?? ''), '2 错误文案说清是子代理参数', JSON.stringify(a.json));

  // 2) 白名单 Agent + 非法名字 → 400 invalid
  const b = await post({ sessionId: 'nope', message: 'hi', agentId: 'qwen', subagent: { name: '../etc' } });
  ok(b.status === 400, '3 非法名字被 400 拒绝', `${b.status} ${b.text}`);
  ok(b.json?.code === 'invalid', '4 错误码是 invalid（不是笼统 500）', JSON.stringify(b.json));

  // 3) 不带 subagent 的老请求形态不被这道守卫拦（走后面的会话校验，不是 400 子代理）
  const c = await post({ sessionId: 'nope', message: 'hi', agentId: 'workbuddy' });
  ok(!/子代理/.test(c.json?.error ?? ''), '5 不带 subagent 的请求不被子代理守卫拦', c.text);

  // 4) 迁移：新库上 messages 有 subagent_name 列
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(path.join(DATA, 'chat.db'));
  const cols = db.prepare('PRAGMA table_info(messages)').all() as Array<{ name: string }>;
  ok(cols.some(col => col.name === 'subagent_name'), '6 messages.subagent_name 列已建（新库）');
  db.close();

  cleanup();
  console.log(`\n[RESULT] ${pass} passed, ${failures.length} failed`);
  if (failures.length) process.exit(1);
}

void main();
