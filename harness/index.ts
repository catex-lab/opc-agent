/**
 * Harness 子进程入口（M01 / 绞杀者第 1 期，设计 §10.1 方案 A）。
 *
 * 职责刻意收窄到「壳」：144 条路由、6 个 SSE 端点、runHub 断线续传全部
 * 原样（startServer() 一行带过来），本文件只补四件跨进程才需要的事：
 *
 *   1. **凭据主密钥握手**：`safeStorage` 只在 Electron 主进程可用，而本进程
 *      是 ELECTRON_RUN_AS_NODE 的纯 Node —— 启动 server 之前先经 stdio[3]
 *      IPC 向 main 要凭据主密钥（主进程用 OS 钥匙串保护它）。拿不到就如实
 *      降级（`initCredentialCrypto({ reason })`），绝不假装加密。
 *      ⚠️ 必须在 `import('../server/index.js')` 之前完成：那个模块加载时
 *      就会调用 `loadAgentCredentials()` 读盘/触发明文迁移。
 *   2. **stdout 握手**：监听成功后打一行 `@@OPC-HARNESS@@ {json}`（真实
 *      端口 + pid）。用前缀而不是裸 JSON，是因为 server 启动横幅与各模块
 *      日志都在往 stdout 打 —— main 只认带前缀的行，其余透传（排障可见）。
 *   3. **父进程死亡监听**：main 经 stdio[3] IPC 通道拉起本进程，通道关闭
 *      （main 正常退出 / 崩溃 / taskkill）→ `disconnect` → 走 shutdown
 *      收口（停调度 + 回收全部 agent 子进程），不留孤儿。这是「主进程
 *      退出时 harness 一并退出」的实现点。
 *   4. **退出清理复用**：SIGINT/SIGTERM 已由 server/index.ts 的 import
 *      注册到同一个 `shutdown()`，这里不重复挂。
 *
 * 启动期清算（runs 台账 interrupted sweep）在 `startServer()` 内部完成，
 * 两个进程形态（内联 / 子进程）语义一致。
 *
 * dev / 闸门：`npx tsx harness/index.ts`（ELECTRON_RUN_AS_NODE 不需要）。
 * 打包态：`dist-electron/harness.cjs` 由 main 以
 * `process.execPath + ELECTRON_RUN_AS_NODE=1` 拉起（照 kb-mcp 先例）。
 */

import { once } from 'node:events';
import {
  CRED_KEY_REQUEST_TYPE,
  CRED_KEY_RESPONSE_TYPE,
  HANDSHAKE_PREFIX,
  OPC_CRED_KEY_IPC_ENV,
  OPC_STDIN_PIPE_ENV,
  type CredentialKeyResponse,
} from '../shared/harness-protocol.js';
import { initCredentialCrypto } from '../server/credential-crypto.js';

/** 父进程回应主密钥的最长等待（超时按降级处理，不拖死启动） */
const CRED_KEY_TIMEOUT_MS = 5_000;

function requestCredentialKeyFromParent(): Promise<CredentialKeyResponse | null> {
  if (process.env[OPC_CRED_KEY_IPC_ENV] !== '1' || typeof process.send !== 'function') {
    return Promise.resolve(null);
  }
  return new Promise(resolve => {
    let done = false;
    const finish = (v: CredentialKeyResponse | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      process.off('message', onMessage);
      resolve(v);
    };
    const onMessage = (msg: unknown) => {
      const m = msg as Partial<CredentialKeyResponse> | null;
      if (!m || m.type !== CRED_KEY_RESPONSE_TYPE) return;
      finish(m as CredentialKeyResponse);
    };
    const timer = setTimeout(() => finish(null), CRED_KEY_TIMEOUT_MS);
    timer.unref?.();
    process.on('message', onMessage);
    try {
      process.send!({ type: CRED_KEY_REQUEST_TYPE });
    } catch {
      finish(null);
    }
  });
}

let shutdownFn: ((signal: string) => void) | null = null;

async function main(): Promise<void> {
  const keyRes = await requestCredentialKeyFromParent();
  if (keyRes && keyRes.available && keyRes.key) {
    initCredentialCrypto({ key: keyRes.key, backend: keyRes.backend });
  } else {
    initCredentialCrypto({
      reason:
        keyRes?.reason ||
        (process.env[OPC_CRED_KEY_IPC_ENV] === '1' ? 'key-request-failed' : 'not-electron'),
    });
  }

  // 动态 import：必须等主密钥初始化完成后再加载 server（其模块顶层会读凭据）
  const { startServer, shutdown } = await import('../server/index.js');
  shutdownFn = shutdown;

  const srv = startServer();
  if (!srv) {
    // startServer 理论上不会返回 null（幂等内直接复用）， defensive：真发生
    // 就是模块初始化炸了，早死比装活好 —— main 的握手超时会接住并重启。
    throw new Error('startServer() 返回空 —— 服务端未能启动');
  }
  if (!srv.listening) await once(srv, 'listening');

  const addr = srv.address();
  const port = typeof addr === 'object' && addr ? addr.port : Number(process.env.PORT) || 3000;
  process.stdout.write(
    HANDSHAKE_PREFIX + JSON.stringify({ type: 'ready', port, pid: process.pid }) + '\n'
  );
}

// 父进程死亡 / main 主动断通道 → 收口退出。'disconnect' 只在有 IPC 通道且
// 通道关闭时触发（main 与闸门都以 stdio[3]='ipc' 拉起）。Node 在发事件前已把
// process.connected 置 false，事件本身即「通道已关」的事实。
//
// ⚠️ 实测（2026-11-20）：经 tsx 运行时（`tsx harness/index.ts`）'disconnect'
// 永远不触发 —— tsx CLI 会包一层进程，脚本挂在孙进程上，IPC 通道是 tsx 的
// 不是脚本的，stdin 同理。所以父死亡检测**只在打包产物**（harness.cjs，纯
// Node 形态）上生效；闸门因此用 esbuild 现打产物再测，不经 tsx。开发态
// electron:dev 用 dist-electron/harness.cjs（build:electron 先行），同样成立。
process.on('disconnect', () => {
  if (shutdownFn) shutdownFn('parent-channel-closed');
  else process.exit(0);
});

// 兜底（纯 Node 直跑形态）：spawn 方显式声明「stdin 是我握着的管道」
// （OPC_HARNESS_STDIN_PIPE=1，manager 与闸门都会带）才挂监听 —— 管道关闭
// = 父死了。不猜 fd 类型：stdio 'ignore' 时 stdin 指向 /dev/null，'end'
// 会立刻误触发；终端 TTY 由 SIGINT 兜底。这两类都不带这个 env。
if (process.env[OPC_STDIN_PIPE_ENV] === '1' && process.stdin) {
  process.stdin.resume();
  const onGone = () => {
    if (shutdownFn) shutdownFn('parent-stdin-closed');
    else process.exit(0);
  };
  process.stdin.once('end', onGone);
  process.stdin.once('close', onGone);
}

void main().catch(err => {
  console.error('[Harness] 启动失败:', err);
  process.exit(1);
});
