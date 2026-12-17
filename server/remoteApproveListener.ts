/**
 * A228 局域网审批小监听。
 *
 * ## 为什么需要它
 *
 * 主 API 刻意只绑 `127.0.0.1`（见 server/index.ts 的 HOST 注释）：不弹 Windows
 * 防火墙、不把会话/凭据接口暴露给同局域网的其他机器。但远程审批的默认基址是
 * `http://<局域网IP>:<端口>`——手机访问这个地址根本连不上（连接被拒 → 飞书
 * 内置 WebView 白屏），审批链接从未真正可用。
 *
 * ## 边界（写死）
 *
 *   · **独立端口**（系统分配），与主 API 端口无关；主 API 仍然只绑 127.0.0.1。
 *   · **只认 `GET/HEAD /api/remote-approve/<32位hex>`**，其余任何路径/方法一律
 *     404 纯文本。不挂 express、不碰会话/文件/凭据接口。
 *   · **鉴权靠 token 本身**：128 位随机、一次性、30 分钟过期（notify.ts）。
 *   · **按需启停**：只在用户开启远程审批（且未配置 externalBaseUrl）时才监听；
 *     关闭远程审批即停。不开远程审批的用户不会多出任何监听端口，也不会多弹
 *     一次防火墙授权。
 *   · 首次开启时 Windows 防火墙可能弹「是否允许 OPC Agent 访问专用网络」，
 *     需允许（设置页提示已写明）。
 */

import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { handleRemoteApprove, type RemoteApproveDecision } from './remoteApprove.js';

const REMOTE_APPROVE_PATH_RE = /^\/api\/remote-approve\/([0-9a-f]{32})$/;

/** 严格匹配的审批路径（与 server/index.ts 的 REMOTE_APPROVE_RE 同口径） */
export function isRemoteApprovePath(method: string | undefined, pathname: string): boolean {
  return (method === 'GET' || method === 'HEAD') && REMOTE_APPROVE_PATH_RE.test(pathname);
}

let lanServer: http.Server | null = null;
let lanPort: number | null = null;
let starting: Promise<number | null> | null = null;

/** 局域网审批小监听的端口；未开启 / 启动失败 = null */
export function getRemoteApprovePort(): number | null {
  return lanPort;
}

function handleLanRequest(req: http.IncomingMessage, res: http.ServerResponse): void {
  let pathname = '';
  let decisionParam = '';
  try {
    const u = new URL(req.url || '/', 'http://localhost');
    pathname = u.pathname;
    decisionParam = u.searchParams.get('decision') ?? '';
  } catch {
    // 非法 URL 按「不匹配」处理
  }
  if (!isRemoteApprovePath(req.method, pathname)) {
    res.writeHead(404, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(req.method === 'HEAD' ? undefined : 'Not Found');
    return;
  }
  const token = pathname.slice('/api/remote-approve/'.length);
  const explicit: RemoteApproveDecision | null =
    decisionParam === 'deny' ? 'deny' : decisionParam === 'allow' ? 'allow' : null;
  const out = handleRemoteApprove(token, explicit);
  res.writeHead(out.status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(req.method === 'HEAD' ? undefined : out.html);
}

/**
 * 确保局域网审批小监听在跑，返回其端口（失败 = null）。
 * 幂等：已监听直接返回；并发调用共享同一个启动 Promise。
 */
export function ensureRemoteApproveListener(): Promise<number | null> {
  if (lanServer && lanPort !== null) return Promise.resolve(lanPort);
  if (starting) return starting;
  starting = new Promise<number | null>(resolve => {
    const srv = http.createServer((req, res) => {
      try {
        handleLanRequest(req, res);
      } catch (e) {
        try {
          res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end('Internal Error');
        } catch {
          /* 连接已断，忽略 */
        }
        console.warn('[RemoteApprove] 处理请求失败:', (e as Error).message);
      }
    });
    srv.on('error', err => {
      console.warn('[RemoteApprove] 局域网审批监听启动失败（端口未开放，手机将打不开审批链接）:', err.message);
      if (lanServer === srv) {
        lanServer = null;
        lanPort = null;
      }
      starting = null;
      resolve(null);
    });
    srv.listen(0, '0.0.0.0', () => {
      const addr = srv.address() as AddressInfo | null;
      if (!addr || typeof addr === 'string') {
        starting = null;
        resolve(null);
        return;
      }
      lanServer = srv;
      lanPort = addr.port;
      starting = null;
      // 不阻止进程退出（测试 / CLI 场景不会因为这个小监听挂住）
      srv.unref();
      console.log(`[RemoteApprove] 局域网审批监听已开启：0.0.0.0:${lanPort}（只服务 /api/remote-approve/<token>）`);
      resolve(lanPort);
    });
  });
  return starting;
}

/** 关闭局域网审批小监听（关闭远程审批 / 改配 externalBaseUrl 时调用） */
export function stopRemoteApproveListener(): Promise<void> {
  const srv = lanServer;
  lanServer = null;
  lanPort = null;
  starting = null;
  if (!srv) return Promise.resolve();
  return new Promise<void>(resolve => {
    try {
      srv.close(() => resolve());
      // Node 18.2+：立即断开 keep-alive 连接，避免 close 回调迟迟不触发
      (srv as http.Server & { closeAllConnections?: () => void }).closeAllConnections?.();
    } catch {
      resolve();
    }
  });
}
